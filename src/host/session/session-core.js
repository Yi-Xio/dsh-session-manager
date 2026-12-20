/**
 * Session move/delete core, extracted from dsh-session-manager@0.8.1 (MIT).
 * See THIRD-PARTY-NOTICES.md. Only the cross-workspace move and deletion
 * paths are retained; workspace archive, preset migration, annotations,
 * update checking and the HTTP surface are not part of this module.
 */
import { existsSync } from 'node:fs';
import { link, lstat, mkdir, readdir, realpath, rename, rm, rmdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { getService, normalizeSessionHeader } from './runtime.js';
import { assertProjectionCachePath, beginProjectionCacheDeletion } from './projection-cache.js';
import { awaitSessionStep, sessionWriters, closeSessionWriters } from './session-lifecycle.js';
import { assertWorktreeMoveSafe } from './worktree-safety.js';
import { ARTIFACT_NAMES, assertSessionId, assertSessionDirectory, encodeFsSessionSegment, parseSessionGenerationFromFilename, readSessionHeader, readSessionFile, writeTempFile } from './session-files.js';

const isHiddenChildOrigin = (origin) => origin === "subagent" || origin === "side";

function safeJson(value) { try { return JSON.stringify(value); } catch { return "[unserializable]"; } }
/** Like safeJson but used as the user-facing error string in HTTP responses. */
function safeErrorMessage(error) {
  if (error === null || error === undefined) return `<nullish:${typeof error}>`;
  if (typeof error === "string") return error;
  if (typeof error === "object") {
    if (typeof error.message === "string" && error.message.length > 0) return error.message;
    if (typeof error.code === "string" && error.code.length > 0) return `[code=${error.code}]`;
  }
  try { return JSON.stringify(error); } catch { return String(error); }
}

const DISK_HEADER_CACHE_LIMIT = 2000;

function createAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  return Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" });
}

function raceWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(createAbortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener?.("abort", onAbort);
      reject(createAbortError(signal));
    };
    signal.addEventListener?.("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => { signal.removeEventListener?.("abort", onAbort); resolve(value); },
      (error) => { signal.removeEventListener?.("abort", onAbort); reject(error); }
    );
  });
}

const yieldEventLoop = () => new Promise((resolve) => setImmediate(resolve));
function liveWriterOf(persistence, sessionId) {
  const writers = persistence?.tracker?.writers;
  return typeof writers?.get === "function" ? writers.get(sessionId) : undefined;
}

/**
 * Retarget the existing live JSONL writer after its artifact is relocated.
 * The agent loop retains the original SessionHandle until the agent is
 * disposed; replacing the tracker entry with a newly opened handle leaves
 * that retained handle stale and can make later teardown delete the new
 * tracker entry. The compiled DSH handle exposes a writable runtime
 * header property even though the TypeScript declaration is readonly.
 * Mutating that property keeps the same handle, queue, cursor, and lease.
 */
function rebindLiveWriter(persistence, sessionId, newHeader) {
  const writer = liveWriterOf(persistence, sessionId);
  if (writer === undefined || writer === null) {
    throw new Error("当前 DSH 运行时未暴露可重绑定的 live persistence writer，无法安全迁移运行中的会话；请先关闭会话后重试");
  }
  if (typeof writer.header !== "object" || writer.header === null) {
    throw new Error("当前持久化后端的 live writer 不支持安全重绑定；请先关闭会话后重试");
  }
  const reboundHeader = Object.freeze({ ...newHeader });
  writer.header = reboundHeader;
  return writer;
}

const scanSessionHeaders = async (persistence, homePath, options = {}) => {
  const { signal, diskHeaderCache, listRows } = options || {};
  const checkAborted = () => {
    if (signal?.aborted) throw createAbortError(signal);
  };
  const seen = new Set();
  const headers = [];
  const errors = [];
  let listed = false;
  let persisted = false;
  const list = typeof listRows === "function"
    ? listRows
    : (typeof persistence?.list === "function" ? () => persistence.list() : undefined);
  if (typeof list === "function") {
    try {
      checkAborted();
      const rows = await raceWithAbort(Promise.resolve().then(() => list()), signal);
      if (!Array.isArray(rows)) throw new Error("会话列表返回了无效数据");
      for (const row of rows) {
        const header = normalizeSessionHeader(row);
        if (!header) { errors.push(new Error("会话列表包含无效 header")); continue; }
        try { assertSessionId(header.id); }
        catch (error) { errors.push(error); continue; }
        if (!seen.has(header.id)) { seen.add(header.id); headers.push(header); }
      }
      listed = true;
      persisted = true;
    } catch (error) {
      if (signal?.aborted) throw createAbortError(signal);
      errors.push(error);
    }
  }
  const result = () => ({ headers, persisted, complete: listed && errors.length === 0, errors });
  checkAborted();
  // A failed official listing cannot prove the catalog complete: fail closed
  // instead of reading the whole disk.
  if (typeof list === "function" && !persisted) return result();
  // Skip officially listed session directories before opening their headers.
  const knownDirs = new Set([...seen].map(id => encodeFsSessionSegment(id)));
  if (typeof homePath !== "function") return result();
  const root = homePath("sessions");
  let projects;
  try {
    checkAborted();
    projects = await raceWithAbort(readdir(root, { withFileTypes: true }), signal);
  } catch (error) {
    if (signal?.aborted) throw createAbortError(signal);
    errors.push(error);
    return result();
  }
  listed = true;
  let scannedDirs = 0;
  for (const proj of projects) {
    checkAborted();
    const projDir = join(root, proj.name);
    if (proj.isSymbolicLink()) { errors.push(new Error("跳过符号链接项目目录" + ` (${projDir})`)); continue; }
    if (!proj.isDirectory() || proj.name === ".segments") continue;
    let dirs;
    try {
      dirs = await raceWithAbort(readdir(projDir, { withFileTypes: true }), signal);
    } catch (error) {
      if (signal?.aborted) throw createAbortError(signal);
      const msg = safeErrorMessage(error);
      errors.push(new Error(msg.includes(projDir) ? msg : `${msg} (${projDir})`));
      continue;
    }
    for (const entry of dirs) {
      checkAborted();
      if (++scannedDirs % 16 === 0) {
        await yieldEventLoop();
        checkAborted();
      }
      const dir = join(projDir, entry.name);
      if (entry.isSymbolicLink()) { errors.push(new Error("跳过符号链接会话目录" + ` (${dir})`)); continue; }
      if (!entry.isDirectory()) continue;
      if (knownDirs.has(entry.name)) continue;
      let found = false;
      for (const filename of ARTIFACT_NAMES) {
        const filePath = join(dir, filename);
        try {
          let header;
          if (diskHeaderCache instanceof Map) {
            const info = await lstat(filePath);
            if (info.isSymbolicLink() || !info.isFile()) {
              throw new Error("会话工件必须是普通文件，不能是符号链接");
            }
            const cached = diskHeaderCache.get(filePath);
            if (cached && cached.ino === info.ino && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
              header = cached.header;
            } else {
              header = await readSessionHeader(filePath, { signal });
              if (diskHeaderCache.size >= DISK_HEADER_CACHE_LIMIT) diskHeaderCache.clear();
              diskHeaderCache.set(filePath, { ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, header });
            }
          } else {
            header = await readSessionHeader(filePath, { signal });
          }
          if (encodeFsSessionSegment(header.id) !== entry.name) {
            throw new Error("会话目录与 header id 不一致");
          }
          if (!seen.has(header.id)) { seen.add(header.id); headers.push(header); }
          found = true;
          break;
        } catch (error) {
          if (signal?.aborted) throw createAbortError(signal);
          if (error.code !== "ENOENT") {
            const msg = safeErrorMessage(error);
            errors.push(new Error(msg.includes(filePath) ? msg : `${msg} (${filePath})`));
            break;
          }
        }
      }
      if (!found) {
        try {
          const entries = await raceWithAbort(readdir(dir, { withFileTypes: true }), signal);
          // A project sub-directory is a session only when it holds a canonical
          // session artifact or recovery/temp artifact. Lone lock files and
          // unrelated working directories are skipped; corrupt/recovery
          // artifacts still fail closed below.
          const hasSessionArtifact = entries.some(
            e => !e.isDirectory() && isSessionArtifactLikeFilename(e.name)
          );
          if (!hasSessionArtifact) continue;
          errors.push(new Error("无法完整读取会话目录: " + dir));
        } catch (error) {
          if (signal?.aborted) throw createAbortError(signal);
          const msg = safeErrorMessage(error);
          errors.push(new Error(msg.includes(dir) ? msg : `${msg} (${dir})`));
        }
      }
    }
  }
  return result();
};

