import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { decompressAllZstdFrames, decompressZstdFirstLine, firstZstdFrameChunks } from "./zstd-frames.js";

/**
 * Filenames tried in this order to locate a session's durable artifact.
 * DSH 0.3.0-rc.3 writes V4 and can still expose historical V3/V2/V0 files
 * through its own migrations, so discovery accepts those durable generations.
 * The list-snapshot reader is version-agnostic; no per-version codec lives
 * here.
 */
export const ARTIFACT_NAMES = [
  "session.v4.jsonl.zstd",
  "session.v3.jsonl.zstd",
  "session.v2.jsonl.zstd",
  "session.jsonl.zstd",
  "session.jsonl"
];
const MAX_HEADER_BYTES = 1024 * 1024;

export function assertSessionId(id) {
  if (typeof id !== "string" || id.trim() === "" || id === "." || id === ".."
    || /[\\/\x00-\x1f<>"|?*]/.test(id) || /[. ]$/.test(id)) {
    throw Object.assign(new Error("sessionId 必须是合法的会话标识，不能包含路径或特殊目录名"), { code: "bad-request" });
  }
  return id;
}


/**
 * Canonical durable session artifact filename pattern (derived from the same
 * contract as `parseSessionGenerationFromFilename` and `ARTIFACT_NAMES`).
 */
const CANONICAL_ARTIFACT_PATTERN = /^session(?:\.v(\d+))?\.jsonl(?:\.zstd)?$/;

/**
 * Matches canonical session artifacts (including future generations such as
 * `session.v5.jsonl.zstd`), DSH/plugin temp/migration files
 * (`session.v4.jsonl.zstd.<hex>.tmp`, `session.migration.<token>.jsonl.zstd.tmp`),
 * and plugin recovery backups (`session.v4.jsonl.zstd.<hex>.bak`,
 * `.session.v4.jsonl.zstd.<hex>.bak`), while excluding `session.lock` and
 * arbitrary non-session files in working folders under `sessions/`.
 */
const SESSION_ARTIFACT_LIKE_PATTERN = /^\.?session(?:\.(?:v\d+|migration\.[A-Za-z0-9_-]+))?\.jsonl(?:\.zstd)?(?:\.[A-Za-z0-9._-]+)?$/;

export function isSessionArtifactLikeFilename(filename) {
  return typeof filename === "string" && SESSION_ARTIFACT_LIKE_PATTERN.test(filename);
}

/**
 * Extract the JSONL session-format generation from one canonical artifact
 * filename, matching the DSH `generationLogFilename` contract:
 *   `session.v<N>.jsonl[.zstd]` returns N
 *   `session.jsonl[.zstd]`     returns 0 (generation-zero plaintext / compressed)
 * Returns `undefined` for non-canonical, temporary, or unrelated filenames.
 * Used by the host `moveSession` path to
 * keep the on-disk header.version in sync with the chosen artifact filename.
 */
export function parseSessionGenerationFromFilename(filename) {
  if (typeof filename !== "string") return undefined;
  const match = filename.match(CANONICAL_ARTIFACT_PATTERN);
  if (match === null) return undefined;
  return match[1] !== undefined ? Number(match[1]) : 0;
}

/**
 * Encode a session ID into its on-disk session directory name,
 * matching DSH kernel's `encodeSegment` contract in
 * packages/session/session-persistence-jsonl/src/format.ts:
 * - "." -> "~002E"
 * - ".." -> "~002E~002E"
 * - Safe chars [A-Za-z0-9._-] (except "~") remain unchanged
 * - Other characters (including ":", "~", non-ASCII) are escaped as ~XXXX (4-digit uppercase hex)
 */
export function encodeFsSessionSegment(raw) {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error("cannot encode an empty path segment");
  }
  if (raw === ".") return "~002E";
  if (raw === "..") return "~002E~002E";
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) {
      out += ch;
    } else {
      out += "~" + code.toString(16).toUpperCase().padStart(4, "0");
    }
  }
  return out;
}

/**
 * Encode a project directory path (cwd) into its on-disk project directory key,
 * matching DSH kernel's `projectKey` contract:
 * Wrapping "--...--" markers with path separators collapsed into "-".
 */
export function encodeProjectSegment(path) {
  if (typeof path !== "string") return "--root--";
  let readable = "";
  let separatorRun = false;
  for (let i = 0; i < path.length; i++) {
    const ch = path[i];
    const code = path.charCodeAt(i);
    if (ch === "/" || ch === "\\" || ch === ":") {
      if (!separatorRun) readable += "-";
      separatorRun = true;
    } else if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += "~" + code.toString(16).toUpperCase().padStart(4, "0");
      separatorRun = false;
    }
  }
  return "--" + (readable.replace(/^-+/, "") || "root").slice(0, 251) + "--";
}

