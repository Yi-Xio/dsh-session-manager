import * as fs from "node:fs/promises";
import { join } from "node:path";
import { assertSessionId } from "./session-files.js";

// cache.write() may await sessions.flush() before reaching table.put(). Keep a
// lifecycle tombstone at the table entry point: queued puts precede delete(),
// later puts of the deleted lifecycle are ignored. A recreated id with a new
// identity is independent. The guard lives with the shared table.
const guards = new WeakMap();
const lifecycleKey = identity => Number.isSafeInteger(identity?.createdAt)
  ? JSON.stringify([identity.createdAt, identity.cwd ?? null, identity.isSeeded ?? false])
  : undefined;

/**
 * Install the tombstone and return the delete/rollback hooks for one session.
 *
 * Targets the DSH 0.3.0-rc.3 SessionProjectionCache: its runtime table handle
 * comes from `requireTable()`; the domain writes each session record under
 * `storages/session_projcache/sessions/<id>.json`.
 */
export function beginProjectionCacheDeletion(cache, id, header) {
  assertSessionId(id);
  const table = typeof cache?.requireTable === "function" ? cache.requireTable() : undefined;
  if (!table || !["get", "put", "delete"].every(key => typeof table[key] === "function")) return undefined;
  let guard = guards.get(table);
  if (!guard) {
    const removed = new Map();
    const put = table.put;
    table.put = function(key, record) {
      if (removed.get(key)?.has(lifecycleKey(record?.identity))) return Promise.resolve();
      return put.call(this, key, record);
    };
    guard = { removed };
    guards.set(table, guard);
  }
  const identity = table.get(id)?.identity;
  const stamps = [header, identity].map(lifecycleKey).filter(key => key !== undefined);
  if (!stamps.length && (header || identity)) throw new Error("无法确认投影缓存的会话生命周期");
  const previous = guard.removed.get(id);
  const blocked = new Set([...(previous ?? []), ...stamps]);
  guard.removed.set(id, blocked);
  return {
    remove: () => table.delete(id),
    rollback() {
      if (guard.removed.get(id) !== blocked) return;
      if (previous) guard.removed.set(id, previous); else guard.removed.delete(id);
    }
  };
}

async function regular(path, directory = false) {
  const info = await fs.lstat(path);
  if (info.isSymbolicLink() || !(directory ? info.isDirectory() : info.isFile())) {
    throw new Error("投影缓存路径不是安全的普通" + (directory ? "目录" : "文件") + ": " + path);
  }
}

// The configured home is a trusted root and may itself be a junction/symlink.
// Resolve only that root; descendants still need lstat so links inside it
// cannot redirect cache cleanup outside the configured data tree.
async function canonicalHome(home) {
  try { return await fs.realpath(home); }
  catch (error) { if (error.code === "ENOENT") return home; throw error; }
}

/** Verify the current per-record projection-cache path without following links. */
export async function assertProjectionCachePath(home, id) {
  assertSessionId(id);
  home = await canonicalHome(home);
  const paths = [home, join(home, "storages"), join(home, "storages", "session_projcache"),
    join(home, "storages", "session_projcache", "sessions"), join(home, "storages", "session_projcache", "sessions", `${id}.json`)];
  for (let i = 0; i < paths.length; i++) {
    try { await regular(paths[i], i < paths.length - 1); }
    catch (error) { if (error.code === "ENOENT") return; throw error; }
  }
}