const canonicalizeDirectory = async (path) => {
  if (typeof path !== "string" || path === "") return undefined;
  try { return await realpath(path); } catch { return undefined; }
};

export function createSessionCore(ctx, options) {
  const home = options?.home;
  if (typeof home !== "string" || home === "") {
    throw new TypeError("createSessionCore requires the resolved DSH home");
  }
  const homePath = (...segments) => join(home, ...segments);
  const requirePersistence = () => {
    const persistence = getService(ctx, "sessionPersistence");
    if (persistence === undefined) throw new Error("sessionPersistence 服务不可用");
    return persistence;
  };
  let sessionCatalogDepth = 0;
  let sessionCatalogCache = null;

  /** List persistence rows once per explicit catalog-scoped operation. */
  const listPersistenceRows = async () => {
    const persistence = requirePersistence();
    if (sessionCatalogDepth === 0) return persistence.list();
    if (sessionCatalogCache === null) {
      sessionCatalogCache = Promise.resolve().then(() => persistence.list());
    }
    return sessionCatalogCache;
  };

  /**
   * Run one catalog scope (preview/delete) with a shared `persistence.list()`
   * result. Confirmation starts a fresh scope, so preview and a later delete
   * never share stale catalog data.
   */
  const withSessionCatalog = async (operation) => {
    if (typeof operation !== "function") throw new TypeError("operation must be a function");
    if (sessionCatalogDepth > 0) return await operation();
    sessionCatalogDepth = 1;
    sessionCatalogCache = null;
    try {
      return await operation();
    } finally {
      sessionCatalogDepth = 0;
      sessionCatalogCache = null;
    }
  };

  const deletePreviews = new Map();
  const issueDeletePreview = (ids, descendants) => {
    const now = Date.now();
    for (const [token, preview] of deletePreviews) {
      if (preview.expiresAt <= now) deletePreviews.delete(token);
    }
    if (deletePreviews.size >= 256) deletePreviews.delete(deletePreviews.keys().next().value);
    const token = randomBytes(32).toString('hex');
    deletePreviews.set(token, {
      targets: JSON.stringify(ids), expiresAt: now + 120_000,
      allowed: new Set([...ids, ...descendants.map(child => child.id)])
    });
    return token;
  };
  const consumeDeletePreview = (token, ids) => {
    const preview = deletePreviews.get(token);
    if (!preview || preview.targets !== JSON.stringify(ids) || preview.expiresAt <= Date.now()) {
      throw Object.assign(new Error("请重新打开删除预览，再确认删除"), { code: "delete-preview-required" });
    }
    deletePreviews.delete(token);
    return preview.allowed;
  };

  const safeGetAgent = (sessionId) => {
    try { return getService(ctx, "agents")?.get?.(sessionId); } catch { return undefined; }
  };
  /** Durable workspace membership for one entity. The record account is the
   * authoritative persisted list on DSH 0.3.0-rc.3 (registry entities expose it as
   * the private `record` field); the runtime `sessionIds` getter is filtered
   * by the canonical-cwd index and may hide real members whose index entry is
   * stale, so operations must read the durable account instead. */
  const workspaceMemberIds = (entity) => {
    if (entity === null || entity === undefined) return [];
    const record = entity.record;
    if (record !== null && record !== undefined && Array.isArray(record.sessionIds)) return record.sessionIds;
    return [];
  };

  const operations = new Map();
  const mutate = (id, operation) => {
    const pending = (operations.get(id) ?? Promise.resolve()).then(operation);
    const settled = pending.catch(() => {}).finally(() => {
      if (operations.get(id) === settled) operations.delete(id);
    });
    operations.set(id, settled);
    return pending;
  };

  /** Remove one id from the registry-global archive set (durable, serialized). */
  const unarchiveSession = async (sessionId) => {
    const registry = getService(ctx, "workspaceRegistry");
    if (registry && typeof registry.unarchiveSession === "function") {
      await registry.unarchiveSession(sessionId);
      return;
    }
    const error = new Error(`cannot unarchive session '${sessionId}': workspaceRegistry service is unavailable`);
    error.code = "workspace-registry-unavailable";
    throw error;
  };

  const detachFromWorkspaces = async (sessionId) => {
    const registry = getService(ctx, "workspaceRegistry");
    if (!registry || typeof registry.list !== "function") {
      throw new Error("workspaceRegistry 服务不可用");
    }
    for (const entity of registry.list()) {
      // Durable record, not the runtime-filtered getter: deleting a session
      // must purge its account even when the cwd index is stale.
      if (workspaceMemberIds(entity).includes(sessionId)) {
        await entity.detachSession(sessionId);
      }
    }
  };

    /**
     * Encode the moved artifact in the backend's own physical layout:
     * plain JSONL, or zstd frames whose FIRST frame is exactly the header
     * line (the reader's assertZstdHeaderFrame / readFirstZstdLine contract).
     */
    const encodeArtifact = async (headerLine, rest, isZstd) => {
      if (!isZstd) return Buffer.from(`${headerLine}
${rest}`, "utf8");
      const { zstdCompress } = await import("node:zlib");
      if (typeof zstdCompress !== "function") {
        throw new Error("当前 Node 运行时没有 zstd 支持，无法迁移 zstd 编码的会话工件");
      }
      const compress = (buffer) => new Promise((resolve, reject) => {
        zstdCompress(buffer, (error, output) => error == null ? resolve(output) : reject(error));
      });
      const headerFrame = await compress(Buffer.from(`${headerLine}\n`, "utf8"));
      if (rest === "") return headerFrame;
      const bodyFrame = await compress(Buffer.from(rest, "utf8"));
      return Buffer.concat([headerFrame, bodyFrame]);
    };

    /**
     * Resolve the header the official attachSession() will validate against.
     * WorkspaceEntity.readSessionHeader prefers the live session, then the
     * registry's own header index, and only then a fresh persistence listing.
     * Mirroring that order lets the repair predict a rejection instead of
     * attempting an attach that cannot succeed.
     */
    const effectiveSessionHeader = (sessionId, storedHeader) => {
      try {
        const live = ctx.sessions?.get?.(sessionId);
        if (live !== undefined && live !== null && live.header !== undefined) return live.header;
      } catch { /* fall through to the index */ }
      try {
        const indexed = getService(ctx, "workspaceRegistry")?.headers?.get?.(sessionId);
        if (indexed !== undefined) return indexed;
      } catch { /* fall through to the stored header */ }
      return storedHeader;
    };

    /**
     * Complete the durable workspace membership of a session whose artifact
     * already lives under the target workspace path (same-path move). DSH
     * keeps "cwd matches the workspace path" and "the workspace accounts for
     * the session" as separate facts, so a matching cwd alone must not be
     * reported as success.
     *
     * Conservative policy. The official domain offers no cross-record
     * transaction (single-record updates on one serialized storage unit), and
     * attachSession() validates the session cwd against the workspace path --
     * so an account held by a DIFFERENT workspace can never be restored
     * through the official API once it is removed. Automatic migration would
     * therefore risk destroying the only remaining account if the target
     * attach then failed. Hence:
     *   - no workspace accounts for the session: complete the target
     *     membership through attachSession(), after pre-checking every
     *     condition it validates so a predictable rejection fails before any
     *     write;
     *   - already accounted by the target and by nobody else: idempotent
     *     no-op, no write;
     *   - accounted by another workspace: refuse with a membership-conflict
     *     error; no automatic cross-record migration;
     *   - membership state cannot be confirmed: refuse.
     *
     * No artifact is rewritten, no cwd is touched, and no live session is
     * restarted. A true cross-workspace move re-homes the artifact first and
     * is a separate, unchanged path.
     *
     * @returns {status: "already-member"|"attached", attached: boolean}
     * @throws with code workspace-membership-unknown | workspace-membership-conflict |
     *   workspace-attach-unavailable | workspace-repair-unsafe | workspace-repair-failed.
     */
    const repairWorkspaceMembership = async (target, sessionId, storedHeader) => {
      const registry = getService(ctx, "workspaceRegistry");
      const run = async () => {
        // Confirm the current accounting from a fresh, readable listing. An
        // unreadable registry must never be guessed at.
        let entities;
        let inTarget;
        let stale;
        try {
          if (typeof registry?.list !== "function") throw new Error("workspace registry 不可用");
          const listed = registry.list();
          if (!Array.isArray(listed)) throw new Error("workspace registry 返回了无效数据");
          entities = listed;
          inTarget = workspaceMemberIds(target).includes(sessionId);
          stale = entities.filter((entity) =>
            entity !== target && entity.id !== target.id && workspaceMemberIds(entity).includes(sessionId));
        } catch (cause) {
          const error = new Error("无法确认会话当前的工作区归属状态（" + safeErrorMessage(cause) + "），已拒绝修复操作");
          error.code = "workspace-membership-unknown";
          throw error;
        }

        if (stale.length > 0) {
          // Membership conflict: the session is accounted by a workspace whose
          // path differs from its cwd. That account cannot be restored through
          // the official API once removed, so an automatic migration could
          // destroy the only remaining account if the target attach failed.
          // Refuse and let the operator resolve the conflict.
          const names = stale.map((entity) => entity.title || entity.id).join("、");
          const error = new Error(
            "会话当前登记在其他工作区（" + names + "），与其 cwd 指向的目标工作区不一致。"
            + "为避免修复失败造成数据损失，已拒绝自动迁移；请先处理该归属冲突，或使用真正的跨工作区移动"
          );
          error.code = "workspace-membership-conflict";
          throw error;
        }
        if (inTarget) return { status: "already-member", attached: false };
        if (typeof target.attachSession !== "function") {
          const error = new Error("当前 DSH 宿主未提供官方工作区归属接口（attachSession），无法补全会话归属");
          error.code = "workspace-attach-unavailable";
          throw error;
        }

        // Pre-check every condition attachSession() validates so a predictable
        // rejection fails before any write. The header it reads is the live
        // session first, then the registry index, then a fresh persistence
        // listing -- not necessarily the header this request was validated
        // against.
        const effective = effectiveSessionHeader(sessionId, storedHeader);
        if (effective === void 0 || typeof effective.cwd !== "string" || effective.cwd === "") {
          const error = new Error("拒绝补全归属：会话没有可校验的 cwd，官方接口无法登记");
          error.code = "workspace-repair-unsafe";
          throw error;
        }
        const canonical = await canonicalizeDirectory(effective.cwd);
        if (canonical === void 0 || canonical !== target.path) {
          const error = new Error(
            "拒绝补全归属：会话当前 cwd（" + effective.cwd + "）解析后与目标工作区（" + target.path
            + "）不一致，官方接口会拒绝登记；未做任何修改"
          );
          error.code = "workspace-repair-unsafe";
          throw error;
        }
        try {
          await target.attachSession(sessionId);
        } catch (cause) {
          // Nothing has been written yet, so the previous state (no account) is
          // intact; surface the failure with its cause.
          const error = new Error("补全归属失败：" + safeErrorMessage(cause));
          error.code = "workspace-repair-failed";
          throw error;
        }
        return { status: "attached", attached: true };
      };
      if (registry === void 0 || typeof registry.enqueueOperation !== "function") {
        throw new Error("workspaceRegistry 服务不可用");
      }
      return await registry.enqueueOperation(run);
    };

    /**
     * Issue #42: record the working-directory change a move implies.
     *
     * A cross-workspace move rewrites the artifact header's `cwd`, but DSH
     * folds the `workingDirectory` projection from the session log: the unit
     * initializes from `header.cwd` only while it has no checkpoint, and both
     * the projection cache and every `workspace-root/change` event supersede
     * that initial value. A live session therefore keeps reporting
     * its pre-move directory -- the projection state is never re-initialized --
     * and the cache checkpoints that stale state under the NEW header identity,
     * so a rebuild cannot recover the target either. Route the change through
     * the host's own path (the `workingDirectory` service is what a user `cd`
     * uses) so the log gains the event the projection folds from; without that
     * service or agent, append `workspace-root/change` directly, which is the
     * event DSH 0.3.0-rc.3 folds and the shape its `commit()` writes.
     *
     * @param agent - the live Agent owning the moved session, when one exists.
     * @param session - the live Session owning the moved log.
     * @param targetPath - the destination workspace directory.
     * @returns `{status}`: "synced" (host service committed the change),
     *   "recorded" (event appended directly) or "restart-required" (the host
     *   rejected the change; the move itself has already succeeded).
     */
    const rehomeLiveWorkingDirectory = async ({ agent, session, targetPath }) => {
      const service = getService(ctx, "workingDirectory");
      if (service !== undefined && typeof service.set === "function" && agent !== undefined) {
        try {
          const cwd = await service.set(agent, targetPath);
          return { status: "synced", cwd: typeof cwd === "string" && cwd !== "" ? cwd : targetPath };
        } catch (error) {
          const isFiberError = error?.code === "INACTIVE_EFFECT" ||
            String(error?.message || error).toLowerCase().includes("inactive") ||
            String(error?.message || error).toLowerCase().includes("fiber");
          if (!isFiberError) {
            ctx.logger.warn(`dsh-workspace-manager: moved "${safeJson(session?.id)}" but the host rejected the working-directory change: ${safeErrorMessage(error)}`);
            return { status: "restart-required", reason: safeErrorMessage(error) };
          }
        }
      }
      if (session === undefined || session === null || typeof session.append !== "function") {
        return { status: "restart-required", reason: "no live session to record the working-directory change" };
      }
      try {
        session.append("workspace-root/change", { cwd: targetPath });
        return { status: "recorded", cwd: targetPath };
      } catch (error) {
        ctx.logger.warn(`dsh-workspace-manager: moved "${safeJson(session.id)}" but could not record the workspace-root change: ${safeErrorMessage(error)}`);
        return { status: "restart-required", reason: safeErrorMessage(error) };
      }
    };

    /**
     * Issue #42 (cold sessions): append a `workspace-root/change` event a live
     * move records, but only when the stored log already carries one --
     * otherwise the rewritten `header.cwd` alone initializes the projection on
     * the next resume and touching the log would be gratuitous. A stale
     * workspace-root change event would otherwise fold the pre-move directory
     * back in. Rows whose `seq` does not match their position (packed physical
     * rows) cannot be extended without the persistence codec, so the body is
     * left untouched and the caller reports that a restart is required.
     *
     * @param rest - the artifact body (everything after the header line).
     * @param targetPath - the destination workspace directory.
     * @returns `{rest, status}` with the body to publish.
     */
    const rehomeColdWorkingDirectory = (rest, targetPath) => {
      const nl = String.fromCharCode(10);
      const terminated = rest.endsWith(nl);
      const body = terminated ? rest.slice(0, -1) : rest;
      if (body === "") return { rest, status: "header-only" };
      const lines = body.split(nl);
      let lastChange;
      let lastChangeSelectsHost = false;
      let hasPackedOrUnparseableRows = false;
      let hasNonSequentialSeq = false;
      for (let index = 0; index < lines.length; index += 1) {
        let event;
        try {
          event = JSON.parse(lines[index]);
        } catch {
          hasPackedOrUnparseableRows = true;
          continue;
        }
        if (event === null || typeof event !== "object") {
          hasPackedOrUnparseableRows = true;
          continue;
        }
        if (event.seq !== index) {
          hasNonSequentialSeq = true;
        }
        if (event.type === "workspace-root/change") {
          lastChange = event.data?.cwd;
          lastChangeSelectsHost = event.data?.host !== undefined;
        }
      }
      if (lastChange === undefined) return { rest, status: "header-only" };
      if (lastChange === targetPath && !lastChangeSelectsHost) return { rest, status: "already-target" };
      if (hasPackedOrUnparseableRows || hasNonSequentialSeq) {
        const error = new Error("无法安全同步会话工作目录（会话日志包含压缩行且已有工作目录变更历史），为防止工作目录不一致，已取消移动。原始会话保持原状");
        error.code = "working-directory-sync-unsafe";
        throw error;
      }
      const appended = JSON.stringify({
        type: "workspace-root/change",
        seq: lines.length,
        time: Date.now(),
        data: { cwd: targetPath }
      });
      return { rest: `${body}${nl}${appended}${nl}`, status: "recorded" };
    };

    /**
     * TRUE cross-workspace move. See the module docstring for the full design:
     * re-home the stored cwd, migrate the artifact, then swap accounting.
     * Throws an Error with a readable message on every failure path; the
     * artifact is restored (or its location reported) whenever a mid-move
     * step fails, so the session never ends up in a half-moved state.
     */
    const moveSession = async (sessionId, targetWorkspaceId) => {
      assertSessionId(sessionId);
      const registry = getService(ctx, "workspaceRegistry");
      if (!registry || typeof registry.list !== "function") throw new Error("workspaceRegistry 服务不可用");
      const persistence = requirePersistence();
      if (typeof persistence.locate !== "function") {
        throw new Error("当前持久化后端不支持 JSONL 会话工件定位，无法跨工作区移动");
      }
      if (typeof persistence.stat !== "function") {
        throw new Error("当前持久化后端不支持单会话定位，无法跨工作区移动");
      }

      const target = registry.list().find((entity) => entity.id === targetWorkspaceId);
      if (target === void 0) {
        const error = new Error(`目标工作区不存在: ${targetWorkspaceId}`);
        error.code = "workspace-not-found";
        throw error;
      }
      const targetPath = target.path;

      // Resolve only this session through the official persistence service;
      // a missing/invalid result fails closed without enumerating the library.
      const storedHeader = normalizeSessionHeader(await persistence.stat(sessionId));
      if (storedHeader === void 0) {
        const error = new Error(
          `会话 ${sessionId} 没有磁盘记录（不存在，或是一个尚未发送任何消息的空白会话），无法移动`
        );
        error.code = "session-not-found";
        throw error;
      }
      if (storedHeader.id !== sessionId) {
        throw new Error("持久化服务返回的会话头与请求 id 不一致，拒绝移动");
      }
      if (storedHeader.origin === "subagent") {
        const error = new Error("子代理（subagent）会话不支持跨工作区移动");
        error.code = "subagent-unsupported";
        throw error;
      }
      if (storedHeader.origin === "side") {
        const error = new Error("侧边（side）会话不支持跨工作区移动");
        error.code = "side-unsupported";
        throw error;
      }
      if (storedHeader.cwd !== void 0) {
        let currentCanonical;
        try { currentCanonical = await realpath(storedHeader.cwd); } catch { /* re-home below */ }
        if (currentCanonical === targetPath) {
          // The artifact already lives under the target workspace path, but
          // "cwd matches" and "the workspace accounts for the session" are
          // separate facts in DSH 0.3.0-rc.3. Complete a missing membership
          // through the official entity API (no artifact rewrite/restart) and
          // fail loudly rather than reporting a silent no-op success.
          const repair = await repairWorkspaceMembership(target, sessionId, storedHeader);
          return {
            ok: true,
            sessionId,
            moved: false,
            attached: repair.attached,
            membership: repair.status,
            message: repair.attached
              ? "会话已归属目标工作区（已补全归属记录）"
              : "会话已属于目标工作区"
          };
        }
      }

      const liveSession = ctx.sessions.get(sessionId);
      if (liveSession !== void 0 && liveWriterOf(persistence, sessionId) === undefined) {
        throw new Error("当前 DSH 运行时未暴露可重绑定的 live persistence writer，无法安全迁移运行中的会话；请先关闭会话后重试");
      }
      let liveAgent;
      try { liveAgent = ctx.agents.get(sessionId); } catch { liveAgent = void 0; }
      // Drain buffered events at the old path before copying the durable log.
      if (liveSession !== undefined) {
        if (typeof ctx.sessions?.flush !== "function") throw new Error("无法刷新活动会话，请关闭会话后重试移动");
        await ctx.sessions.flush(liveSession);
      }

      let movedArtifact = null;
      const moveArtifact = async (raw, sourceLock) => {
        await assertWorktreeMoveSafe(ctx, sessionId, raw.meta, raw.content);
        const newlineAt = raw.content.indexOf("\n");
        if (newlineAt === -1) throw new Error("会话工件缺少头行，数据可能损坏");
        const rest = raw.content.slice(newlineAt + 1);
        let oldHeader;
        try { oldHeader = JSON.parse(raw.content.slice(0, newlineAt)); }
        catch (error) { throw new Error(`会话工件头行无法解析: ${String(error)}`); }
        if (oldHeader.id !== sessionId) throw new Error("会话工件头行 id 与请求不符，拒绝移动");

        // Keep the stored generation in sync with the filename selected by
        // persistence.locate(). Rewriting a v2 header to v0 while locating it
        // through the same v2 backend creates a v2 filename with v0 content,
        // which makes DSH reject the session on the next startup.
        const newHeader = { ...oldHeader, cwd: targetPath };
        const oldPath = raw.path ?? persistence.locate(raw.meta)?.path;
        const newLocation = persistence.locate(newHeader);
        if (typeof oldPath !== "string" || newLocation === void 0) {
          throw new Error("持久化后端无法定位会话工件路径");
        }
        // For live sessions, the active writer targets the latest generation returned by persistence.locate().
        // For cold sessions, preserve the source artifact's filename and generation to avoid producing an
        // artifact claiming a newer format version without its event contents being migrated. (Issue #32)
        const targetFilename = liveSession !== void 0 ? basename(newLocation.path) : (raw.filename ?? basename(oldPath));
        const targetDir = dirname(newLocation.path);
        const newPath = join(targetDir, targetFilename);
        const expectedVersion = parseSessionGenerationFromFilename(targetFilename);
        if (typeof expectedVersion === "number") newHeader.version = expectedVersion;
        const root = homePath("sessions");
        await assertSessionDirectory(root, dirname(oldPath), sessionId);
        const siblings = (await readdir(dirname(oldPath), { withFileTypes: true }))
          .filter(entry => entry.name !== basename(oldPath) && !(sourceLock && entry.name === "session.lock" && entry.isFile()))
          .map(entry => entry.name);
        if (siblings.length) {
          throw new Error("源会话目录含额外文件，已停止移动：" + siblings.join("、"));
        }
        await assertSessionDirectory(root, dirname(newPath), sessionId, { allowMissing: true });
        try {
          await lstat(newPath);
          throw new Error("目标位置已有会话工件，拒绝覆盖");
        } catch (error) { if (error.code !== "ENOENT") throw error; }
        if (oldPath === newPath) throw new Error("会话源路径与目标路径相同，但 cwd 不一致，拒绝覆盖");
        // Issue #42: a cold log is the only authority its working-directory
        // projection folds from on the next resume, so re-home it together
        // with the artifact header. Live sessions get the equivalent event
        // through the host path once the artifact has been published.
        const bodyRehome = liveSession === void 0
          ? rehomeColdWorkingDirectory(rest, targetPath)
          : { rest, status: "live" };
        const bytes = await encodeArtifact(JSON.stringify(newHeader), bodyRehome.rest, newPath.endsWith(".zstd"));
        const oldLiveHeader = liveSession?.header;
        const liveWriter = liveSession === void 0 ? void 0 : liveWriterOf(persistence, sessionId);
        const oldWriterHeader = liveWriter?.header;
        const oldIndexedHeader = registry.headers?.get?.(sessionId);
        const oldIndexedPath = registry.sessionPaths?.get?.(sessionId);
        const oldInvalidPath = registry.invalidSessionPaths?.get?.(sessionId);
        await mkdir(dirname(newPath), { recursive: true });
        if (sourceLock) {
          await assertSessionDirectory(root, targetDir, sessionId);
          // flock follows the inode. A second path to the same inode keeps both
          // current and future DSH writers under the same kernel lock.
          const targetLock = join(targetDir, "session.lock");
          try { await link(sourceLock, targetLock); }
          catch (error) { if (error.code !== "EEXIST") throw error; }
          const source = await lstat(sourceLock, { bigint: true });
          const target = await lstat(targetLock, { bigint: true });
          if (!source.isFile() || !target.isFile() || source.dev !== target.dev || source.ino !== target.ino) {
            throw new Error("目标会话目录已有独立锁文件，已停止移动");
          }
        }
        const tempNew = await writeTempFile(newPath, bytes);
        const oldHidden = `${oldPath}.${randomBytes(6).toString("hex")}.tmp`;
        try {
          await rename(oldPath, oldHidden);
        } catch (error) {
          await rm(tempNew, { force: true });
          throw new Error(`移动失败（无法隐藏旧会话工件，已取消，会话保持原状）: ${String(error)}`);
        }
        try {
          await rename(tempNew, newPath);
        } catch (error) {
          try { await rename(oldHidden, oldPath); }
          catch (rollbackError) {
            throw new AggregateError([error, rollbackError], "移动发布失败且回滚失败；原始会话保留在 " + oldHidden + "，新文件保留在 " + tempNew);
          }
          try { await rm(tempNew, { force: true }); } catch { /* original restored */ }
          throw new Error("移动发布失败，原始会话已恢复: " + safeErrorMessage(error), { cause: error });
        }

        let targetAttached = false;
        const detachedFrom = [];

        try {
          if (liveSession !== void 0) {
            liveSession.header = Object.freeze({ ...newHeader });
            rebindLiveWriter(persistence, sessionId, newHeader);
          }
          registry.headers?.set?.(sessionId, { ...newHeader });
          registry.sessionPaths?.set?.(sessionId, targetPath);
          registry.invalidSessionPaths?.delete?.(sessionId);

          await registry.enqueueOperation(async () => {
            const sources = registry.list().filter(entity => entity.id !== target.id && workspaceMemberIds(entity).includes(sessionId));
            for (const entity of sources) {
              await entity.detachSession(sessionId);
              detachedFrom.push(entity.id);
            }
            await target.attachSession(sessionId);
            targetAttached = true;
          });
        } catch (error) {
          const rollbackErrors = [];
          const attempt = async operation => {
            try { await operation(); } catch (failure) { rollbackErrors.push(failure); }
          };
          await attempt(() => { if (liveSession && oldLiveHeader) liveSession.header = oldLiveHeader; });
          await attempt(() => { if (liveWriter && oldWriterHeader) liveWriter.header = oldWriterHeader; });
          for (const [index, previous] of [
            ["headers", oldIndexedHeader], ["sessionPaths", oldIndexedPath],
            ["invalidSessionPaths", oldInvalidPath]
          ]) {
            await attempt(() => previous === undefined ? registry[index]?.delete?.(sessionId) : registry[index]?.set?.(sessionId, previous));
          }
          // Restore the source artifact before asking the registry to reattach it.
          try {
            await rename(oldHidden, oldPath);
            await rm(newPath, { force: true });
          } catch (failure) { rollbackErrors.push(failure); }
          if (targetAttached || detachedFrom.length) await attempt(() => registry.enqueueOperation(async () => {
            if (targetAttached) await target.detachSession(sessionId);
            for (const id of detachedFrom) {
              const entity = registry.list().find(candidate => candidate.id === id);
              if (!entity) throw new Error("无法恢复工作区归属：" + id);
              await entity.attachSession(sessionId);
            }
          }));
          if (rollbackErrors.length) {
            throw new AggregateError([error, ...rollbackErrors], "移动失败且回滚不完整，请检查源文件 " + oldPath
              + "、备份 " + oldHidden + " 与目标 " + newPath + "：" + rollbackErrors.map(safeErrorMessage).join("；"));
          }
          throw error;
        }

        // rebindLiveWriter() above retargeted the existing writer before
        // cleanup, so subsequent routed events use the target cwd without
        // replacing the handle retained by the live agent.
        try { await rm(oldHidden, { force: true }); } catch { /* best-effort */ }
        try {
          await assertSessionDirectory(root, dirname(oldPath), sessionId);
          if (sourceLock) {
            // The target lock was hardlinked before publishing, so the live
            // kernel lock follows that shared inode. Only unlink the old path
            // after re-checking both links still name the same file; the
            // target path keeps the inode and its lock reachable.
            const targetLock = join(dirname(newPath), "session.lock");
            const source = await lstat(sourceLock, { bigint: true });
            const target = await lstat(targetLock, { bigint: true });
            if (!source.isFile() || !target.isFile() || source.dev !== target.dev || source.ino !== target.ino) {
              throw new Error("source and target session lock files no longer share an inode");
            }
            await rm(sourceLock, { force: true });
          }
          await rmdir(dirname(oldPath));
        } catch (error) { ctx.logger.warn(`dsh-workspace-manager: old directory retained: ${String(error)}`); }

        movedArtifact = { workingDirectory: bodyRehome.status };

        return {
          ok: true,
          sessionId,
          moved: true,
          fromWorkspaceIds: detachedFrom,
          toWorkspaceId: target.id,
          toWorkspaceTitle: target.title || target.id,
          artifactFrom: oldPath,
          artifactTo: newPath,
          wasLive: liveSession !== void 0 || liveAgent !== void 0
        };
      };
      const result = await (async () => {
        const source = await readSessionArtifact(sessionId, undefined, { storedHeader, headerOnly: true });
        if (!source) throw new Error("读取会话工件失败：未找到会话文件");
        const dir = dirname(source.path);
        const lockPath = join(dir, "session.lock");
        const lock = await lstat(lockPath, { bigint: true }).catch(error => {
          if (error.code !== "ENOENT") throw error;
          return undefined;
        });
        if (lock && !lock.isFile()) throw new Error("源会话目录含额外文件：session.lock 必须是普通文件");
        if (lock && lock.size !== 0n) throw new Error("源 session.lock 含有未知数据，已停止移动");
        if (liveSession && process.platform !== "win32" && (lock || typeof persistence.acquireLease === "function")) {
          const held = liveWriterOf(persistence, sessionId)?.lease?.held;
          const inode = held?.kind === "posix" ? await held.handle.stat({ bigint: true }) : undefined;
          if (!lock || !inode || inode.ino !== lock.ino || inode.dev !== lock.dev) {
            throw new Error("无法确认当前 writer 持有源会话写锁，已停止移动");
          }
        }
        let lease;
        if (!liveSession && (lock || (process.platform !== "win32" && typeof persistence.acquireLease === "function"))) {
          if (typeof persistence.acquireLease !== "function") throw new Error("无法验证源会话写锁，请检查持久化后端");
          lease = await persistence.acquireLease(sessionId, undefined, dir);
          if (typeof lease?.release !== "function") throw new Error("宿主未提供有效的源会话租约，已停止移动");
        }
        try {
          const raw = await readSessionFile(source.path);
          return await moveArtifact(raw, lock || lease ? lockPath : undefined);
        } finally { await lease?.release(); }
      })();

      const cache = getService(ctx, "sessionProjectionCache");
      if (cache !== undefined && liveSession === void 0) {
        // A cold session has no live checkpoint to rewrite. Drop its per-record
        // cache entry so DSH refolds from the moved log on the next read.
        try {
          const table = typeof cache.requireTable === "function" ? cache.requireTable() : undefined;
          if (typeof table?.delete !== "function") throw new Error("投影缓存表不可用");
          await table.delete(sessionId);
        } catch (error) {
          ctx.logger.warn(`dsh-workspace-manager: post-move projection cache sync failed for "${sessionId}": ${safeErrorMessage(error)}`);
        }
      }
      // Issue #42: the artifact header was rewritten, but the folded
      // `workingDirectory` projection was not. Align it now -- after the
      // artifact has been published (a live session's change event must land in
      // the moved log) and after the registry swap.
      let workingDirectory = movedArtifact?.workingDirectory ?? "not-needed";
      let restartRequired = false;
      if (liveSession !== void 0) {
        const rehomed = await rehomeLiveWorkingDirectory({ agent: liveAgent, session: liveSession, targetPath });
        workingDirectory = rehomed.status;
        if (rehomed.status === "restart-required") restartRequired = true;
        // Checkpoint what the live session now actually folds after the move;
        // cache.write flushes the new event before replacing the checkpoint.
        if (cache !== void 0 && typeof cache.write === "function") {
          try {
            await cache.write(liveSession);
          } catch (error) {
            ctx.logger.warn(`dsh-workspace-manager: post-move working-directory checkpoint failed for "${sessionId}": ${safeErrorMessage(error)}`);
          }
        }
      } else if (workingDirectory === "restart-required") {
        restartRequired = true;
      }
      result.workingDirectory = workingDirectory;
      result.restartRequired = restartRequired;
      // The agent is still live (no teardown). The session's in-memory
      // header was rewritten above and the workspace registry updated;
      // future writes go through persistence.locate() against the new
      // cwd, so the file at the new location accumulates new events.
      // Re-resuming the agent here re-creates a half-initialized
      // Session/agent pair and leaves the client UI in a "session
      // unavailable" state (agent/status is only emitted on PHASE
      // CHANGES, never on agent construction). Leaving the live
      // agent/session in place avoids the broken UI entirely.
            ctx.logger.info(`dsh-workspace-manager: moved "${sessionId}" to workspace "${target.id}" (in-place file rename, live agent retained)`);
      return result;
    };

    const readSessionArtifact = async (sessionId, signal, { headerOnly = false, storedHeader } = {}) => {
      assertSessionId(sessionId);
      const persistence = requirePersistence();
      const root = homePath("sessions");
      const read = async (path) => headerOnly
        ? { meta: await readSessionHeader(path), path }
        : readSessionFile(path);
      // Use cheap index metadata as a location hint, never a decoded payload.
      let header = storedHeader;
      if (header === undefined && typeof persistence?.list === "function") {
        try {
          header = (await listPersistenceRows()).map(normalizeSessionHeader).find(item => item?.id === sessionId);
        } catch (error) { if (signal?.aborted) throw error; }
      }
      if (header !== undefined) {
        if (typeof persistence.locate !== "function") {
          throw new Error("当前持久化后端不支持 JSONL 会话工件定位");
        }
        const path = persistence.locate(header)?.path;
        if (typeof path === "string") {
          try {
            await assertSessionDirectory(root, dirname(path), sessionId);
            const artifact = await read(path);
            if (artifact.meta.id !== sessionId) throw new Error("会话工件 header id 与请求不一致");
            return artifact;
          } catch (error) { if (error.code !== "ENOENT") throw error; }
        }
      }
      let projects;
      try { projects = await readdir(root, { withFileTypes: true }); }
      catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
      for (const proj of projects) {
        if (!proj.isDirectory() || proj.isSymbolicLink() || proj.name === ".segments") continue;
        const dir = join(root, proj.name, encodeFsSessionSegment(sessionId));
        try { await assertSessionDirectory(root, dir, sessionId); }
        catch (error) { if (error.code === "ENOENT") continue; throw error; }
        for (const filename of ARTIFACT_NAMES) {
          try {
            const artifact = await read(join(dir, filename));
            if (artifact.meta.id !== sessionId) {
              throw new Error("会话工件 header id 与请求不一致");
            }
            return artifact;
          } catch (error) { if (error.code !== "ENOENT") throw error; }
        }
      }
      return undefined;
    };

  const sessionDirOf = async (sessionId, storedHeader) => {
    // Require a matching artifact header instead of deleting an arbitrary
    // directory merely because its name matches user input.
    const artifact = await readSessionArtifact(sessionId, undefined, { headerOnly: true, storedHeader });
    return artifact === undefined ? undefined : dirname(artifact.path);
  };

  const diskHeaderCache = new Map();
  let activeHeaderScan = null;

  const acquireHeaderScan = async (signal) => {
    if (!activeHeaderScan) {
      const controller = new AbortController();
      const entry = {
        promise: null,
        controller,
        waiters: 0,
        settled: false
      };
      const persistence = getService(ctx, "sessionPersistence");
      entry.promise = scanSessionHeaders(persistence, homePath, {
        signal: controller.signal,
        diskHeaderCache,
        ...(typeof persistence?.list === "function" ? { listRows: listPersistenceRows } : {})
      }).finally(() => {
        entry.settled = true;
        if (activeHeaderScan === entry) activeHeaderScan = null;
      });
      activeHeaderScan = entry;
    }
    const entry = activeHeaderScan;
    entry.waiters += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      signal?.removeEventListener?.("abort", onCallerAbort);
      if (!entry.settled && entry.waiters === 0) {
        entry.controller.abort();
      }
    };
    const onCallerAbort = () => release();
    signal?.addEventListener?.("abort", onCallerAbort, { once: true });
    try {
      if (signal?.aborted) throw createAbortError(signal);
      const scanResult = await raceWithAbort(entry.promise, signal);
      return scanResult;
    } catch (error) {
      throw error instanceof Error ? error : new Error(safeErrorMessage(error));
    } finally {
      release();
    }
  };

  /**
   * Enumerate all descendant hidden child session headers (subagent & side) for one or more root session IDs.
   * Recursively traverses hidden-child relations ((origin === "subagent" || origin === "side") && parentSession === parentId).
   * Normal fork sessions and rewind sessions (origin === "rewind") are strictly ignored.
   * Only returns verified local sessions with valid directories or live runtime state.
   */
  const findDescendantSubagents = async (rootSessionIds, options = {}) => {
    const signal = options?.signal;
    const roots = Array.from(new Set((rootSessionIds || []).filter(id => typeof id === "string" && id.trim() !== "")));
    if (roots.length === 0) return [];
    for (const id of roots) assertSessionId(id);

    const headerMap = new Map();
    try {
      const live = getService(ctx, "sessions")?.list?.();
      if (Array.isArray(live)) {
        for (const s of live) if (s?.header?.id) headerMap.set(s.header.id, s.header);
      }
    } catch { /* proceed */ }

    const scanResult = await acquireHeaderScan(signal);
    if (!scanResult || !scanResult.complete || (Array.isArray(scanResult.errors) && scanResult.errors.length > 0)) {
      const errSummary = (scanResult?.errors || []).map(safeErrorMessage).join("; ") || "扫描未完成";
      throw new Error("扫描子智能体会话失败 (元数据不完整): " + errSummary);
    }
    if (Array.isArray(scanResult.headers)) {
      for (const h of scanResult.headers) {
        if (h?.id) {
          headerMap.set(h.id, { ...(headerMap.get(h.id) || {}), ...h });
        }
      }
    }

    const childrenByParent = new Map();
    for (const header of headerMap.values()) {
      if (!isHiddenChildOrigin(header.origin) || !header.parentSession) continue;
      let children = childrenByParent.get(header.parentSession);
      if (!children) {
        children = [];
        childrenByParent.set(header.parentSession, children);
      }
      children.push(header);
    }
    const visited = new Set(roots);
    const parents = [...roots];
    const descendants = [];
    for (let index = 0; index < parents.length; index++) {
      for (const child of childrenByParent.get(parents[index]) || []) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        parents.push(child.id);
        descendants.push(child);
      }
    }

    const verifiedDescendants = [];
    for (const sub of descendants) {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      assertSessionId(sub.id);
      const dir = await raceWithAbort(sessionDirOf(sub.id, sub), signal);
      const isLive = getService(ctx, "sessions")?.get?.(sub.id) !== undefined || safeGetAgent(sub.id) !== undefined;
      if (dir !== undefined || isLive) {
        verifiedDescendants.push({ ...sub, dir });
      }
    }

    return verifiedDescendants;
  };

  /**
   * Safety check and activity stop for a session before deletion.
   * If running, cancels work and awaits public idle/activity interfaces.
   * If it cannot be safely stopped, rejects deletion.
   */
  const assertAndStopActiveSession = async (sessionId, isSubagent = false) => {
    assertSessionId(sessionId);
    const liveSession = getService(ctx, "sessions")?.get?.(sessionId);
    const liveAgent = safeGetAgent(sessionId);

    const activeTurn = liveSession?.activeTurn;
    const agentRunning = liveAgent?.status === "running" || liveAgent?.busy === true;
    let waterfallActivities = [];
    if (typeof ctx.waterfall === "function") {
      try {
        waterfallActivities = await ctx.waterfall("workspace/session-activity", { sessionId }, () => Promise.resolve([]));
      } catch (err) {
        throw new Error(`无法检查会话 '${sessionId}' 的活动状态: ${safeErrorMessage(err)}`);
      }
    }

    const isActive = activeTurn !== undefined || agentRunning || (Array.isArray(waterfallActivities) && waterfallActivities.length > 0);
    if (!isActive) return;

    const registry = getService(ctx, "workspaceRegistry");
    const hasAgent = liveAgent !== void 0;
    const hasStopFn = typeof registry?.stopSessionActivity === "function" || typeof ctx.parallel === "function" || typeof liveAgent?.cancel === "function";

    if (!hasStopFn) {
      const label = isSubagent ? `子智能体 '${sessionId}'` : `会话 '${sessionId}'`;
      throw new Error(`无法安全停止运行中的${label}: 没有可用的停止接口`);
    }

    if (hasAgent) {
      if (typeof liveAgent.cancel === "function") {
        await awaitSessionStep(liveAgent.cancel({ kind: "disposed" }), `取消会话 '${sessionId}' Agent`);
      }
    }

    if (typeof registry?.stopSessionActivity === "function") {
      try { await awaitSessionStep(registry.stopSessionActivity(sessionId), `停止会话 '${sessionId}' 活动`); }
      catch (err) {
        throw new Error(`停止会话 '${sessionId}' 活动失败: ${safeErrorMessage(err)}`);
      }
    } else if (typeof ctx.parallel === "function") {
      try { await awaitSessionStep(ctx.parallel("workspace/session-stop", { sessionId }), `停止会话 '${sessionId}' 活动`); }
      catch (err) {
        throw new Error(`停止会话 '${sessionId}' 活动失败: ${safeErrorMessage(err)}`);
      }
    }

    if (typeof liveAgent?.whenIdle === "function") await awaitSessionStep(liveAgent.whenIdle(), `等待会话 '${sessionId}' Agent 空闲`);
    const postAgent = safeGetAgent(sessionId);
    if (postAgent?.status === "running" || postAgent?.busy === true) {
      const label = isSubagent ? `子智能体 '${sessionId}'` : `会话 '${sessionId}'`;
      throw new Error(`${label} 仍在运行中，无法安全停止`);
    }
    const remaining = typeof ctx.waterfall === "function"
      ? await awaitSessionStep(ctx.waterfall("workspace/session-activity", { sessionId }, () => Promise.resolve([])), `确认会话 '${sessionId}' 已停止`)
      : [];
    if (!Array.isArray(remaining) || remaining.length > 0 || liveSession?.activeTurn != null) {
      throw new Error(`会话 '${sessionId}' 仍有活动任务，未删除文件`);
    }
  };

  const deleteSession = async (sessionId, options = {}) => {
    assertSessionId(sessionId);
    const persistence = requirePersistence();
    if (typeof persistence.locate !== "function") {
      throw Object.assign(
        new Error("当前持久化后端不是受支持的 JSONL 会话存储，无法安全删除会话"),
        { code: "persistence-unsupported" }
      );
    }
    const initialWriters = options.writers ?? sessionWriters(persistence, sessionId);

    let deletedSubagentIds = [];
    const cleanupWarnings = [];

    if (!options.skipSubagents) {
      // 1. Discover all descendant subagents (verifying scan completeness)
      const descendants = await findDescendantSubagents([sessionId]);
      if (descendants.some(child => !options.allowed.has(child.id))) {
        throw Object.assign(new Error("子会话范围已变化，请重新预览"), { code: "delete-preview-required" });
      }
      const descendantWriters = new Map(descendants.map(sub => [sub.id, sessionWriters(persistence, sub.id)]));

      // 2. Pre-delete validation for BOTH main session and all descendants BEFORE any deletion
      // 2.1 Identity validation
      assertSessionId(sessionId);
      for (const sub of descendants) {
        assertSessionId(sub.id);
      }

      // 2.2 Directory validation (prevent traversal / outside directory issues)
      const mainDir = await sessionDirOf(sessionId);
      if (mainDir !== undefined) {
        await assertSessionDirectory(homePath("sessions"), mainDir, sessionId);
      }
      for (const sub of descendants) {
        const subDir = sub.dir ?? (await sessionDirOf(sub.id, sub));
        if (subDir !== undefined) {
          await assertSessionDirectory(homePath("sessions"), subDir, sub.id);
        }
      }

      // 2.3 Activity validation and safe stop
      for (const sub of descendants) {
        await assertAndStopActiveSession(sub.id, true);
      }
      await assertAndStopActiveSession(sessionId, false);

      // 3. Deletion order: descendant-first (reverse), parent-last
      const deletePlan = [...descendants].reverse();
      const remainingSubagentIds = descendants.map(d => d.id);

      for (const sub of deletePlan) {
        try {
          const subResult = await mutate(sub.id, async () => {
            return await deleteSession(sub.id, { skipSubagents: true, writers: descendantWriters.get(sub.id) });
          });
          deletedSubagentIds.push(sub.id);
          const rIdx = remainingSubagentIds.indexOf(sub.id);
          if (rIdx !== -1) remainingSubagentIds.splice(rIdx, 1);

          if (Array.isArray(subResult?.warnings)) {
            cleanupWarnings.push(...subResult.warnings);
          } else if (subResult?.warning) {
            cleanupWarnings.push(subResult.warning);
          }
        } catch (subErr) {
          const err = new Error(`删除子智能体 '${sub.id}' 失败: ${safeErrorMessage(subErr)}`);
          err.deletedSubagentIds = [...deletedSubagentIds];
          err.remainingSessionIds = [sessionId, ...remainingSubagentIds];
          err.partialFailure = deletedSubagentIds.length > 0;
          if (subErr?.code) err.code = subErr.code;
          throw err;
        }
      }
    } else {
      await assertAndStopActiveSession(sessionId, true);
    }

    let projectionDeletion;
    let artifactsDeleted = false;
    try {
      // Resolve/validate before cancelling the agent or changing registry state.
      let dir = await sessionDirOf(sessionId);
      const session = ctx.sessions?.get?.(sessionId);
      let agent = safeGetAgent(sessionId);
      const writers = [...initialWriters, ...sessionWriters(persistence, sessionId)];
      try {
        await assertProjectionCachePath(dirname(homePath("storages")), sessionId);
        const artifact = await readSessionArtifact(sessionId, undefined, { headerOnly: true });
        projectionDeletion = beginProjectionCacheDeletion(
          getService(ctx, "sessionProjectionCache"),
          sessionId,
          session?.header ?? artifact?.meta,
        );
      } catch (error) {
        cleanupWarnings.push("会话已删除，但未能保护投影缓存：" + safeErrorMessage(error));
      }

      if (agent !== void 0) {
        // Stop any running turn (disposed-kind suppresses re-wake).
        await awaitSessionStep(agent.cancel({ kind: "disposed" }), `取消会话 '${sessionId}' Agent`);
        // Only the host lifecycle owner may unwind agent.scope. Public idle
        // completion is sufficient to quiesce this driver without killing its factory.
        if (typeof agent.whenIdle === "function") await awaitSessionStep(agent.whenIdle(), `等待会话 '${sessionId}' Agent 空闲`);
        // Evict only this idle registration; lifetime teardown stays with its
        // owner. New hosts can publish the paired agent/disposed event here.
        try {
          const entry = ctx.agents?.store?.get?.(sessionId);
          if (entry?.agent === agent && typeof ctx.agents?.detachEntered === "function") ctx.agents.detachEntered(entry);
          else if (!entry || entry === agent || entry.agent === agent) ctx.agents?.store?.delete?.(sessionId);
        } catch (error) { throw new Error(`无法移除会话 '${sessionId}' 的 Agent 注册: ${safeErrorMessage(error)}`, { cause: error }); }
      }

      let detached = false;
      if (session !== void 0) {
        // Flush buffered events to disk first so the retirement drain is a no-op.
        if (typeof ctx.sessions?.flush === "function") await awaitSessionStep(ctx.sessions.flush(session), `刷新会话 '${sessionId}'`);
        writers.push(...sessionWriters(persistence, sessionId));
        // Detach the session store entry: emits session/disposed, which the
        // persistence write-path answers with a final drain, and the API proxy
        // relays as host/session-removed so every connected client drops the row.
        try {
          const entry = ctx.sessions?.store?.get?.(sessionId);
          if (entry !== void 0 && typeof entry.detach === "function") {
            await awaitSessionStep(entry.detach(), `分离会话 '${sessionId}'`);
            detached = true;
          }
        } catch (error) { throw new Error(`无法安全分离会话 '${sessionId}': ${safeErrorMessage(error)}`, { cause: error }); }
      }
      await closeSessionWriters(persistence, sessionId, writers);

      // A blank live session may have materialized its first artifact during
      // flush/retirement. Re-resolve after teardown rather than leaking that file.
      dir = await sessionDirOf(sessionId);

      // Workspace accounting + archive-set membership.
      await detachFromWorkspaces(sessionId);
      await unarchiveSession(sessionId);

      // Physical artifact (session.jsonl / session.jsonl.zstd) + any extras.
      if (dir !== void 0) {
        await assertSessionDirectory(homePath("sessions"), dir, sessionId);
        await rm(dir, { recursive: true, force: true });
      }
      artifactsDeleted = true;

      // Use the host queue to remove both its in-memory row and durable record.
      // Tombstones installed before disposal also stop writes still awaiting flush.
      try {
        await assertProjectionCachePath(dirname(homePath("storages")), sessionId);
        if (projectionDeletion) await projectionDeletion.remove();
        else {
          const file = homePath("storages", "session_projcache", "sessions", `${sessionId}.json`);
          if (existsSync(file)) throw new Error("宿主投影缓存删除接口不可用，缓存尚未清理");
        }
      } catch (error) {
        cleanupWarnings.push("会话已删除，但未能清理投影缓存：" + safeErrorMessage(error));
      }

      // Live detach already triggers this through the host's Session controller.
      // Cold sessions have no Session instance. Notify clients with the ID event.
      if (!detached) {
        try {
          ctx.emit?.("api-session/removed", sessionId);
        } catch (error) {
          const warn = "会话已删除，但未能同步会话列表：" + safeErrorMessage(error);
          cleanupWarnings.push(warn);
          ctx.logger.warn("dsh-workspace-manager: " + warn);
        }
      }

      const aggregatedWarning = cleanupWarnings.length > 0 ? cleanupWarnings.join("; ") : undefined;

      return {
        ok: true,
        ...(aggregatedWarning ? { warning: aggregatedWarning, warnings: cleanupWarnings } : {}),
        sessionId,
        wasLive: session !== void 0 || agent !== void 0,
        filesRemoved: dir !== void 0,
        deletedSubagents: deletedSubagentIds,
        subagentCount: deletedSubagentIds.length
      };
    } catch (parentErr) {
      if (!artifactsDeleted) projectionDeletion?.rollback();
      const err = deletedSubagentIds.length > 0
        ? new Error(`删除主会话 '${sessionId}' 失败: ${safeErrorMessage(parentErr)}`)
        : parentErr;
      err.deletedSubagentIds = [...deletedSubagentIds];
      err.remainingSessionIds = [sessionId];
      err.partialFailure = deletedSubagentIds.length > 0;
      if (parentErr?.code && err !== parentErr) err.code = parentErr.code;
      throw err;
    }
  };

  return {
    issueDeletePreview,
    consumeDeletePreview,
    findDescendantSubagents,
    readSessionArtifact,
    deleteSession,
    moveSession,
    mutate,
    withSessionCatalog,
  };
}