/** Only an actual <sessions>/<project>/<session> directory may be mutated.
 * The root itself may be configured through a symlink, but neither child may
 * be a symlink/junction. Check again immediately before destructive cleanup.
 */
export async function assertSessionDirectory(root, directory, id, { allowMissing = false } = {}) {
  assertSessionId(id);
  if (typeof root !== "string" || typeof directory !== "string") {
    throw new Error("无法验证会话目录，已停止文件操作");
  }
  const base = resolve(root);
  const target = resolve(directory);
  const rel = relative(base, target);
  const parts = rel.split(sep);
  if (isAbsolute(rel) || parts.length !== 2 || parts.some(p => p === ".." || p === "." || p === "")
    || parts[1] !== encodeFsSessionSegment(id)) {
    throw new Error("会话目录超出允许范围，已停止文件操作");
  }
  const canonicalRoot = await fs.realpath(base);
  let current = base;
  for (const part of parts) {
    current = join(current, part);
    let info;
    try { info = await fs.lstat(current); }
    catch (error) {
      if (allowMissing && error.code === "ENOENT") return target;
      throw error;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error("会话目录不能是符号链接、junction 或普通文件");
    }
    const canonical = await fs.realpath(current);
    const child = relative(canonicalRoot, canonical);
    if (isAbsolute(child) || child === "" || child.split(sep).includes("..")) {
      throw new Error("会话目录解析到了允许范围之外");
    }
  }
  return target;
}

function parseHeader(content) {
  const newline = content.indexOf("\n");
  if (newline < 0) throw new Error("会话工件缺少完整头行");
  const header = JSON.parse(content.slice(0, newline));
  assertSessionId(header?.id);
  return header;
}

async function assertRegularFile(path) {
  const info = await fs.lstat(path);
  if (info.isSymbolicLink() || !info.isFile()) throw new Error("会话工件必须是普通文件，不能是符号链接");
}

function createReadAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  return Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" });
}

/** Header-only discovery: never inflate the history just to list an orphan. */
export async function readSessionHeader(path, options = {}) {
  const signal = options?.signal;
  if (signal?.aborted) throw createReadAbortError(signal);
  await assertRegularFile(path);
  const handle = await fs.open(path, "r");
  try {
    if (path.endsWith(".zstd")) {
      const decoded = await decompressZstdFirstLine(
        firstZstdFrameChunks(handle, { signal }),
        MAX_HEADER_BYTES,
        { signal }
      );
      return parseHeader(decoded.toString("utf8"));
    }
    let buffer = Buffer.alloc(0);
    while (buffer.length < MAX_HEADER_BYTES) {
      if (signal?.aborted) throw createReadAbortError(signal);
      const chunk = Buffer.alloc(Math.min(64 * 1024, MAX_HEADER_BYTES - buffer.length));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, buffer.length);
      if (bytesRead === 0) break;
      buffer = Buffer.concat([buffer, chunk.subarray(0, bytesRead)]);
      if (buffer.includes(10)) {
        return parseHeader(buffer.toString("utf8"));
      }
    }
    throw new Error("会话头行不完整或超过大小限制");
  } finally {
    await handle.close();
  }
}

/** Mutators must never publish a successfully decoded prefix as a full log. */
export async function readSessionFile(path) {
  await assertRegularFile(path);
  const bytes = await fs.readFile(path);
  let content;
  if (path.endsWith(".zstd")) {
    const decoded = await decompressAllZstdFrames(bytes);
    if (decoded.torn) throw new Error("会话日志存在截断的 Zstd 帧，拒绝重写；请先备份并修复");
    content = decoded.content.toString("utf8");
  } else {
    content = bytes.toString("utf8");
  }
  if (!content.endsWith("\n")) throw new Error("会话日志存在不完整的尾行，拒绝重写");
  return { meta: parseHeader(content), content, path, filename: basename(path) };
}

/** Inject only filesystem operations for deterministic fault-injection tests. */
export async function writeTempFile(finalPath, data, io = fs) {
  const temp = `${finalPath}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await io.open(temp, "wx", 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } catch (error) {
    try { await handle.close(); } catch { /* retain the original write error */ }
    try { await io.rm(temp, { force: true }); } catch { /* uncommitted temp only */ }
    throw error;
  }
  try { await handle.close(); }
  catch (error) {
    try { await io.rm(temp, { force: true }); } catch { /* uncommitted temp only */ }
    throw error;
  }
  return temp;
}
