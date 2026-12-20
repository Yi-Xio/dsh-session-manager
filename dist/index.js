import { createHash, randomBytes } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import * as fs from "node:fs/promises";
import { link, lstat, mkdir, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { existsSync } from "node:fs";
import { createZstdDecompress, zstdDecompress } from "node:zlib";
import { promisify } from "node:util";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
// src/shared/contract.ts
/**
* Shared contract of the dsh-workspace-manager plugin.
*
* The plugin owns one virtual unified tree layered over official DSH
* Workspaces and Sessions:
*   - every node is a generic group, a workspace, or a session leaf;
*   - a group's role (workspace-level or session-level) is derived from its
*     position in the tree rather than stored on the record;
*   - every parent node (root, group, or workspace) keeps one unified ordered
*     list of child references.
*
* Neither official workspace records, session titles, cwd, history, archive or
* pin state is stored or rewritten here. Host and Client import this module, so
* the wire shape and its validation cannot drift between them.
*/
/** Absolute prefix of the plugin's Host routes. */
const API_PREFIX = "/api/dsh-workspace-manager";
/** Group document route (GET reads, POST replaces). */
const GROUP_ROUTE = `${API_PREFIX}/groups`;
/** Session operation route (POST with `{ action }`). */
const SESSION_ROUTE = `${API_PREFIX}/session`;
/** Per-client disclosure preference route (GET reads, POST replaces). */
const EXPANSION_ROUTE = `${API_PREFIX}/expansion`;
/** File name inside `$DSH_HOME/storages/dsh-workspace-manager`. */
const GROUP_STORAGE_FILE = "groups.json";
/** File name for Host-persisted group/workspace disclosure preferences. */
const EXPANSION_STORAGE_FILE = "expansion.json";
/** Key of one group's child list. */
function groupOrderKey(id) {
	return `group:${id}`;
}
/** Key of one workspace's child list. */
function workspaceOrderKey(id) {
	return `workspace:${id}`;
}
/** The child-list key of one parent. */
function orderKeyOfParent(parent) {
	switch (parent.kind) {
		case "root": return "";
		case "group": return groupOrderKey(parent.id);
		case "workspace": return workspaceOrderKey(parent.id);
	}
}
/** Parse a child-list key back into its parent; `undefined` for unknown keys. */
function parentFromOrderKey(key) {
	if (key === "") return { kind: "root" };
	if (key.startsWith("group:")) {
		const id = key.slice(6);
		return id === "" ? void 0 : {
			kind: "group",
			id
		};
	}
	if (key.startsWith("workspace:")) {
		const id = key.slice(10);
		return id === "" ? void 0 : {
			kind: "workspace",
			id
		};
	}
}
/** Whether two node references name the same node. */
function sameNodeRef(left, right) {
	return left.kind === right.kind && left.id === right.id;
}
/** The document a fresh install starts from. */
function emptyGroupDocument() {
	return {
		revision: 0,
		groups: [],
		orders: {}
	};
}
/** Fresh disclosure state before any client has saved an explicit choice. */
function emptyExpansionSnapshot() {
	return {
		version: 0,
		expansion: {}
	};
}
/** A non-empty string no longer than `limit` characters. */
function isBoundedId(value, limit) {
	return typeof value === "string" && value.length > 0 && value.length <= limit;
}
/** Whether `value` is a plain object record. */
function isRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
/**
* Normalize one group document from the wire or from disk.
*
* Structural validity is all-or-nothing: malformed shapes, duplicate group or
* node references, missing group records, cycles, unreachable groups, orphan
* parent lists, and illegal parent/child matrices reject the whole document
* (`null`). The caller must reject the write/read without rewriting the file.
*
* Live workspace/session ownership is not knowable from this module alone;
* semantic reconciliation against official snapshots drops stale references
* and inserts missing live nodes at their default positions.
* @param raw - parsed JSON body or file content.
* @returns the normalized document, or `null` when the structure is invalid.
*/
function normalizeGroupDocument(raw) {
	if (!isRecord(raw)) return null;
	const revisionRaw = raw.revision;
	const revision = typeof revisionRaw === "number" && Number.isFinite(revisionRaw) && revisionRaw >= 0 ? Math.floor(revisionRaw) : 0;
	if (!Array.isArray(raw.groups) || raw.groups.length > 1e3) return null;
	const groups = [];
	const groupIds = /* @__PURE__ */ new Set();
	for (const entry of raw.groups) {
		if (!isRecord(entry)) return null;
		const { id, name } = entry;
		if (!isBoundedId(id, 128) || groupIds.has(id)) return null;
		if (typeof name !== "string") return null;
		const trimmed = name.trim();
		if (trimmed === "" || trimmed.length > 200) return null;
		groupIds.add(id);
		groups.push({
			id,
			name: trimmed
		});
	}
	if (!isRecord(raw.orders)) return null;
	const orders = {};
	let totalEntries = 0;
	for (const [key, value] of Object.entries(raw.orders)) {
		const parent = parentFromOrderKey(key);
		if (parent === void 0) return null;
		if (parent.kind !== "root" && !isBoundedId(parent.id, 128)) return null;
		if (parent.kind === "group" && !groupIds.has(parent.id)) return null;
		if (!Array.isArray(value)) return null;
		const refs = [];
		for (const candidate of value) {
			if (!isRecord(candidate)) return null;
			const { kind, id } = candidate;
			if (kind !== "group" && kind !== "workspace" && kind !== "session") return null;
			if (!isBoundedId(id, 128)) return null;
			refs.push({
				kind,
				id
			});
			totalEntries += 1;
			if (totalEntries > 2e4) return null;
		}
		if (refs.length > 0) orders[key] = refs;
	}
	const visitedRefs = /* @__PURE__ */ new Set();
	const visitedGroups = /* @__PURE__ */ new Set();
	const visitedParents = /* @__PURE__ */ new Set([""]);
	const pending = [{
		key: "",
		context: { parentKind: "root" }
	}];
	while (pending.length > 0) {
		const current = pending.pop();
		const list = orders[current.key];
		if (list === void 0) continue;
		for (const ref of list) {
			const refKey = `${ref.kind}:${ref.id}`;
			if (visitedRefs.has(refKey)) return null;
			visitedRefs.add(refKey);
			if (ref.kind === "group") {
				if (!groupIds.has(ref.id)) return null;
				visitedGroups.add(ref.id);
				const role = current.context.workspaceId === void 0 ? "workspace" : "session";
				const nextKey = groupOrderKey(ref.id);
				if (orders[nextKey] !== void 0) {
					if (!visitedParents.add(nextKey)) return null;
					pending.push({
						key: nextKey,
						context: {
							parentKind: "group",
							groupRole: role,
							workspaceId: current.context.workspaceId
						}
					});
				}
				continue;
			}
			if (ref.kind === "workspace") {
				if (current.context.workspaceId !== void 0) return null;
				if (current.context.parentKind === "group" && current.context.groupRole !== "workspace") return null;
				const nextKey = workspaceOrderKey(ref.id);
				if (orders[nextKey] !== void 0) {
					if (!visitedParents.add(nextKey)) return null;
					pending.push({
						key: nextKey,
						context: {
							parentKind: "workspace",
							groupRole: "session",
							workspaceId: ref.id
						}
					});
				}
				continue;
			}
			if (current.context.parentKind === "group" && current.context.groupRole === "workspace") return null;
		}
	}
	if (visitedGroups.size !== groups.length) return null;
	for (const key of Object.keys(orders)) {
		if (key === "") continue;
		if (!visitedParents.has(key)) return null;
	}
	return {
		revision,
		groups,
		orders
	};
}
/**
* Validate one whole disclosure map. Only explicit boolean choices for group
* and workspace keys are accepted; unknown keys or non-boolean values reject
* the whole map instead of silently dropping user intent.
* @param raw - parsed value from the Host, storage file or client cache.
* @returns a canonical key-sorted map, or `null` when malformed.
*/
function normalizeExpansionState(raw) {
	if (!isRecord(raw)) return null;
	const entries = Object.entries(raw);
	if (entries.length > 1e4) return null;
	const normalized = {};
	for (const [key, value] of entries.sort(([left], [right]) => left.localeCompare(right))) {
		const prefix = key.startsWith("ws:") ? "ws:" : key.startsWith("g:") ? "g:" : "";
		if (prefix === "") return null;
		if (!isBoundedId(key.slice(prefix.length), 128)) return null;
		if (typeof value !== "boolean") return null;
		normalized[key] = value;
	}
	return normalized;
}
/**
* Validate one versioned Host disclosure snapshot.
* @param raw - parsed value from the Host or its JSON file.
* @returns normalized snapshot, or `null` when the envelope is malformed.
*/
function normalizeExpansionSnapshot(raw) {
	if (!isRecord(raw)) return null;
	const { version } = raw;
	if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) return null;
	const expansion = normalizeExpansionState(raw.expansion);
	if (expansion === null) return null;
	return {
		version,
		expansion
	};
}
// src/host/request.ts
/**
* Whether a write request comes from the same origin as the page that serves
* this route.
*
* Browsers always attach `Sec-Fetch-Site` (modern) or `Origin`; a cross-site
* browser write therefore carries one and is refused unless it names this Host.
* A request carrying neither is not a browser form/JSON POST, and the desktop
* shell uses exactly that shape: its authenticated reverse proxy strips both
* headers before forwarding `/api/*` to this server. Refusing them made every
* save from the desktop app a 403 while reads (which have no fence) kept working.
* Either way the boundary is the Host's bind address, not this function: a Host
* serving a LAN address accepts header-less writes from that network too.
* @param req - incoming request.
* @returns whether the write may proceed.
*/
function sameOriginWrite(req) {
	const site = req.headers["sec-fetch-site"];
	if (typeof site === "string") return site === "same-origin" || site === "none";
	const origin = req.headers.origin;
	if (typeof origin === "string") try {
		return new URL(origin).host === req.headers.host;
	} catch {
		return false;
	}
	return true;
}
/**
* A body past {@link MAX_DOCUMENT_BYTES}, as distinct from a stream failure.
*
* The route has to tell the two apart: only a cap refusal is a `413` on a
* connection it must close itself, while a broken stream is not a fact about the
* body's size and belongs to the ordinary 500 path, where it is logged.
*/
var BodyTooLargeError = class extends Error {
	name = "BodyTooLargeError";
};
/**
* Whether one body-read failure is the size cap rather than a stream failure.
* @param error - what `readBody` rejected with.
* @returns whether the body exceeded the cap.
*/
function isBodyTooLarge(error) {
	return error instanceof BodyTooLargeError;
}
/**
* Read one request body with the byte cap.
*
* An oversize body stops the read and leaves the request paused rather than
* destroyed: the route answers `413` on that same socket and closes it once the
* answer is out, which it could not do on a connection this function had already
* torn down.
* @param req - incoming request.
* @returns the decoded body.
* @throws {BodyTooLargeError} when the body exceeds {@link MAX_DOCUMENT_BYTES};
* the caller owns the connection from then on.
* @throws the stream's own error when reading the body fails.
*/
function readBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		let refused = false;
		req.on("data", (chunk) => {
			if (refused) return;
			size += chunk.length;
			if (size > 4194304) {
				refused = true;
				req.pause();
				reject(new BodyTooLargeError("body too large"));
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			if (!refused) resolve(Buffer.concat(chunks).toString("utf8"));
		});
		req.on("error", (error) => {
			if (!refused) reject(error);
		});
	});
}
// src/host/storage.ts
/**
* Where the group document lives, and how one copy of it is read and written.
*
* The file sits in `$DSH_HOME/storages`, the directory the workspace domain
* itself uses, and every write commits through a temporary file and a rename so
* a half-written document can never be the one a reload reads back.
*/
/**
* Expand the one tilde prefix the harness accepts in a configured path.
* @param path - configured path, possibly starting with `~`, `~/`, or `~\`.
* @returns the expanded path, or the input unchanged when it has no prefix.
*/
function expandHomePath(path) {
	if (path === "~") return homedir();
	if (path.startsWith("~/") || path.startsWith("~\\")) return join(homedir(), path.slice(2));
	return path;
}
/**
* Resolve the DeepSeek Harness home exactly as the rest of the Host does
* (`@deepseek-ai/dsh-home-paths`' `resolveDshHome`).
*
* Reading `DSH_HOME` raw would diverge in three ways that matter here: a blank
* override would resolve this plugin's storage to a `storages` directory under
* the process cwd instead of `~/.dsh`, a `~/…` override would be taken
* literally and create a directory named `~`, and a relative one would keep
* depending on the cwd. The document would then land outside the tree every
* other DSH component reads, and look lost.
* @param env - environment to read; defaults to the process environment.
* @returns the absolute harness home.
*/
function resolveDshHome(env = process.env) {
	const configured = env.DSH_HOME;
	return resolve(configured !== void 0 && configured.trim().length > 0 ? expandHomePath(configured) : join(homedir(), ".dsh"));
}
/**
* Read and validate one stored group document.
*
* A missing file is a fresh install and reads as an empty document. Any other
* failure — an unreadable file, malformed JSON, or a shape the validator
* rejects — is thrown: answering "empty" there would let the Client discard its
* localStorage mirror and show an installation with no groups.
* @param file - absolute path of the stored document.
* @returns the normalized document, or an empty document when absent.
* @throws when the file exists but cannot be read or validated.
*/
async function readStoredDocument(file) {
	const raw = await readOptionalJsonFile(file);
	if (raw === void 0) return emptyGroupDocument();
	const doc = normalizeGroupDocument(raw);
	if (doc === null) throw new Error("stored group document is invalid");
	return doc;
}
/**
* Read and parse one optional JSON file.
* @param file - absolute path of the file.
* @returns the parsed value, or `undefined` when the file is absent.
* @throws when the file exists but cannot be read or parsed.
*/
async function readOptionalJsonFile(file) {
	let text;
	try {
		text = await readFile(file, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return void 0;
		throw error;
	}
	return JSON.parse(text);
}
/**
* Commit one document through a temporary file and a rename.
*
* The rename is the commit point: a reader either sees the previous document or
* this one, never a partial write.
* @param dir - directory the document belongs in; created when absent.
* @param file - absolute path of the stored document.
* @param doc - the document to store.
*/
async function writeStoredDocument(dir, file, doc) {
	await writeJsonFile(dir, file, doc);
}
/**
* Read and validate the Host-owned disclosure snapshot.
*
* A missing file is a fresh install. An existing unreadable, malformed or
* unsupported snapshot is thrown without rewriting it, so later writes cannot
* silently destroy preferences that only failed validation.
* @param file - absolute path of the stored preference file.
* @returns the normalized snapshot, or version zero with an empty map.
*/
async function readStoredExpansion(file) {
	const raw = await readOptionalJsonFile(file);
	if (raw === void 0) return emptyExpansionSnapshot();
	const snapshot = normalizeExpansionSnapshot(raw);
	if (snapshot === null) throw new Error("stored expansion preferences are invalid");
	return snapshot;
}
/** Atomically replace the Host-owned whole-map disclosure snapshot. */
async function writeStoredExpansion(dir, file, snapshot) {
	await writeJsonFile(dir, file, snapshot);
}
/** Atomically replace one JSON file via a unique temporary path and rename. */
async function writeJsonFile(dir, file, value) {
	await mkdir(dir, { recursive: true });
	const tmp = `${file}.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`;
	await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
	await rename(tmp, file);
}
// src/shared/ordering.ts
/**
* Pure read-only traversal helpers for the unified tree.
*
* These helpers derive node depth, parent, workspace scope, and group role
* from the persisted child lists. They never mutate the document and are
* shared by drag resolution, reconciliation, the browser, and the Host.
*/
/** Stable map key for a node reference. */
function nodeKey(ref) {
	return `${ref.kind}:${ref.id}`;
}
/** Group record lookup by id. */
function groupRecordOf(doc, id) {
	return doc.groups.find((group) => group.id === id);
}
/**
* Build derived location and role maps for a valid document.
* @param doc - tree document; assumed structurally valid.
* @returns locations, group roles and session-group workspace bindings.
*/
function indexTree(doc) {
	const locations = /* @__PURE__ */ new Map();
	const groupRoles = /* @__PURE__ */ new Map();
	const groupWorkspaces = /* @__PURE__ */ new Map();
	const pending = [{
		key: "",
		parent: { kind: "root" },
		depth: 0
	}];
	while (pending.length > 0) {
		const current = pending.pop();
		const list = doc.orders[current.key];
		if (list === void 0) continue;
		for (const ref of list) {
			const location = {
				ref,
				parent: current.parent,
				depth: current.depth,
				...current.workspaceId === void 0 ? {} : { workspaceId: current.workspaceId }
			};
			locations.set(nodeKey(ref), location);
			if (ref.kind === "group") {
				const role = current.workspaceId === void 0 ? "workspace" : "session";
				groupRoles.set(ref.id, role);
				if (role === "session" && current.workspaceId !== void 0) groupWorkspaces.set(ref.id, current.workspaceId);
				const groupKey = groupOrderKey(ref.id);
				if (doc.orders[groupKey] !== void 0) pending.push({
					key: groupKey,
					parent: {
						kind: "group",
						id: ref.id
					},
					depth: current.depth + 1,
					...current.workspaceId === void 0 ? {} : { workspaceId: current.workspaceId }
				});
			} else if (ref.kind === "workspace") {
				const workspaceKey = workspaceOrderKey(ref.id);
				if (doc.orders[workspaceKey] !== void 0) pending.push({
					key: workspaceKey,
					parent: {
						kind: "workspace",
						id: ref.id
					},
					depth: current.depth + 1,
					workspaceId: ref.id
				});
			}
		}
	}
	return {
		locations,
		groupRoles,
		groupWorkspaces
	};
}
/** Effective official-workspace scope of one parent. */
function workspaceIdOfParent(index, parent) {
	if (parent.kind === "workspace") return parent.id;
	if (parent.kind === "group") return index.groupWorkspaces.get(parent.id);
}
// src/shared/operations.ts
/**
* Pure mutations over the unified tree document.
*
* These functions never touch React, the DOM, or official DSH registries. They
* are shared by the Client tree, drag/drop resolution, reconciliation, and the
* Host's session cleanup so every surface applies the same tree rules.
*/
/** Whether a group parent exists in the tree. */
function parentExists(index, parent) {
	if (parent.kind === "root") return true;
	return index.locations.has(nodeKey({
		kind: parent.kind,
		id: parent.id
	}));
}
/** Whether a parent may structurally accept one session leaf. */
function parentAcceptsSession(index, parent) {
	if (parent.kind === "root" || parent.kind === "workspace") return true;
	return parent.kind === "group" && index.groupRoles.get(parent.id) === "session";
}
/** Whether a parent may structurally accept one workspace node. */
function parentAcceptsWorkspace(index, parent) {
	if (parent.kind === "root") return true;
	return parent.kind === "group" && index.groupRoles.get(parent.id) === "workspace";
}
/**
* Insert one or more new node references into a parent's unified child list.
*
* Existing refs must not already appear in the document; every ref must be
* structurally legal for the target parent. The order of `refs` is preserved.
* @param doc - tree document.
* @param parent - target parent; must already exist.
* @param index - insertion index in the parent's unified child list.
* @param refs - new references to insert.
* @returns the new document, or the input when the insertion is invalid.
*/
function insertNodes(doc, parent, index, refs) {
	if (refs.length === 0) return doc;
	const treeIndex = indexTree(doc);
	if (!parentExists(treeIndex, parent)) return doc;
	const batchKeys = /* @__PURE__ */ new Set();
	for (const ref of refs) {
		if (ref.id.length === 0 || ref.id.length > 128) return doc;
		const key = nodeKey(ref);
		if (treeIndex.locations.has(key) || batchKeys.has(key)) return doc;
		batchKeys.add(key);
		if (ref.kind === "group") {
			if (groupRecordOf(doc, ref.id) === void 0) return doc;
		} else if (ref.kind === "workspace") {
			if (!parentAcceptsWorkspace(treeIndex, parent)) return doc;
		} else if (!parentAcceptsSession(treeIndex, parent)) return doc;
	}
	const parentKey = orderKeyOfParent(parent);
	const current = doc.orders[parentKey] ?? [];
	const insertAt = Number.isFinite(index) ? Math.min(Math.max(0, Math.floor(index)), current.length) : current.length;
	const nextList = [
		...current.slice(0, insertAt),
		...refs.map((ref) => ({ ...ref })),
		...current.slice(insertAt)
	];
	return {
		...doc,
		orders: {
			...doc.orders,
			[parentKey]: nextList
		}
	};
}
/** Insert one new node reference at the target parent/index. */
function insertNode(doc, ref, parent, index) {
	return insertNodes(doc, parent, index, [ref]);
}
/**
* Place one session leaf under a parent at a final index.
*
* Unlike {@link moveNode} this also supports inserting a session that is not
* currently present (for example after the Host migrated it and cleared the
* old tree placement). Existing placements of the session are removed first.
* Target parent existence and structural session-parent rules are enforced;
* official workspace ownership is checked by the caller.
*/
function placeSession(doc, sessionId, parent, index) {
	if (sessionId.length === 0 || sessionId.length > 128) return doc;
	const treeIndex = indexTree(doc);
	if (!parentExists(treeIndex, parent)) return doc;
	if (!parentAcceptsSession(treeIndex, parent)) return doc;
	const targetKey = orderKeyOfParent(parent);
	const orders = { ...doc.orders };
	const ref = {
		kind: "session",
		id: sessionId
	};
	const location = treeIndex.locations.get(nodeKey(ref));
	if (location !== void 0) {
		const oldKey = orderKeyOfParent(location.parent);
		if (oldKey !== targetKey) {
			const oldList = (orders[oldKey] ?? []).filter((candidate) => !sameNodeRef(candidate, ref));
			if (oldList.length === 0) delete orders[oldKey];
			else orders[oldKey] = oldList;
		}
	}
	const current = orders[targetKey] ?? [];
	const existingAt = current.findIndex((candidate) => sameNodeRef(candidate, ref));
	const without = existingAt === -1 ? [...current] : [...current.slice(0, existingAt), ...current.slice(existingAt + 1)];
	const at = Math.min(Number.isFinite(index) ? Math.max(0, Math.floor(index)) : 0, without.length);
	if (existingAt !== -1 && existingAt === at) return doc;
	orders[targetKey] = [
		...without.slice(0, at),
		{ ...ref },
		...without.slice(at)
	];
	return {
		...doc,
		orders
	};
}
/** Remove session references from every child list; empty groups stay. */
function removeSessions(doc, sessionIds) {
	const dead = new Set(sessionIds);
	if (dead.size === 0) return doc;
	let changed = false;
	const orders = { ...doc.orders };
	for (const [key, list] of Object.entries(doc.orders)) {
		const next = list.filter((ref) => !(ref.kind === "session" && dead.has(ref.id)));
		if (next.length === list.length) continue;
		changed = true;
		if (next.length === 0) delete orders[key];
		else orders[key] = next;
	}
	return changed ? {
		...doc,
		orders
	} : doc;
}
/**
* Remove one deleted official workspace from the tree.
*
* Its whole session-group subtree and child lists disappear; every session
* that was under that workspace becomes an unowned root leaf, appended to the
* root list in its previous depth-first display order.
*/
function removeWorkspace(doc, workspaceId) {
	const treeIndex = indexTree(doc);
	const workspaceRef = {
		kind: "workspace",
		id: workspaceId
	};
	const location = treeIndex.locations.get(nodeKey(workspaceRef));
	if (location === void 0) return doc;
	const groupsToRemove = /* @__PURE__ */ new Set();
	const movedSessions = [];
	const walk = (refs) => {
		if (refs === void 0) return;
		for (const ref of refs) if (ref.kind === "session") movedSessions.push(ref.id);
		else if (ref.kind === "group") {
			if (groupsToRemove.has(ref.id)) continue;
			groupsToRemove.add(ref.id);
			walk(doc.orders[groupOrderKey(ref.id)]);
		}
	};
	walk(doc.orders[workspaceOrderKey(workspaceId)]);
	const orders = { ...doc.orders };
	delete orders[workspaceOrderKey(workspaceId)];
	for (const groupId of groupsToRemove) delete orders[groupOrderKey(groupId)];
	const parentKey = orderKeyOfParent(location.parent);
	const remaining = (doc.orders[parentKey] ?? []).filter((ref) => !sameNodeRef(ref, workspaceRef));
	if (remaining.length === 0) delete orders[parentKey];
	else orders[parentKey] = remaining;
	if (movedSessions.length > 0) {
		const rootList = [...orders[""] ?? []];
		for (const sessionId of movedSessions) rootList.push({
			kind: "session",
			id: sessionId
		});
		orders[""] = rootList;
	}
	return {
		...doc,
		groups: doc.groups.filter((group) => !groupsToRemove.has(group.id)),
		orders
	};
}
// src/host/move-intents.ts
/**
* Durable intent for a workspace move whose target tree placement must survive
* a crash between the official session move and the group-document commit.
*
* The intent is written before the official move starts. Recovery applies it
* only when the authoritative workspace ownership shows the session already
* belongs to the target workspace; stale intents from failed moves are dropped.
*/
/** Parse one tree target placement supplied by a Client or stored in an intent. */
function parseMovePlacement(value) {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return void 0;
	const target = value;
	if (typeof target.index !== "number" || !Number.isInteger(target.index) || target.index < 0) return void 0;
	if (target.parent === null || typeof target.parent !== "object" || Array.isArray(target.parent)) return void 0;
	const parent = target.parent;
	if (parent.kind === "root") return {
		parent: { kind: "root" },
		index: target.index
	};
	if (parent.kind !== "group" && parent.kind !== "workspace") return void 0;
	if (typeof parent.id !== "string" || parent.id.length === 0 || parent.id.length > 128) return void 0;
	return {
		parent: {
			kind: parent.kind,
			id: parent.id
		},
		index: target.index
	};
}
/** Validate one untrusted intent map read from disk. */
function normalizeMoveIntents(raw) {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
	const out = {};
	for (const [key, value] of Object.entries(raw)) {
		if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
		const record = value;
		if (typeof record.sessionId !== "string" || record.sessionId.length === 0 || record.sessionId.length > 128 || record.sessionId !== key) continue;
		if (typeof record.targetWorkspaceId !== "string" || record.targetWorkspaceId.length === 0 || record.targetWorkspaceId.length > 128) continue;
		if (typeof record.createdAt !== "number" || !Number.isFinite(record.createdAt)) continue;
		const placement = parseMovePlacement(record.placement);
		if (placement === void 0) continue;
		out[key] = {
			sessionId: record.sessionId,
			targetWorkspaceId: record.targetWorkspaceId,
			placement,
			createdAt: record.createdAt
		};
	}
	return out;
}
/** Read pending move intents; a missing file means none. */
async function readMoveIntentsFile(file) {
	return normalizeMoveIntents(await readOptionalJsonFile(file));
}
/** Persist pending move intents atomically. */
async function writeMoveIntentsFile(dir, file, intents) {
	await writeJsonFile(dir, file, intents);
}
/**
* Apply recovered intents to one document using authoritative ownership.
* @param doc - current canonical group document.
* @param intents - pending intents read from disk.
* @param ownership - authoritative workspace ownership.
* @param knownSessionIds - live session ids when the caller listed sessions; omitted means do not test existence.
* @returns updated document, whether it changed, and intent ids safe to clear.
*/
function applyPendingMoveIntents(doc, intents, ownership, knownSessionIds) {
	const list = Object.values(intents).sort((left, right) => left.createdAt - right.createdAt);
	if (list.length === 0) return {
		doc,
		changed: false,
		consumed: []
	};
	const owners = /* @__PURE__ */ new Map();
	for (const workspace of ownership) for (const raw of workspace.sessionIds) {
		const id = String(raw);
		if (!owners.has(id)) owners.set(id, workspace.workspaceId);
	}
	let current = doc;
	let changed = false;
	const consumed = [];
	for (const intent of list) {
		consumed.push(intent.sessionId);
		if (owners.get(intent.sessionId) !== intent.targetWorkspaceId) continue;
		if (knownSessionIds !== void 0 && !knownSessionIds.has(intent.sessionId)) continue;
		let next = removeSessions(current, [intent.sessionId]);
		let treeIndex = indexTree(next);
		let parent = intent.placement.parent;
		let index = intent.placement.index;
		const fallbackWorkspace = {
			kind: "workspace",
			id: intent.targetWorkspaceId
		};
		if (workspaceIdOfParent(treeIndex, parent) !== intent.targetWorkspaceId) {
			parent = fallbackWorkspace;
			index = 0;
		}
		if (parent.kind === "workspace" && !treeIndex.locations.has(nodeKey({
			kind: "workspace",
			id: parent.id
		}))) {
			next = insertNode(next, {
				kind: "workspace",
				id: parent.id
			}, { kind: "root" }, 0);
			treeIndex = indexTree(next);
		}
		const placed = placeSession(next, intent.sessionId, parent, index);
		if (placed !== next) next = placed;
		else {
			parent = fallbackWorkspace;
			index = 0;
			if (!indexTree(next).locations.has(nodeKey({
				kind: "workspace",
				id: intent.targetWorkspaceId
			}))) next = insertNode(next, {
				kind: "workspace",
				id: intent.targetWorkspaceId
			}, { kind: "root" }, 0);
			const retried = placeSession(next, intent.sessionId, parent, index);
			if (retried !== next) next = retried;
		}
		if (next !== current) {
			current = next;
			changed = true;
		}
	}
	return {
		doc: current,
		changed,
		consumed
	};
}
// src/shared/reconcile.ts
/**
* Reconcile the plugin tree with the live official workspace/session snapshots.
*
* Workspaces and sessions remain official DSH entities; this pass:
*   - removes vanished workspaces, their session-group subtrees, and their old
*     child lists, moving their sessions to the unowned root tail;
*   - removes missing/blank/subagent session references and contradicts
*     between official workspace membership and tree placement;
*   - when `fillMissing` is enabled, inserts new live workspaces/sessions at
*     their default positions (first movable position of the parent).
*/
/** Whether a live session can occupy a persisted tree node. */
function sessionEligible(session) {
	return session !== void 0 && !session.blank && session.origin !== "subagent";
}
/** Collect workspace ids in tree display order. */
function workspaceIdsInTree(doc) {
	const out = [];
	const walk = (key) => {
		const list = doc.orders[key];
		if (list === void 0) return;
		for (const ref of list) if (ref.kind === "workspace") out.push(ref.id);
		else if (ref.kind === "group") walk(groupOrderKey(ref.id));
	};
	walk("");
	return out;
}
/** All session ids currently referenced anywhere in the tree. */
function placedSessionIds(doc) {
	const out = /* @__PURE__ */ new Set();
	for (const list of Object.values(doc.orders)) for (const ref of list) if (ref.kind === "session") out.add(ref.id);
	return out;
}
/**
* Reconcile one document against the live workspaces and session facts.
*/
function reconcileDocument(input) {
	const fillMissing = input.fillMissing === true;
	const { workspaces, sessions } = input;
	let next = input.doc;
	let changed = false;
	const apply = (candidate) => {
		if (candidate !== next) {
			next = candidate;
			changed = true;
		}
	};
	const ownerBySession = /* @__PURE__ */ new Map();
	const workspaceById = /* @__PURE__ */ new Map();
	for (const workspace of workspaces) {
		workspaceById.set(workspace.workspaceId, workspace);
		for (const sessionId of workspace.sessionIds) if (!ownerBySession.has(sessionId)) ownerBySession.set(sessionId, workspace.workspaceId);
	}
	const liveWorkspaceIds = new Set(workspaceById.keys());
	for (const workspaceId of workspaceIdsInTree(next)) if (!liveWorkspaceIds.has(workspaceId)) apply(removeWorkspace(next, workspaceId));
	if (sessions !== void 0) {
		const dead = [];
		for (const list of Object.values(next.orders)) for (const ref of list) if (ref.kind === "session" && !sessionEligible(sessions.get(ref.id))) dead.push(ref.id);
		if (dead.length > 0) apply(removeSessions(next, dead));
	}
	const misplaced = [];
	let treeIndex = indexTree(next);
	for (const location of treeIndex.locations.values()) {
		if (location.ref.kind !== "session") continue;
		const expectedOwner = ownerBySession.get(location.ref.id);
		if (expectedOwner === void 0) {
			if (location.workspaceId !== void 0) misplaced.push(location.ref.id);
		} else if (location.workspaceId !== expectedOwner) misplaced.push(location.ref.id);
	}
	if (misplaced.length > 0) apply(removeSessions(next, misplaced));
	if (!fillMissing) return {
		doc: next,
		changed
	};
	const eligibleKnownIds = [];
	if (sessions !== void 0) {
		for (const [sessionId, session] of sessions) if (sessionEligible(session)) eligibleKnownIds.push(sessionId);
	}
	treeIndex = indexTree(next);
	const placed = placedSessionIds(next);
	if (sessions !== void 0) {
		const missingUnowned = [];
		for (const sessionId of eligibleKnownIds) {
			if (ownerBySession.has(sessionId) || placed.has(sessionId)) continue;
			missingUnowned.push({
				kind: "session",
				id: sessionId
			});
			placed.add(sessionId);
		}
		if (missingUnowned.length > 0) {
			apply(insertNodes(next, { kind: "root" }, 0, missingUnowned));
			treeIndex = indexTree(next);
		}
	}
	const missingWorkspaces = [];
	for (const workspace of workspaces) {
		if (treeIndex.locations.has(nodeKey({
			kind: "workspace",
			id: workspace.workspaceId
		}))) continue;
		missingWorkspaces.push({
			kind: "workspace",
			id: workspace.workspaceId
		});
	}
	if (missingWorkspaces.length > 0) {
		apply(insertNodes(next, { kind: "root" }, 0, missingWorkspaces));
		treeIndex = indexTree(next);
	}
	if (sessions !== void 0) for (const workspace of workspaces) {
		const parent = {
			kind: "workspace",
			id: workspace.workspaceId
		};
		const workspaceRef = nodeKey({
			kind: "workspace",
			id: workspace.workspaceId
		});
		if (!treeIndex.locations.has(workspaceRef)) continue;
		const missingOwned = [];
		for (const sessionId of workspace.sessionIds) {
			if (ownerBySession.get(sessionId) !== workspace.workspaceId) continue;
			if (!sessionEligible(sessions.get(sessionId))) continue;
			if (placed.has(sessionId)) continue;
			missingOwned.push({
				kind: "session",
				id: sessionId
			});
			placed.add(sessionId);
		}
		if (missingOwned.length > 0) {
			apply(insertNodes(next, parent, 0, missingOwned));
			treeIndex = indexTree(next);
		}
	}
	return {
		doc: next,
		changed
	};
}
// src/host/session/runtime.js
/**
* Small runtime helpers for the session host operations.
*
* DSH 0.3.0-rc.3 is the only supported host (`engines.dsh` is exact). Session
* move/delete still relies on a few package-private runtime fields documented
* in the design notes; this module is the only place that adapts the narrow
* Host context to those services.
*/
/** Resolve one service from the plugin's narrow context. */
function getService(ctx, name) {
	try {
		return ctx?.get?.(name);
	} catch {
		return;
	}
}
/** Read a session header from either a persistence snapshot or its raw header. */
function normalizeSessionHeader(value) {
	if (value === void 0 || value === null) return void 0;
	const header = value.header && typeof value.header === "object" ? value.header : value;
	return header && typeof header.id === "string" ? header : void 0;
}
// src/host/session/zstd-frames.js
/** Strict, generation-safe Zstandard concatenated-frame helpers.
*
* DSH session artifacts are concatenated checksummed Zstandard frames (one
* frame per durable batch), so the multi-frame boundary must be computed
* from the frame header itself, not from a magic-byte scan. This is a
* direct port of DSH's frame scanner and shares its layout contract:
*
*   - Each frame begins with the 4-byte LE magic 0xfd2fb528.
*   - Reserved bits in the frame-header descriptor byte must be zero.
*   - Each block carries a 3-byte LE header; reserved block type 0x3 fails.
*   - Optional 4-byte frame checksum is appended after the last block.
*
* @module dsh-workspace-manager/session/zstd-frames
*/
const zstdDecompressAsync = promisify(zstdDecompress);
const ZSTD_MAGIC = 4247762216;
/** Locate complete Zstandard frames; an incomplete final frame is returned
* separately as `tornStart` and can be ignored by read-only paths.
*/
function scanZstdFrames(buffer, maxFrames = Number.POSITIVE_INFINITY) {
	const frames = [];
	let offset = 0;
	while (offset < buffer.length) {
		const start = offset;
		if (buffer.length - offset < 4) return {
			frames,
			tornStart: start
		};
		if (buffer.readUint32LE(offset) != ZSTD_MAGIC) throw new Error(`corrupt Zstandard session log: invalid frame magic at byte ${offset}`);
		offset += 4;
		if (offset === buffer.length) return {
			frames,
			tornStart: start
		};
		const descriptor = buffer.readUint8(offset++);
		if ((descriptor & 24) !== 0) throw new Error(`corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`);
		const contentSizeFlag = descriptor >>> 6;
		const singleSegment = (descriptor & 32) !== 0;
		const checksum = (descriptor & 4) !== 0;
		const dictionaryFlag = descriptor & 3;
		const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
		const contentSizeBytes = contentSizeFlag === 0 ? singleSegment ? 1 : 0 : 1 << contentSizeFlag;
		const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
		if (buffer.length - offset < remainingHeaderBytes) return {
			frames,
			tornStart: start
		};
		offset += remainingHeaderBytes;
		for (;;) {
			if (buffer.length - offset < 3) return {
				frames,
				tornStart: start
			};
			const blockHeader = buffer.readUIntLE(offset, 3);
			offset += 3;
			const lastBlock = (blockHeader & 1) !== 0;
			const blockType = blockHeader >>> 1 & 3;
			const blockSize = blockHeader >>> 3;
			if (blockType === 3) throw new Error(`corrupt Zstandard session log: reserved block type at byte ${offset - 3}`);
			const payloadBytes = blockType === 1 ? 1 : blockSize;
			if (buffer.length - offset < payloadBytes) return {
				frames,
				tornStart: start
			};
			offset += payloadBytes;
			if (lastBlock) break;
		}
		if (checksum) {
			if (buffer.length - offset < 4) return {
				frames,
				tornStart: start
			};
			offset += 4;
		}
		frames.push({
			start,
			end: offset
		});
		if (frames.length === maxFrames) return { frames };
	}
	return { frames };
}
async function decompressZstdFrame(frame, options) {
	return zstdDecompressAsync(frame, options);
}
function zstdAbortError(signal) {
	if (signal?.reason instanceof Error) return signal.reason;
	return Object.assign(/* @__PURE__ */ new Error("The operation was aborted"), {
		name: "AbortError",
		code: "ABORT_ERR"
	});
}
function decompressZstdFirstLine(frame, limit, options = {}) {
	const signal = options?.signal;
	if (signal?.aborted) return Promise.reject(zstdAbortError(signal));
	return new Promise((resolve, reject) => {
		const stream = createZstdDecompress();
		const chunks = [];
		let size = 0;
		let settled = false;
		let lineFound = false;
		const onAbort = () => finish(zstdAbortError(signal));
		const finish = (error, value) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener?.("abort", onAbort);
			stream.destroy();
			if (error) reject(error);
			else resolve(value);
		};
		signal?.addEventListener?.("abort", onAbort, { once: true });
		stream.on("error", (error) => finish(error));
		stream.on("end", () => lineFound ? finish(null, Buffer.concat(chunks, size)) : finish(/* @__PURE__ */ new Error("会话头行不完整或超过大小限制")));
		stream.on("data", (chunk) => {
			if (lineFound) return;
			const newline = chunk.indexOf(10);
			const part = newline < 0 ? chunk : chunk.subarray(0, newline + 1);
			size += part.length;
			if (size > limit) return finish(/* @__PURE__ */ new Error("会话头行不完整或超过大小限制"));
			chunks.push(part);
			if (newline >= 0) lineFound = true;
		});
		if (Buffer.isBuffer(frame)) stream.end(frame);
		else pipeline(Readable.from(frame), stream).catch((error) => finish(error));
	});
}
/** Feed exactly the first complete frame, with bounded reads even for huge batches.
* Keep consuming after the first line to validate the frame/checksum before discovery.
*/
async function* firstZstdFrameChunks(handle, options = {}) {
	const signal = options?.signal;
	let position = 0;
	const exact = async (size) => {
		if (signal?.aborted) throw zstdAbortError(signal);
		const bytes = Buffer.alloc(size);
		let offset = 0;
		while (offset < size) {
			if (signal?.aborted) throw zstdAbortError(signal);
			const { bytesRead } = await handle.read(bytes, offset, size - offset, position);
			if (!bytesRead) throw new Error("会话日志存在截断的 Zstd 帧");
			offset += bytesRead;
			position += bytesRead;
		}
		return bytes;
	};
	const prefix = await exact(5);
	if (prefix.readUInt32LE(0) !== ZSTD_MAGIC) throw new Error("corrupt Zstandard session log: invalid frame magic");
	const descriptor = prefix[4];
	if (descriptor & 24) throw new Error("corrupt Zstandard session log: reserved frame-header bit");
	yield prefix;
	const sizeFlag = descriptor >>> 6;
	const singleSegment = Boolean(descriptor & 32);
	const dictionaryFlag = descriptor & 3;
	const headerSize = (singleSegment ? 0 : 1) + (dictionaryFlag === 3 ? 4 : dictionaryFlag) + (sizeFlag === 0 ? singleSegment ? 1 : 0 : 1 << sizeFlag);
	if (headerSize) yield await exact(headerSize);
	for (;;) {
		const header = await exact(3);
		const block = header.readUIntLE(0, 3);
		const type = block >>> 1 & 3;
		if (type === 3) throw new Error("corrupt Zstandard session log: reserved block type");
		yield header;
		let remaining = type === 1 ? 1 : block >>> 3;
		while (remaining) {
			const count = Math.min(remaining, 65536);
			yield await exact(count);
			remaining -= count;
		}
		if (block & 1) break;
	}
	if (descriptor & 4) yield await exact(4);
}
async function decompressAllZstdFrames(buffer) {
	const scan = scanZstdFrames(buffer);
	if (scan.frames.length === 0) throw new Error("empty or header-less Zstandard session log");
	const decoded = [];
	for (const frame of scan.frames) decoded.push(await decompressZstdFrame(buffer.subarray(frame.start, frame.end)));
	return {
		content: Buffer.concat(decoded),
		frameCount: decoded.length,
		torn: scan.tornStart !== void 0
	};
}
// src/host/session/session-files.js
/**
* Filenames tried in this order to locate a session's durable artifact.
* DSH 0.3.0-rc.3 writes V4 and can still expose historical V3/V2/V0 files
* through its own migrations, so discovery accepts those durable generations.
* The list-snapshot reader is version-agnostic; no per-version codec lives
* here.
*/
const ARTIFACT_NAMES = [
	"session.v4.jsonl.zstd",
	"session.v3.jsonl.zstd",
	"session.v2.jsonl.zstd",
	"session.jsonl.zstd",
	"session.jsonl"
];
const MAX_HEADER_BYTES = 1048576;
function assertSessionId(id) {
	if (typeof id !== "string" || id.trim() === "" || id === "." || id === ".." || /[\\/\x00-\x1f<>"|?*]/.test(id) || /[. ]$/.test(id)) throw Object.assign(/* @__PURE__ */ new Error("sessionId 必须是合法的会话标识，不能包含路径或特殊目录名"), { code: "bad-request" });
	return id;
}
/**
* Canonical durable session artifact filename pattern (derived from the same
* contract as `parseSessionGenerationFromFilename` and `ARTIFACT_NAMES`).
*/
const CANONICAL_ARTIFACT_PATTERN = /^session(?:\.v(\d+))?\.jsonl(?:\.zstd)?$/;
/**
* Extract the JSONL session-format generation from one canonical artifact
* filename, matching the DSH `generationLogFilename` contract:
*   `session.v<N>.jsonl[.zstd]` returns N
*   `session.jsonl[.zstd]`     returns 0 (generation-zero plaintext / compressed)
* Returns `undefined` for non-canonical, temporary, or unrelated filenames.
* Used by the host `moveSession` path to
* keep the on-disk header.version in sync with the chosen artifact filename.
*/
function parseSessionGenerationFromFilename(filename) {
	if (typeof filename !== "string") return void 0;
	const match = filename.match(CANONICAL_ARTIFACT_PATTERN);
	if (match === null) return void 0;
	return match[1] !== void 0 ? Number(match[1]) : 0;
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
function encodeFsSessionSegment(raw) {
	if (typeof raw !== "string" || raw.length === 0) throw new Error("cannot encode an empty path segment");
	if (raw === ".") return "~002E";
	if (raw === "..") return "~002E~002E";
	let out = "";
	for (let i = 0; i < raw.length; i++) {
		const code = raw.charCodeAt(i);
		const ch = String.fromCharCode(code);
		if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) out += ch;
		else out += "~" + code.toString(16).toUpperCase().padStart(4, "0");
	}
	return out;
}
/** Only an actual <sessions>/<project>/<session> directory may be mutated.
* The root itself may be configured through a symlink, but neither child may
* be a symlink/junction. Check again immediately before destructive cleanup.
*/
async function assertSessionDirectory(root, directory, id, { allowMissing = false } = {}) {
	assertSessionId(id);
	if (typeof root !== "string" || typeof directory !== "string") throw new Error("无法验证会话目录，已停止文件操作");
	const base = resolve(root);
	const target = resolve(directory);
	const rel = relative(base, target);
	const parts = rel.split(sep);
	if (isAbsolute(rel) || parts.length !== 2 || parts.some((p) => p === ".." || p === "." || p === "") || parts[1] !== encodeFsSessionSegment(id)) throw new Error("会话目录超出允许范围，已停止文件操作");
	const canonicalRoot = await fs.realpath(base);
	let current = base;
	for (const part of parts) {
		current = join(current, part);
		let info;
		try {
			info = await fs.lstat(current);
		} catch (error) {
			if (allowMissing && error.code === "ENOENT") return target;
			throw error;
		}
		if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("会话目录不能是符号链接、junction 或普通文件");
		const canonical = await fs.realpath(current);
		const child = relative(canonicalRoot, canonical);
		if (isAbsolute(child) || child === "" || child.split(sep).includes("..")) throw new Error("会话目录解析到了允许范围之外");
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
	return Object.assign(/* @__PURE__ */ new Error("The operation was aborted"), {
		name: "AbortError",
		code: "ABORT_ERR"
	});
}
/** Header-only discovery: never inflate the history just to list an orphan. */
async function readSessionHeader(path, options = {}) {
	const signal = options?.signal;
	if (signal?.aborted) throw createReadAbortError(signal);
	await assertRegularFile(path);
	const handle = await fs.open(path, "r");
	try {
		if (path.endsWith(".zstd")) return parseHeader((await decompressZstdFirstLine(firstZstdFrameChunks(handle, { signal }), MAX_HEADER_BYTES, { signal })).toString("utf8"));
		let buffer = Buffer.alloc(0);
		while (buffer.length < MAX_HEADER_BYTES) {
			if (signal?.aborted) throw createReadAbortError(signal);
			const chunk = Buffer.alloc(Math.min(65536, MAX_HEADER_BYTES - buffer.length));
			const { bytesRead } = await handle.read(chunk, 0, chunk.length, buffer.length);
			if (bytesRead === 0) break;
			buffer = Buffer.concat([buffer, chunk.subarray(0, bytesRead)]);
			if (buffer.includes(10)) return parseHeader(buffer.toString("utf8"));
		}
		throw new Error("会话头行不完整或超过大小限制");
	} finally {
		await handle.close();
	}
}
/** Mutators must never publish a successfully decoded prefix as a full log. */
async function readSessionFile(path) {
	await assertRegularFile(path);
	const bytes = await fs.readFile(path);
	let content;
	if (path.endsWith(".zstd")) {
		const decoded = await decompressAllZstdFrames(bytes);
		if (decoded.torn) throw new Error("会话日志存在截断的 Zstd 帧，拒绝重写；请先备份并修复");
		content = decoded.content.toString("utf8");
	} else content = bytes.toString("utf8");
	if (!content.endsWith("\n")) throw new Error("会话日志存在不完整的尾行，拒绝重写");
	return {
		meta: parseHeader(content),
		content,
		path,
		filename: basename(path)
	};
}
/** Inject only filesystem operations for deterministic fault-injection tests. */
async function writeTempFile(finalPath, data, io = fs) {
	const temp = `${finalPath}.${randomBytes(6).toString("hex")}.tmp`;
	const handle = await io.open(temp, "wx", 384);
	try {
		await handle.writeFile(data);
		await handle.sync();
	} catch (error) {
		try {
			await handle.close();
		} catch {}
		try {
			await io.rm(temp, { force: true });
		} catch {}
		throw error;
	}
	try {
		await handle.close();
	} catch (error) {
		try {
			await io.rm(temp, { force: true });
		} catch {}
		throw error;
	}
	return temp;
}
// src/host/session/projection-cache.js
const guards = /* @__PURE__ */ new WeakMap();
const lifecycleKey = (identity) => Number.isSafeInteger(identity?.createdAt) ? JSON.stringify([
	identity.createdAt,
	identity.cwd ?? null,
	identity.isSeeded ?? false
]) : void 0;
/**
* Install the tombstone and return the delete/rollback hooks for one session.
*
* Targets the DSH 0.3.0-rc.3 SessionProjectionCache: its runtime table handle
* comes from `requireTable()`; the domain writes each session record under
* `storages/session_projcache/sessions/<id>.json`.
*/
function beginProjectionCacheDeletion(cache, id, header) {
	assertSessionId(id);
	const table = typeof cache?.requireTable === "function" ? cache.requireTable() : void 0;
	if (!table || ![
		"get",
		"put",
		"delete"
	].every((key) => typeof table[key] === "function")) return void 0;
	let guard = guards.get(table);
	if (!guard) {
		const removed = /* @__PURE__ */ new Map();
		const put = table.put;
		table.put = function(key, record) {
			if (removed.get(key)?.has(lifecycleKey(record?.identity))) return Promise.resolve();
			return put.call(this, key, record);
		};
		guard = { removed };
		guards.set(table, guard);
	}
	const identity = table.get(id)?.identity;
	const stamps = [header, identity].map(lifecycleKey).filter((key) => key !== void 0);
	if (!stamps.length && (header || identity)) throw new Error("无法确认投影缓存的会话生命周期");
	const previous = guard.removed.get(id);
	const blocked = /* @__PURE__ */ new Set([...previous ?? [], ...stamps]);
	guard.removed.set(id, blocked);
	return {
		remove: () => table.delete(id),
		rollback() {
			if (guard.removed.get(id) !== blocked) return;
			if (previous) guard.removed.set(id, previous);
			else guard.removed.delete(id);
		}
	};
}
async function regular(path, directory = false) {
	const info = await fs.lstat(path);
	if (info.isSymbolicLink() || !(directory ? info.isDirectory() : info.isFile())) throw new Error("投影缓存路径不是安全的普通" + (directory ? "目录" : "文件") + ": " + path);
}
async function canonicalHome(home) {
	try {
		return await fs.realpath(home);
	} catch (error) {
		if (error.code === "ENOENT") return home;
		throw error;
	}
}
/** Verify the current per-record projection-cache path without following links. */
async function assertProjectionCachePath(home, id) {
	assertSessionId(id);
	home = await canonicalHome(home);
	const paths = [
		home,
		join(home, "storages"),
		join(home, "storages", "session_projcache"),
		join(home, "storages", "session_projcache", "sessions"),
		join(home, "storages", "session_projcache", "sessions", `${id}.json`)
	];
	for (let i = 0; i < paths.length; i++) try {
		await regular(paths[i], i < paths.length - 1);
	} catch (error) {
		if (error.code === "ENOENT") return;
		throw error;
	}
}
// src/host/session/session-lifecycle.js
/** Bounded completion is a prerequisite for destructive work, never success. */
function awaitSessionStep(operation, label, timeoutMs = 3e3) {
	return awaitWithTimeout(operation, timeoutMs, Object.assign(/* @__PURE__ */ new Error(`${label}超时，已停止后续删除`), { code: "session-teardown-timeout" }));
}
async function awaitWithTimeout(operation, timeoutMs, timeoutError) {
	let timer;
	try {
		return await Promise.race([operation, new Promise((_, reject) => {
			timer = setTimeout(() => reject(timeoutError), timeoutMs);
		})]);
	} finally {
		clearTimeout(timer);
	}
}
/** Snapshot before detach: disposed starts asynchronous close, but does not await it.
* openHandles also contains writers whose retirement has already started.
*/
function sessionWriters(persistence, id) {
	const writers = /* @__PURE__ */ new Set();
	const direct = persistence?.tracker?.writers?.get?.(id);
	if (direct) writers.add(direct);
	const handles = persistence?.tracker?.openHandles;
	if (handles && typeof handles[Symbol.iterator] === "function") {
		for (const handle of handles) if (handle.id === id && handle.access === "write") writers.add(handle);
	}
	return [...writers];
}
async function closeSessionWriters(persistence, id, writers) {
	for (const writer of new Set(writers)) {
		if (typeof writer.close !== "function") throw Object.assign(/* @__PURE__ */ new Error("宿主未提供可等待的会话写入关闭接口，会话文件未删除"), { code: "session-writer-close-unavailable" });
		await awaitSessionStep(writer.close(), `关闭会话 '${id}' 写入`);
	}
}
// src/host/session/worktree-safety.js
function refuse(message, code = "worktree-move-unsupported") {
	throw Object.assign(new Error(message), { code });
}
/** Read-only admission: conversation rehoming cannot rebind Git ownership. */
async function assertWorktreeMoveSafe(ctx, id, header, content) {
	let cwd = header.cwd;
	let linked = false;
	let packed = false;
	for (const line of content.split("\n").slice(1)) {
		if (!line) continue;
		let event;
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		if (event?.type === "plugin:worktree/created") linked = true;
		if ((event?.type === "workspace-root/change" || event?.type === "working-directory/change") && typeof event.data?.cwd === "string") cwd = event.data.cwd;
		if (!Number.isInteger(event?.seq)) packed = true;
	}
	if (getService(ctx, "worktrees") && !linked) {
		const projections = getService(ctx, "sessionProjections");
		const query = getService(ctx, "sessionQuery");
		const live = getService(ctx, "sessions")?.get?.(id);
		let snapshot;
		if (typeof projections?.snapshot === "function") {
			if (live) snapshot = projections.snapshot(live, ["worktree", "workingDirectory"]);
			else if (typeof query?.inspectSession === "function") snapshot = await query.inspectSession(id, (session) => projections.snapshot(session, ["worktree", "workingDirectory"]));
		}
		if (snapshot) {
			const creations = snapshot.values?.worktree;
			if (!Array.isArray(creations)) refuse("无法确认会话的 Git Worktree 关联，未移动会话", "worktree-state-unavailable");
			linked = creations.length > 0;
			if (typeof snapshot.values?.workingDirectory === "string") cwd = snapshot.values.workingDirectory;
		} else if (packed) refuse("无法安全解析会话的 Git Worktree 关联，未移动会话", "worktree-state-unavailable");
	}
	if (!linked && typeof cwd === "string" && isAbsolute(cwd)) try {
		const git = await lstat(join(cwd, ".git"));
		linked = git.isFile() || git.isSymbolicLink();
	} catch (error) {
		if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
	}
	if (linked) refuse("会话关联 Git Worktree 或独立 Git 目录，无法安全跨工作区重绑定；会话和工作树均未移动");
}
// src/host/session/session-core.js
/**
* Session move/delete core, extracted from dsh-session-manager@0.8.1 (MIT).
* See THIRD-PARTY-NOTICES.md. Only the cross-workspace move and deletion
* paths are retained; workspace archive, preset migration, annotations,
* update checking and the HTTP surface are not part of this module.
*/
const isHiddenChildOrigin = (origin) => origin === "subagent" || origin === "side";
function safeJson(value) {
	try {
		return JSON.stringify(value);
	} catch {
		return "[unserializable]";
	}
}
/** Like safeJson but used as the user-facing error string in HTTP responses. */
function safeErrorMessage(error) {
	if (error === null || error === void 0) return `<nullish:${typeof error}>`;
	if (typeof error === "string") return error;
	if (typeof error === "object") {
		if (typeof error.message === "string" && error.message.length > 0) return error.message;
		if (typeof error.code === "string" && error.code.length > 0) return `[code=${error.code}]`;
	}
	try {
		return JSON.stringify(error);
	} catch {
		return String(error);
	}
}
const DISK_HEADER_CACHE_LIMIT = 2e3;
function createAbortError(signal) {
	if (signal?.reason instanceof Error) return signal.reason;
	return Object.assign(/* @__PURE__ */ new Error("The operation was aborted"), {
		name: "AbortError",
		code: "ABORT_ERR"
	});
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
		Promise.resolve(promise).then((value) => {
			signal.removeEventListener?.("abort", onAbort);
			resolve(value);
		}, (error) => {
			signal.removeEventListener?.("abort", onAbort);
			reject(error);
		});
	});
}
const yieldEventLoop = () => new Promise((resolve) => setImmediate(resolve));
function liveWriterOf(persistence, sessionId) {
	const writers = persistence?.tracker?.writers;
	return typeof writers?.get === "function" ? writers.get(sessionId) : void 0;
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
	if (writer === void 0 || writer === null) throw new Error("当前 DSH 运行时未暴露可重绑定的 live persistence writer，无法安全迁移运行中的会话；请先关闭会话后重试");
	if (typeof writer.header !== "object" || writer.header === null) throw new Error("当前持久化后端的 live writer 不支持安全重绑定；请先关闭会话后重试");
	writer.header = Object.freeze({ ...newHeader });
	return writer;
}
const scanSessionHeaders = async (persistence, homePath, options = {}) => {
	const { signal, diskHeaderCache, listRows } = options || {};
	const checkAborted = () => {
		if (signal?.aborted) throw createAbortError(signal);
	};
	const seen = /* @__PURE__ */ new Set();
	const headers = [];
	const errors = [];
	let listed = false;
	let persisted = false;
	const list = typeof listRows === "function" ? listRows : typeof persistence?.list === "function" ? () => persistence.list() : void 0;
	if (typeof list === "function") try {
		checkAborted();
		const rows = await raceWithAbort(Promise.resolve().then(() => list()), signal);
		if (!Array.isArray(rows)) throw new Error("会话列表返回了无效数据");
		for (const row of rows) {
			const header = normalizeSessionHeader(row);
			if (!header) {
				errors.push(/* @__PURE__ */ new Error("会话列表包含无效 header"));
				continue;
			}
			try {
				assertSessionId(header.id);
			} catch (error) {
				errors.push(error);
				continue;
			}
			if (!seen.has(header.id)) {
				seen.add(header.id);
				headers.push(header);
			}
		}
		listed = true;
		persisted = true;
	} catch (error) {
		if (signal?.aborted) throw createAbortError(signal);
		errors.push(error);
	}
	const result = () => ({
		headers,
		persisted,
		complete: listed && errors.length === 0,
		errors
	});
	checkAborted();
	if (typeof list === "function" && !persisted) return result();
	const knownDirs = new Set([...seen].map((id) => encodeFsSessionSegment(id)));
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
		if (proj.isSymbolicLink()) {
			errors.push(/* @__PURE__ */ new Error(`跳过符号链接项目目录 (${projDir})`));
			continue;
		}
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
			if (entry.isSymbolicLink()) {
				errors.push(/* @__PURE__ */ new Error(`跳过符号链接会话目录 (${dir})`));
				continue;
			}
			if (!entry.isDirectory()) continue;
			if (knownDirs.has(entry.name)) continue;
			let found = false;
			for (const filename of ARTIFACT_NAMES) {
				const filePath = join(dir, filename);
				try {
					let header;
					if (diskHeaderCache instanceof Map) {
						const info = await lstat(filePath);
						if (info.isSymbolicLink() || !info.isFile()) throw new Error("会话工件必须是普通文件，不能是符号链接");
						const cached = diskHeaderCache.get(filePath);
						if (cached && cached.ino === info.ino && cached.size === info.size && cached.mtimeMs === info.mtimeMs) header = cached.header;
						else {
							header = await readSessionHeader(filePath, { signal });
							if (diskHeaderCache.size >= DISK_HEADER_CACHE_LIMIT) diskHeaderCache.clear();
							diskHeaderCache.set(filePath, {
								ino: info.ino,
								size: info.size,
								mtimeMs: info.mtimeMs,
								header
							});
						}
					} else header = await readSessionHeader(filePath, { signal });
					if (encodeFsSessionSegment(header.id) !== entry.name) throw new Error("会话目录与 header id 不一致");
					if (!seen.has(header.id)) {
						seen.add(header.id);
						headers.push(header);
					}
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
			if (!found) try {
				if (!(await raceWithAbort(readdir(dir, { withFileTypes: true }), signal)).some((e) => !e.isDirectory() && isSessionArtifactLikeFilename(e.name))) continue;
				errors.push(/* @__PURE__ */ new Error("无法完整读取会话目录: " + dir));
			} catch (error) {
				if (signal?.aborted) throw createAbortError(signal);
				const msg = safeErrorMessage(error);
				errors.push(new Error(msg.includes(dir) ? msg : `${msg} (${dir})`));
			}
		}
	}
	return result();
};
const canonicalizeDirectory = async (path) => {
	if (typeof path !== "string" || path === "") return void 0;
	try {
		return await realpath(path);
	} catch {
		return;
	}
};
function createSessionCore(ctx, options) {
	const home = options?.home;
	if (typeof home !== "string" || home === "") throw new TypeError("createSessionCore requires the resolved DSH home");
	const homePath = (...segments) => join(home, ...segments);
	const requirePersistence = () => {
		const persistence = getService(ctx, "sessionPersistence");
		if (persistence === void 0) throw new Error("sessionPersistence 服务不可用");
		return persistence;
	};
	let sessionCatalogDepth = 0;
	let sessionCatalogCache = null;
	/** List persistence rows once per explicit catalog-scoped operation. */
	const listPersistenceRows = async () => {
		const persistence = requirePersistence();
		if (sessionCatalogDepth === 0) return persistence.list();
		if (sessionCatalogCache === null) sessionCatalogCache = Promise.resolve().then(() => persistence.list());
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
	const deletePreviews = /* @__PURE__ */ new Map();
	const issueDeletePreview = (ids, descendants) => {
		const now = Date.now();
		for (const [token, preview] of deletePreviews) if (preview.expiresAt <= now) deletePreviews.delete(token);
		if (deletePreviews.size >= 256) deletePreviews.delete(deletePreviews.keys().next().value);
		const token = randomBytes(32).toString("hex");
		deletePreviews.set(token, {
			targets: JSON.stringify(ids),
			expiresAt: now + 12e4,
			allowed: /* @__PURE__ */ new Set([...ids, ...descendants.map((child) => child.id)])
		});
		return token;
	};
	const consumeDeletePreview = (token, ids) => {
		const preview = deletePreviews.get(token);
		if (!preview || preview.targets !== JSON.stringify(ids) || preview.expiresAt <= Date.now()) throw Object.assign(/* @__PURE__ */ new Error("请重新打开删除预览，再确认删除"), { code: "delete-preview-required" });
		deletePreviews.delete(token);
		return preview.allowed;
	};
	const safeGetAgent = (sessionId) => {
		try {
			return getService(ctx, "agents")?.get?.(sessionId);
		} catch {
			return;
		}
	};
	/** Durable workspace membership for one entity. The record account is the
	* authoritative persisted list on DSH 0.3.0-rc.3 (registry entities expose it as
	* the private `record` field); the runtime `sessionIds` getter is filtered
	* by the canonical-cwd index and may hide real members whose index entry is
	* stale, so operations must read the durable account instead. */
	const workspaceMemberIds = (entity) => {
		if (entity === null || entity === void 0) return [];
		const record = entity.record;
		if (record !== null && record !== void 0 && Array.isArray(record.sessionIds)) return record.sessionIds;
		return [];
	};
	const operations = /* @__PURE__ */ new Map();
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
		const error = /* @__PURE__ */ new Error(`cannot unarchive session '${sessionId}': workspaceRegistry service is unavailable`);
		error.code = "workspace-registry-unavailable";
		throw error;
	};
	const detachFromWorkspaces = async (sessionId) => {
		const registry = getService(ctx, "workspaceRegistry");
		if (!registry || typeof registry.list !== "function") throw new Error("workspaceRegistry 服务不可用");
		for (const entity of registry.list()) if (workspaceMemberIds(entity).includes(sessionId)) await entity.detachSession(sessionId);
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
		if (typeof zstdCompress !== "function") throw new Error("当前 Node 运行时没有 zstd 支持，无法迁移 zstd 编码的会话工件");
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
			if (live !== void 0 && live !== null && live.header !== void 0) return live.header;
		} catch {}
		try {
			const indexed = getService(ctx, "workspaceRegistry")?.headers?.get?.(sessionId);
			if (indexed !== void 0) return indexed;
		} catch {}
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
			let entities;
			let inTarget;
			let stale;
			try {
				if (typeof registry?.list !== "function") throw new Error("workspace registry 不可用");
				const listed = registry.list();
				if (!Array.isArray(listed)) throw new Error("workspace registry 返回了无效数据");
				entities = listed;
				inTarget = workspaceMemberIds(target).includes(sessionId);
				stale = entities.filter((entity) => entity !== target && entity.id !== target.id && workspaceMemberIds(entity).includes(sessionId));
			} catch (cause) {
				const error = /* @__PURE__ */ new Error("无法确认会话当前的工作区归属状态（" + safeErrorMessage(cause) + "），已拒绝修复操作");
				error.code = "workspace-membership-unknown";
				throw error;
			}
			if (stale.length > 0) {
				const names = stale.map((entity) => entity.title || entity.id).join("、");
				const error = /* @__PURE__ */ new Error("会话当前登记在其他工作区（" + names + "），与其 cwd 指向的目标工作区不一致。为避免修复失败造成数据损失，已拒绝自动迁移；请先处理该归属冲突，或使用真正的跨工作区移动");
				error.code = "workspace-membership-conflict";
				throw error;
			}
			if (inTarget) return {
				status: "already-member",
				attached: false
			};
			if (typeof target.attachSession !== "function") {
				const error = /* @__PURE__ */ new Error("当前 DSH 宿主未提供官方工作区归属接口（attachSession），无法补全会话归属");
				error.code = "workspace-attach-unavailable";
				throw error;
			}
			const effective = effectiveSessionHeader(sessionId, storedHeader);
			if (effective === void 0 || typeof effective.cwd !== "string" || effective.cwd === "") {
				const error = /* @__PURE__ */ new Error("拒绝补全归属：会话没有可校验的 cwd，官方接口无法登记");
				error.code = "workspace-repair-unsafe";
				throw error;
			}
			const canonical = await canonicalizeDirectory(effective.cwd);
			if (canonical === void 0 || canonical !== target.path) {
				const error = /* @__PURE__ */ new Error("拒绝补全归属：会话当前 cwd（" + effective.cwd + "）解析后与目标工作区（" + target.path + "）不一致，官方接口会拒绝登记；未做任何修改");
				error.code = "workspace-repair-unsafe";
				throw error;
			}
			try {
				await target.attachSession(sessionId);
			} catch (cause) {
				const error = /* @__PURE__ */ new Error("补全归属失败：" + safeErrorMessage(cause));
				error.code = "workspace-repair-failed";
				throw error;
			}
			return {
				status: "attached",
				attached: true
			};
		};
		if (registry === void 0 || typeof registry.enqueueOperation !== "function") throw new Error("workspaceRegistry 服务不可用");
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
		if (service !== void 0 && typeof service.set === "function" && agent !== void 0) try {
			const cwd = await service.set(agent, targetPath);
			return {
				status: "synced",
				cwd: typeof cwd === "string" && cwd !== "" ? cwd : targetPath
			};
		} catch (error) {
			if (!(error?.code === "INACTIVE_EFFECT" || String(error?.message || error).toLowerCase().includes("inactive") || String(error?.message || error).toLowerCase().includes("fiber"))) {
				ctx.logger.warn(`dsh-workspace-manager: moved "${safeJson(session?.id)}" but the host rejected the working-directory change: ${safeErrorMessage(error)}`);
				return {
					status: "restart-required",
					reason: safeErrorMessage(error)
				};
			}
		}
		if (session === void 0 || session === null || typeof session.append !== "function") return {
			status: "restart-required",
			reason: "no live session to record the working-directory change"
		};
		try {
			session.append("workspace-root/change", { cwd: targetPath });
			return {
				status: "recorded",
				cwd: targetPath
			};
		} catch (error) {
			ctx.logger.warn(`dsh-workspace-manager: moved "${safeJson(session.id)}" but could not record the workspace-root change: ${safeErrorMessage(error)}`);
			return {
				status: "restart-required",
				reason: safeErrorMessage(error)
			};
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
		const body = rest.endsWith(nl) ? rest.slice(0, -1) : rest;
		if (body === "") return {
			rest,
			status: "header-only"
		};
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
			if (event.seq !== index) hasNonSequentialSeq = true;
			if (event.type === "workspace-root/change") {
				lastChange = event.data?.cwd;
				lastChangeSelectsHost = event.data?.host !== void 0;
			}
		}
		if (lastChange === void 0) return {
			rest,
			status: "header-only"
		};
		if (lastChange === targetPath && !lastChangeSelectsHost) return {
			rest,
			status: "already-target"
		};
		if (hasPackedOrUnparseableRows || hasNonSequentialSeq) {
			const error = /* @__PURE__ */ new Error("无法安全同步会话工作目录（会话日志包含压缩行且已有工作目录变更历史），为防止工作目录不一致，已取消移动。原始会话保持原状");
			error.code = "working-directory-sync-unsafe";
			throw error;
		}
		return {
			rest: `${body}${nl}${JSON.stringify({
				type: "workspace-root/change",
				seq: lines.length,
				time: Date.now(),
				data: { cwd: targetPath }
			})}${nl}`,
			status: "recorded"
		};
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
		if (typeof persistence.locate !== "function") throw new Error("当前持久化后端不支持 JSONL 会话工件定位，无法跨工作区移动");
		if (typeof persistence.stat !== "function") throw new Error("当前持久化后端不支持单会话定位，无法跨工作区移动");
		const target = registry.list().find((entity) => entity.id === targetWorkspaceId);
		if (target === void 0) {
			const error = /* @__PURE__ */ new Error(`目标工作区不存在: ${targetWorkspaceId}`);
			error.code = "workspace-not-found";
			throw error;
		}
		const targetPath = target.path;
		const storedHeader = normalizeSessionHeader(await persistence.stat(sessionId));
		if (storedHeader === void 0) {
			const error = /* @__PURE__ */ new Error(`会话 ${sessionId} 没有磁盘记录（不存在，或是一个尚未发送任何消息的空白会话），无法移动`);
			error.code = "session-not-found";
			throw error;
		}
		if (storedHeader.id !== sessionId) throw new Error("持久化服务返回的会话头与请求 id 不一致，拒绝移动");
		if (storedHeader.origin === "subagent") {
			const error = /* @__PURE__ */ new Error("子代理（subagent）会话不支持跨工作区移动");
			error.code = "subagent-unsupported";
			throw error;
		}
		if (storedHeader.origin === "side") {
			const error = /* @__PURE__ */ new Error("侧边（side）会话不支持跨工作区移动");
			error.code = "side-unsupported";
			throw error;
		}
		if (storedHeader.cwd !== void 0) {
			let currentCanonical;
			try {
				currentCanonical = await realpath(storedHeader.cwd);
			} catch {}
			if (currentCanonical === targetPath) {
				const repair = await repairWorkspaceMembership(target, sessionId, storedHeader);
				return {
					ok: true,
					sessionId,
					moved: false,
					attached: repair.attached,
					membership: repair.status,
					message: repair.attached ? "会话已归属目标工作区（已补全归属记录）" : "会话已属于目标工作区"
				};
			}
		}
		const liveSession = ctx.sessions.get(sessionId);
		if (liveSession !== void 0 && liveWriterOf(persistence, sessionId) === void 0) throw new Error("当前 DSH 运行时未暴露可重绑定的 live persistence writer，无法安全迁移运行中的会话；请先关闭会话后重试");
		let liveAgent;
		try {
			liveAgent = ctx.agents.get(sessionId);
		} catch {
			liveAgent = void 0;
		}
		if (liveSession !== void 0) {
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
			try {
				oldHeader = JSON.parse(raw.content.slice(0, newlineAt));
			} catch (error) {
				throw new Error(`会话工件头行无法解析: ${String(error)}`);
			}
			if (oldHeader.id !== sessionId) throw new Error("会话工件头行 id 与请求不符，拒绝移动");
			const newHeader = {
				...oldHeader,
				cwd: targetPath
			};
			const oldPath = raw.path ?? persistence.locate(raw.meta)?.path;
			const newLocation = persistence.locate(newHeader);
			if (typeof oldPath !== "string" || newLocation === void 0) throw new Error("持久化后端无法定位会话工件路径");
			const targetFilename = liveSession !== void 0 ? basename(newLocation.path) : raw.filename ?? basename(oldPath);
			const targetDir = dirname(newLocation.path);
			const newPath = join(targetDir, targetFilename);
			const expectedVersion = parseSessionGenerationFromFilename(targetFilename);
			if (typeof expectedVersion === "number") newHeader.version = expectedVersion;
			const root = homePath("sessions");
			await assertSessionDirectory(root, dirname(oldPath), sessionId);
			const siblings = (await readdir(dirname(oldPath), { withFileTypes: true })).filter((entry) => entry.name !== basename(oldPath) && !(sourceLock && entry.name === "session.lock" && entry.isFile())).map((entry) => entry.name);
			if (siblings.length) throw new Error("源会话目录含额外文件，已停止移动：" + siblings.join("、"));
			await assertSessionDirectory(root, dirname(newPath), sessionId, { allowMissing: true });
			try {
				await lstat(newPath);
				throw new Error("目标位置已有会话工件，拒绝覆盖");
			} catch (error) {
				if (error.code !== "ENOENT") throw error;
			}
			if (oldPath === newPath) throw new Error("会话源路径与目标路径相同，但 cwd 不一致，拒绝覆盖");
			const bodyRehome = liveSession === void 0 ? rehomeColdWorkingDirectory(rest, targetPath) : {
				rest,
				status: "live"
			};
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
				const targetLock = join(targetDir, "session.lock");
				try {
					await link(sourceLock, targetLock);
				} catch (error) {
					if (error.code !== "EEXIST") throw error;
				}
				const source = await lstat(sourceLock, { bigint: true });
				const target = await lstat(targetLock, { bigint: true });
				if (!source.isFile() || !target.isFile() || source.dev !== target.dev || source.ino !== target.ino) throw new Error("目标会话目录已有独立锁文件，已停止移动");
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
				try {
					await rename(oldHidden, oldPath);
				} catch (rollbackError) {
					throw new AggregateError([error, rollbackError], "移动发布失败且回滚失败；原始会话保留在 " + oldHidden + "，新文件保留在 " + tempNew);
				}
				try {
					await rm(tempNew, { force: true });
				} catch {}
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
					const sources = registry.list().filter((entity) => entity.id !== target.id && workspaceMemberIds(entity).includes(sessionId));
					for (const entity of sources) {
						await entity.detachSession(sessionId);
						detachedFrom.push(entity.id);
					}
					await target.attachSession(sessionId);
					targetAttached = true;
				});
			} catch (error) {
				const rollbackErrors = [];
				const attempt = async (operation) => {
					try {
						await operation();
					} catch (failure) {
						rollbackErrors.push(failure);
					}
				};
				await attempt(() => {
					if (liveSession && oldLiveHeader) liveSession.header = oldLiveHeader;
				});
				await attempt(() => {
					if (liveWriter && oldWriterHeader) liveWriter.header = oldWriterHeader;
				});
				for (const [index, previous] of [
					["headers", oldIndexedHeader],
					["sessionPaths", oldIndexedPath],
					["invalidSessionPaths", oldInvalidPath]
				]) await attempt(() => previous === void 0 ? registry[index]?.delete?.(sessionId) : registry[index]?.set?.(sessionId, previous));
				try {
					await rename(oldHidden, oldPath);
					await rm(newPath, { force: true });
				} catch (failure) {
					rollbackErrors.push(failure);
				}
				if (targetAttached || detachedFrom.length) await attempt(() => registry.enqueueOperation(async () => {
					if (targetAttached) await target.detachSession(sessionId);
					for (const id of detachedFrom) {
						const entity = registry.list().find((candidate) => candidate.id === id);
						if (!entity) throw new Error("无法恢复工作区归属：" + id);
						await entity.attachSession(sessionId);
					}
				}));
				if (rollbackErrors.length) throw new AggregateError([error, ...rollbackErrors], "移动失败且回滚不完整，请检查源文件 " + oldPath + "、备份 " + oldHidden + " 与目标 " + newPath + "：" + rollbackErrors.map(safeErrorMessage).join("；"));
				throw error;
			}
			try {
				await rm(oldHidden, { force: true });
			} catch {}
			try {
				await assertSessionDirectory(root, dirname(oldPath), sessionId);
				if (sourceLock) {
					const targetLock = join(dirname(newPath), "session.lock");
					const source = await lstat(sourceLock, { bigint: true });
					const target = await lstat(targetLock, { bigint: true });
					if (!source.isFile() || !target.isFile() || source.dev !== target.dev || source.ino !== target.ino) throw new Error("source and target session lock files no longer share an inode");
					await rm(sourceLock, { force: true });
				}
				await rmdir(dirname(oldPath));
			} catch (error) {
				ctx.logger.warn(`dsh-workspace-manager: old directory retained: ${String(error)}`);
			}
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
			const source = await readSessionArtifact(sessionId, void 0, {
				storedHeader,
				headerOnly: true
			});
			if (!source) throw new Error("读取会话工件失败：未找到会话文件");
			const dir = dirname(source.path);
			const lockPath = join(dir, "session.lock");
			const lock = await lstat(lockPath, { bigint: true }).catch((error) => {
				if (error.code !== "ENOENT") throw error;
			});
			if (lock && !lock.isFile()) throw new Error("源会话目录含额外文件：session.lock 必须是普通文件");
			if (lock && lock.size !== 0n) throw new Error("源 session.lock 含有未知数据，已停止移动");
			if (liveSession && process.platform !== "win32" && (lock || typeof persistence.acquireLease === "function")) {
				const held = liveWriterOf(persistence, sessionId)?.lease?.held;
				const inode = held?.kind === "posix" ? await held.handle.stat({ bigint: true }) : void 0;
				if (!lock || !inode || inode.ino !== lock.ino || inode.dev !== lock.dev) throw new Error("无法确认当前 writer 持有源会话写锁，已停止移动");
			}
			let lease;
			if (!liveSession && (lock || process.platform !== "win32" && typeof persistence.acquireLease === "function")) {
				if (typeof persistence.acquireLease !== "function") throw new Error("无法验证源会话写锁，请检查持久化后端");
				lease = await persistence.acquireLease(sessionId, void 0, dir);
				if (typeof lease?.release !== "function") throw new Error("宿主未提供有效的源会话租约，已停止移动");
			}
			try {
				const raw = await readSessionFile(source.path);
				return await moveArtifact(raw, lock || lease ? lockPath : void 0);
			} finally {
				await lease?.release();
			}
		})();
		const cache = getService(ctx, "sessionProjectionCache");
		if (cache !== void 0 && liveSession === void 0) try {
			const table = typeof cache.requireTable === "function" ? cache.requireTable() : void 0;
			if (typeof table?.delete !== "function") throw new Error("投影缓存表不可用");
			await table.delete(sessionId);
		} catch (error) {
			ctx.logger.warn(`dsh-workspace-manager: post-move projection cache sync failed for "${sessionId}": ${safeErrorMessage(error)}`);
		}
		let workingDirectory = movedArtifact?.workingDirectory ?? "not-needed";
		let restartRequired = false;
		if (liveSession !== void 0) {
			const rehomed = await rehomeLiveWorkingDirectory({
				agent: liveAgent,
				session: liveSession,
				targetPath
			});
			workingDirectory = rehomed.status;
			if (rehomed.status === "restart-required") restartRequired = true;
			if (cache !== void 0 && typeof cache.write === "function") try {
				await cache.write(liveSession);
			} catch (error) {
				ctx.logger.warn(`dsh-workspace-manager: post-move working-directory checkpoint failed for "${sessionId}": ${safeErrorMessage(error)}`);
			}
		} else if (workingDirectory === "restart-required") restartRequired = true;
		result.workingDirectory = workingDirectory;
		result.restartRequired = restartRequired;
		ctx.logger.info(`dsh-workspace-manager: moved "${sessionId}" to workspace "${target.id}" (in-place file rename, live agent retained)`);
		return result;
	};
	const readSessionArtifact = async (sessionId, signal, { headerOnly = false, storedHeader } = {}) => {
		assertSessionId(sessionId);
		const persistence = requirePersistence();
		const root = homePath("sessions");
		const read = async (path) => headerOnly ? {
			meta: await readSessionHeader(path),
			path
		} : readSessionFile(path);
		let header = storedHeader;
		if (header === void 0 && typeof persistence?.list === "function") try {
			header = (await listPersistenceRows()).map(normalizeSessionHeader).find((item) => item?.id === sessionId);
		} catch (error) {
			if (signal?.aborted) throw error;
		}
		if (header !== void 0) {
			if (typeof persistence.locate !== "function") throw new Error("当前持久化后端不支持 JSONL 会话工件定位");
			const path = persistence.locate(header)?.path;
			if (typeof path === "string") try {
				await assertSessionDirectory(root, dirname(path), sessionId);
				const artifact = await read(path);
				if (artifact.meta.id !== sessionId) throw new Error("会话工件 header id 与请求不一致");
				return artifact;
			} catch (error) {
				if (error.code !== "ENOENT") throw error;
			}
		}
		let projects;
		try {
			projects = await readdir(root, { withFileTypes: true });
		} catch (error) {
			if (error.code === "ENOENT") return void 0;
			throw error;
		}
		for (const proj of projects) {
			if (!proj.isDirectory() || proj.isSymbolicLink() || proj.name === ".segments") continue;
			const dir = join(root, proj.name, encodeFsSessionSegment(sessionId));
			try {
				await assertSessionDirectory(root, dir, sessionId);
			} catch (error) {
				if (error.code === "ENOENT") continue;
				throw error;
			}
			for (const filename of ARTIFACT_NAMES) try {
				const artifact = await read(join(dir, filename));
				if (artifact.meta.id !== sessionId) throw new Error("会话工件 header id 与请求不一致");
				return artifact;
			} catch (error) {
				if (error.code !== "ENOENT") throw error;
			}
		}
	};
	const sessionDirOf = async (sessionId, storedHeader) => {
		const artifact = await readSessionArtifact(sessionId, void 0, {
			headerOnly: true,
			storedHeader
		});
		return artifact === void 0 ? void 0 : dirname(artifact.path);
	};
	const diskHeaderCache = /* @__PURE__ */ new Map();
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
				...typeof persistence?.list === "function" ? { listRows: listPersistenceRows } : {}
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
			if (!entry.settled && entry.waiters === 0) entry.controller.abort();
		};
		const onCallerAbort = () => release();
		signal?.addEventListener?.("abort", onCallerAbort, { once: true });
		try {
			if (signal?.aborted) throw createAbortError(signal);
			return await raceWithAbort(entry.promise, signal);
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
		const roots = Array.from(new Set((rootSessionIds || []).filter((id) => typeof id === "string" && id.trim() !== "")));
		if (roots.length === 0) return [];
		for (const id of roots) assertSessionId(id);
		const headerMap = /* @__PURE__ */ new Map();
		try {
			const live = getService(ctx, "sessions")?.list?.();
			if (Array.isArray(live)) {
				for (const s of live) if (s?.header?.id) headerMap.set(s.header.id, s.header);
			}
		} catch {}
		const scanResult = await acquireHeaderScan(signal);
		if (!scanResult || !scanResult.complete || Array.isArray(scanResult.errors) && scanResult.errors.length > 0) {
			const errSummary = (scanResult?.errors || []).map(safeErrorMessage).join("; ") || "扫描未完成";
			throw new Error("扫描子智能体会话失败 (元数据不完整): " + errSummary);
		}
		if (Array.isArray(scanResult.headers)) {
			for (const h of scanResult.headers) if (h?.id) headerMap.set(h.id, {
				...headerMap.get(h.id) || {},
				...h
			});
		}
		const childrenByParent = /* @__PURE__ */ new Map();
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
		for (let index = 0; index < parents.length; index++) for (const child of childrenByParent.get(parents[index]) || []) {
			if (visited.has(child.id)) continue;
			visited.add(child.id);
			parents.push(child.id);
			descendants.push(child);
		}
		const verifiedDescendants = [];
		for (const sub of descendants) {
			if (signal?.aborted) throw createAbortError(signal);
			assertSessionId(sub.id);
			const dir = await raceWithAbort(sessionDirOf(sub.id, sub), signal);
			const isLive = getService(ctx, "sessions")?.get?.(sub.id) !== void 0 || safeGetAgent(sub.id) !== void 0;
			if (dir !== void 0 || isLive) verifiedDescendants.push({
				...sub,
				dir
			});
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
		if (typeof ctx.waterfall === "function") try {
			waterfallActivities = await ctx.waterfall("workspace/session-activity", { sessionId }, () => Promise.resolve([]));
		} catch (err) {
			throw new Error(`无法检查会话 '${sessionId}' 的活动状态: ${safeErrorMessage(err)}`);
		}
		if (!(activeTurn !== void 0 || agentRunning || Array.isArray(waterfallActivities) && waterfallActivities.length > 0)) return;
		const registry = getService(ctx, "workspaceRegistry");
		const hasAgent = liveAgent !== void 0;
		if (!(typeof registry?.stopSessionActivity === "function" || typeof ctx.parallel === "function" || typeof liveAgent?.cancel === "function")) {
			const label = isSubagent ? `子智能体 '${sessionId}'` : `会话 '${sessionId}'`;
			throw new Error(`无法安全停止运行中的${label}: 没有可用的停止接口`);
		}
		if (hasAgent) {
			if (typeof liveAgent.cancel === "function") await awaitSessionStep(liveAgent.cancel({ kind: "disposed" }), `取消会话 '${sessionId}' Agent`);
		}
		if (typeof registry?.stopSessionActivity === "function") try {
			await awaitSessionStep(registry.stopSessionActivity(sessionId), `停止会话 '${sessionId}' 活动`);
		} catch (err) {
			throw new Error(`停止会话 '${sessionId}' 活动失败: ${safeErrorMessage(err)}`);
		}
		else if (typeof ctx.parallel === "function") try {
			await awaitSessionStep(ctx.parallel("workspace/session-stop", { sessionId }), `停止会话 '${sessionId}' 活动`);
		} catch (err) {
			throw new Error(`停止会话 '${sessionId}' 活动失败: ${safeErrorMessage(err)}`);
		}
		if (typeof liveAgent?.whenIdle === "function") await awaitSessionStep(liveAgent.whenIdle(), `等待会话 '${sessionId}' Agent 空闲`);
		const postAgent = safeGetAgent(sessionId);
		if (postAgent?.status === "running" || postAgent?.busy === true) {
			const label = isSubagent ? `子智能体 '${sessionId}'` : `会话 '${sessionId}'`;
			throw new Error(`${label} 仍在运行中，无法安全停止`);
		}
		const remaining = typeof ctx.waterfall === "function" ? await awaitSessionStep(ctx.waterfall("workspace/session-activity", { sessionId }, () => Promise.resolve([])), `确认会话 '${sessionId}' 已停止`) : [];
		if (!Array.isArray(remaining) || remaining.length > 0 || liveSession?.activeTurn != null) throw new Error(`会话 '${sessionId}' 仍有活动任务，未删除文件`);
	};
	const deleteSession = async (sessionId, options = {}) => {
		assertSessionId(sessionId);
		const persistence = requirePersistence();
		if (typeof persistence.locate !== "function") throw Object.assign(/* @__PURE__ */ new Error("当前持久化后端不是受支持的 JSONL 会话存储，无法安全删除会话"), { code: "persistence-unsupported" });
		const initialWriters = options.writers ?? sessionWriters(persistence, sessionId);
		let deletedSubagentIds = [];
		const cleanupWarnings = [];
		if (!options.skipSubagents) {
			const descendants = await findDescendantSubagents([sessionId]);
			if (descendants.some((child) => !options.allowed.has(child.id))) throw Object.assign(/* @__PURE__ */ new Error("子会话范围已变化，请重新预览"), { code: "delete-preview-required" });
			const descendantWriters = new Map(descendants.map((sub) => [sub.id, sessionWriters(persistence, sub.id)]));
			assertSessionId(sessionId);
			for (const sub of descendants) assertSessionId(sub.id);
			const mainDir = await sessionDirOf(sessionId);
			if (mainDir !== void 0) await assertSessionDirectory(homePath("sessions"), mainDir, sessionId);
			for (const sub of descendants) {
				const subDir = sub.dir ?? await sessionDirOf(sub.id, sub);
				if (subDir !== void 0) await assertSessionDirectory(homePath("sessions"), subDir, sub.id);
			}
			for (const sub of descendants) await assertAndStopActiveSession(sub.id, true);
			await assertAndStopActiveSession(sessionId, false);
			const deletePlan = [...descendants].reverse();
			const remainingSubagentIds = descendants.map((d) => d.id);
			for (const sub of deletePlan) try {
				const subResult = await mutate(sub.id, async () => {
					return await deleteSession(sub.id, {
						skipSubagents: true,
						writers: descendantWriters.get(sub.id)
					});
				});
				deletedSubagentIds.push(sub.id);
				const rIdx = remainingSubagentIds.indexOf(sub.id);
				if (rIdx !== -1) remainingSubagentIds.splice(rIdx, 1);
				if (Array.isArray(subResult?.warnings)) cleanupWarnings.push(...subResult.warnings);
				else if (subResult?.warning) cleanupWarnings.push(subResult.warning);
			} catch (subErr) {
				const err = /* @__PURE__ */ new Error(`删除子智能体 '${sub.id}' 失败: ${safeErrorMessage(subErr)}`);
				err.deletedSubagentIds = [...deletedSubagentIds];
				err.remainingSessionIds = [sessionId, ...remainingSubagentIds];
				err.partialFailure = deletedSubagentIds.length > 0;
				if (subErr?.code) err.code = subErr.code;
				throw err;
			}
		} else await assertAndStopActiveSession(sessionId, true);
		let projectionDeletion;
		let artifactsDeleted = false;
		try {
			let dir = await sessionDirOf(sessionId);
			const session = ctx.sessions?.get?.(sessionId);
			let agent = safeGetAgent(sessionId);
			const writers = [...initialWriters, ...sessionWriters(persistence, sessionId)];
			try {
				await assertProjectionCachePath(dirname(homePath("storages")), sessionId);
				const artifact = await readSessionArtifact(sessionId, void 0, { headerOnly: true });
				projectionDeletion = beginProjectionCacheDeletion(getService(ctx, "sessionProjectionCache"), sessionId, session?.header ?? artifact?.meta);
			} catch (error) {
				cleanupWarnings.push("会话已删除，但未能保护投影缓存：" + safeErrorMessage(error));
			}
			if (agent !== void 0) {
				await awaitSessionStep(agent.cancel({ kind: "disposed" }), `取消会话 '${sessionId}' Agent`);
				if (typeof agent.whenIdle === "function") await awaitSessionStep(agent.whenIdle(), `等待会话 '${sessionId}' Agent 空闲`);
				try {
					const entry = ctx.agents?.store?.get?.(sessionId);
					if (entry?.agent === agent && typeof ctx.agents?.detachEntered === "function") ctx.agents.detachEntered(entry);
					else if (!entry || entry === agent || entry.agent === agent) ctx.agents?.store?.delete?.(sessionId);
				} catch (error) {
					throw new Error(`无法移除会话 '${sessionId}' 的 Agent 注册: ${safeErrorMessage(error)}`, { cause: error });
				}
			}
			let detached = false;
			if (session !== void 0) {
				if (typeof ctx.sessions?.flush === "function") await awaitSessionStep(ctx.sessions.flush(session), `刷新会话 '${sessionId}'`);
				writers.push(...sessionWriters(persistence, sessionId));
				try {
					const entry = ctx.sessions?.store?.get?.(sessionId);
					if (entry !== void 0 && typeof entry.detach === "function") {
						await awaitSessionStep(entry.detach(), `分离会话 '${sessionId}'`);
						detached = true;
					}
				} catch (error) {
					throw new Error(`无法安全分离会话 '${sessionId}': ${safeErrorMessage(error)}`, { cause: error });
				}
			}
			await closeSessionWriters(persistence, sessionId, writers);
			dir = await sessionDirOf(sessionId);
			await detachFromWorkspaces(sessionId);
			await unarchiveSession(sessionId);
			if (dir !== void 0) {
				await assertSessionDirectory(homePath("sessions"), dir, sessionId);
				await rm(dir, {
					recursive: true,
					force: true
				});
			}
			artifactsDeleted = true;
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
			if (!detached) try {
				ctx.emit?.("api-session/removed", sessionId);
			} catch (error) {
				const warn = "会话已删除，但未能同步会话列表：" + safeErrorMessage(error);
				cleanupWarnings.push(warn);
				ctx.logger.warn("dsh-workspace-manager: " + warn);
			}
			const aggregatedWarning = cleanupWarnings.length > 0 ? cleanupWarnings.join("; ") : void 0;
			return {
				ok: true,
				...aggregatedWarning ? {
					warning: aggregatedWarning,
					warnings: cleanupWarnings
				} : {},
				sessionId,
				wasLive: session !== void 0 || agent !== void 0,
				filesRemoved: dir !== void 0,
				deletedSubagents: deletedSubagentIds,
				subagentCount: deletedSubagentIds.length
			};
		} catch (parentErr) {
			if (!artifactsDeleted) projectionDeletion?.rollback();
			const err = deletedSubagentIds.length > 0 ? /* @__PURE__ */ new Error(`删除主会话 '${sessionId}' 失败: ${safeErrorMessage(parentErr)}`) : parentErr;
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
		withSessionCatalog
	};
}
// src/host/session-context.ts
/**
* Build the narrow session-core context from the plugin's Cordis context.
* @param ctx - plugin host context.
* @returns facade exposing only the session core's consumed members.
*/
function createSessionContext(ctx) {
	const source = ctx;
	const read = (name) => {
		try {
			return source[name];
		} catch {
			return;
		}
	};
	const callable = (name) => {
		const value = read(name);
		return (...args) => {
			if (typeof value !== "function") return void 0;
			return value.apply(ctx, args);
		};
	};
	return {
		get logger() {
			return read("logger");
		},
		get sessions() {
			return read("sessions");
		},
		get agents() {
			return read("agents");
		},
		get workspaceRegistry() {
			return read("workspaceRegistry");
		},
		get(name) {
			try {
				if (typeof ctx.get === "function") return ctx.get(name);
			} catch {}
			return read(name);
		},
		...typeof source.waterfall === "function" ? { waterfall: callable("waterfall") } : {},
		...typeof source.parallel === "function" ? { parallel: callable("parallel") } : {},
		...typeof source.emit === "function" ? { emit: callable("emit") } : {}
	};
}
// src/index.ts
/**
* Services the Host half uses. The session move/delete core reads
* `ctx.sessions`, `ctx.agents` and `ctx.workspaceRegistry` directly, and the
* session runtime resolves the persistence services; Cordis refuses undeclared direct
* property access, so they are listed here before activation.
*/
const inject = [
	"webServer",
	"workspaceRegistry",
	"sessions",
	"agents",
	"sessionPersistence"
];
function errorStatus(error) {
	const code = error?.code;
	if (code === "body-too-large") return 413;
	if (code === "delete-preview-required") return 409;
	if (code === "session-not-found" || code === "workspace-not-found" || code === "not-found") return 404;
	if (code === "invalid-request" || code === "bad-request") return 400;
	if (code === "worktree-move-unsupported" || code === "worktree-state-unavailable" || code === "working-directory-sync-unsafe") return 409;
	return 500;
}
function messageOf(error) {
	return error instanceof Error ? error.message : String(error);
}
/**
* Opaque HTTP validator for one full canonical snapshot. The document revision
* covers every tree change; the ownership digest also detects membership-only
* changes such as an official new-session event before any tree write.
*/
function snapshotEtag(snapshot) {
	const digest = createHash("sha256");
	digest.update(`revision:${String(snapshot.doc.revision)}`);
	for (const workspace of snapshot.ownership) {
		digest.update(`\nworkspace:${workspace.workspaceId}:${String(workspace.sessionIds.length)}`);
		for (const sessionId of workspace.sessionIds) digest.update(`\n${sessionId}`);
	}
	return `"dsm-${digest.digest("base64url")}"`;
}
/** Opaque validator for one versioned disclosure map. */
function expansionEtag(snapshot) {
	return `"dsm-exp-${String(snapshot.version)}"`;
}
/** Whether a parent already exists in the tree index (`root` always does). */
function hasParentLocation(tree, parent) {
	return parent.kind === "root" || tree.locations.has(nodeKey({
		kind: parent.kind,
		id: parent.id
	}));
}
/** Read the durable member list; malformed entities fail closed as a whole. */
function workspaceSessionIds(entity) {
	const raw = entity.record?.sessionIds;
	if (!Array.isArray(raw)) return void 0;
	const ids = raw.filter((id) => typeof id === "string" && id !== "");
	return ids.length === raw.length ? ids : void 0;
}
/** Extract identity/origin from one official SessionPersistenceSnapshot. */
function headerFacts(value) {
	if (value === null || typeof value !== "object") return void 0;
	const header = value.header;
	if (header === null || typeof header !== "object") return void 0;
	const id = header.id;
	if (typeof id !== "string" || id === "") return void 0;
	const origin = typeof header.origin === "string" && header.origin !== "" ? header.origin : void 0;
	return {
		id,
		...origin === void 0 ? {} : { origin }
	};
}
/**
* Read the official workspace/session facts available to the Host.
*
* Returns `undefined` when either service is absent or a listing cannot be
* trusted; cleanup then keeps session data untouched rather than guessing.
*/
async function readLiveFacts(ctx) {
	const workspaces = readWorkspaceOwnership(ctx);
	if (workspaces === void 0) return void 0;
	const persistence = ctx.get("sessionPersistence");
	const liveSessions = ctx.get("sessions");
	const sessionQuery = ctx.get("sessionQuery");
	const readBlank = typeof liveSessions?.get === "function" && typeof sessionQuery?.getListMetadata === "function" ? (sessionId) => {
		try {
			const session = liveSessions.get(sessionId);
			if (session === void 0) return false;
			return sessionQuery.getListMetadata(session)?.blank === true;
		} catch {
			return false;
		}
	} : () => false;
	let sessions;
	if (persistence !== void 0 && typeof persistence.list === "function") try {
		const listed = await persistence.list();
		if (Array.isArray(listed)) {
			const map = /* @__PURE__ */ new Map();
			let complete = true;
			for (const entry of listed) {
				const facts = headerFacts(entry);
				if (facts === void 0) {
					complete = false;
					break;
				}
				map.set(facts.id, {
					blank: readBlank(facts.id),
					...facts.origin === void 0 ? {} : { origin: facts.origin }
				});
			}
			if (complete) sessions = map;
		}
	} catch {
		sessions = void 0;
	}
	return {
		workspaces,
		sessions
	};
}
/**
* Read the authoritative workspace membership from the official registry.
*
* The durable record is authoritative: the registry's runtime getter filters
* by its startup/live cwd index and can hide a real member while that index is
* stale. Returns `undefined` when the registry is unavailable or malformed.
*/
function readWorkspaceOwnership(ctx) {
	const registry = ctx.get("workspaceRegistry");
	if (registry === void 0 || typeof registry.list !== "function") return void 0;
	let entities;
	try {
		entities = registry.list();
	} catch {
		return;
	}
	const workspaces = [];
	for (const entity of entities) {
		if (entity === null || typeof entity !== "object") return void 0;
		const record = entity;
		if (typeof record.id !== "string" || record.id === "") return void 0;
		const sessionIds = workspaceSessionIds(record);
		if (sessionIds === void 0) return void 0;
		workspaces.push({
			workspaceId: record.id,
			sessionIds
		});
	}
	return workspaces;
}
/** Detached copy of one authoritative ownership snapshot. */
function cloneOwnership(ownership) {
	return ownership.map((entry) => ({
		workspaceId: entry.workspaceId,
		sessionIds: [...entry.sessionIds]
	}));
}
/** Structural equality for two registry ownership snapshots. */
function sameOwnership(left, right) {
	if (left.length !== right.length) return false;
	for (let index = 0; index < left.length; index += 1) {
		const a = left[index];
		const b = right[index];
		if (a.workspaceId !== b.workspaceId || a.sessionIds.length !== b.sessionIds.length) return false;
		for (let member = 0; member < a.sessionIds.length; member += 1) if (a.sessionIds[member] !== b.sessionIds[member]) return false;
	}
	return true;
}
/** One Host response snapshot combining the document and ownership facts. */
function groupsSnapshot(doc, ownership) {
	return {
		doc,
		ownership: cloneOwnership(ownership)
	};
}
/**
* Register the plugin routes. Returns the disposers so Cordis can unwind them.
*/
function apply(ctx) {
	const webServer = ctx.get("webServer");
	if (webServer === void 0) {
		ctx.logger.warn("dsh-workspace-manager: webServer service is unavailable; plugin routes are disabled");
		return;
	}
	const home = resolveDshHome();
	const dir = join(home, "storages", "dsh-workspace-manager");
	const file = join(dir, GROUP_STORAGE_FILE);
	const expansionFile = join(dir, EXPANSION_STORAGE_FILE);
	let cache;
	let cachedOwnership = [];
	let sessionFactsEpoch = 0;
	let ownershipEpoch = 0;
	let cachedFacts;
	const invalidateSessionFacts = () => {
		sessionFactsEpoch += 1;
	};
	const invalidateOwnership = () => {
		ownershipEpoch += 1;
	};
	/**
	* Refresh synchronous workspace ownership after a Host write. A changed
	* snapshot advances ownershipEpoch so the next GET reconciles the cached
	* document with the reusable session catalog instead of treating the write
	* response as already reconciled. Unchanged ownership keeps the fast path.
	*/
	const refreshOwnership = () => {
		const ownership = readWorkspaceOwnership(ctx);
		if (ownership === void 0) return void 0;
		if (!sameOwnership(cachedOwnership, ownership)) ownershipEpoch += 1;
		cachedOwnership = ownership;
		return ownership;
	};
	let writeTail = Promise.resolve();
	const intentFile = join(dir, "move-intents.json");
	let intentsCache;
	let intentTail = Promise.resolve();
	const activeMoveSessions = /* @__PURE__ */ new Set();
	let expansionCache;
	let expansionTail = Promise.resolve();
	const loadMoveIntents = async () => {
		if (intentsCache !== void 0) return intentsCache;
		try {
			intentsCache = await readMoveIntentsFile(intentFile);
		} catch (error) {
			ctx.logger.warn(`dsh-workspace-manager: pending move intents could not be read: ${messageOf(error)}`);
			intentsCache = {};
		}
		return intentsCache;
	};
	const updateMoveIntents = (mutate) => {
		const run = intentTail.then(async () => {
			const current = await loadMoveIntents();
			const next = mutate(current);
			if (next === current) return;
			await writeMoveIntentsFile(dir, intentFile, next);
			intentsCache = next;
		});
		intentTail = run.then(() => void 0, () => void 0);
		return run;
	};
	const recordMoveIntent = (intent) => updateMoveIntents((current) => ({
		...current,
		[intent.sessionId]: intent
	}));
	const dropMoveIntents = (sessionIds) => updateMoveIntents((current) => {
		let changed = false;
		const next = { ...current };
		for (const sessionId of sessionIds) if (Object.prototype.hasOwnProperty.call(next, sessionId)) {
			delete next[sessionId];
			changed = true;
		}
		return changed ? next : current;
	});
	const recoverMoveIntents = async (doc, ownership, knownSessionIds) => {
		const intents = await loadMoveIntents();
		const pending = {};
		for (const [id, intent] of Object.entries(intents)) if (!activeMoveSessions.has(id)) pending[id] = intent;
		if (Object.keys(pending).length === 0) return {
			doc,
			changed: false,
			consumed: []
		};
		return applyPendingMoveIntents(doc, pending, ownership, knownSessionIds);
	};
	/**
	* Load and reconcile one document. Callers must already hold `writeTail`
	* because reconciliation may commit the reconciled revision to disk.
	*/
	const readDocLocked = async (refresh = false) => {
		if (cache !== void 0 && !refresh) return cache;
		let next = cache ?? await readStoredDocument(file);
		let dirty = false;
		let consumedIntents = [];
		const sessionEpochBefore = sessionFactsEpoch;
		const ownershipEpochBefore = ownershipEpoch;
		let live;
		if (cachedFacts !== void 0 && cachedFacts.sessionEpoch === sessionEpochBefore) {
			const workspaces = readWorkspaceOwnership(ctx);
			live = workspaces === void 0 ? void 0 : {
				workspaces,
				sessions: cachedFacts.sessions
			};
			if (workspaces !== void 0) cachedFacts = {
				sessionEpoch: sessionEpochBefore,
				ownershipEpoch: ownershipEpochBefore,
				workspaces,
				sessions: cachedFacts.sessions
			};
		} else {
			live = await readLiveFacts(ctx);
			if (live !== void 0 && live.sessions !== void 0 && sessionFactsEpoch === sessionEpochBefore && ownershipEpoch === ownershipEpochBefore) cachedFacts = {
				sessionEpoch: sessionEpochBefore,
				ownershipEpoch: ownershipEpochBefore,
				workspaces: live.workspaces,
				sessions: live.sessions
			};
			else cachedFacts = void 0;
		}
		if (live !== void 0) {
			cachedOwnership = live.workspaces;
			const result = reconcileDocument({
				doc: next,
				workspaces: live.workspaces,
				sessions: live.sessions,
				fillMissing: true
			});
			if (result.changed) {
				next = result.doc;
				dirty = true;
			}
			const known = live.sessions === void 0 ? void 0 : new Set(live.sessions.keys());
			const recovered = await recoverMoveIntents(next, live.workspaces, known);
			if (recovered.changed) {
				next = recovered.doc;
				dirty = true;
			}
			consumedIntents = recovered.consumed;
		}
		if (dirty) {
			next = {
				...next,
				revision: next.revision + 1
			};
			await writeStoredDocument(dir, file, next);
		}
		cache = next;
		if (consumedIntents.length > 0) try {
			await dropMoveIntents(consumedIntents);
		} catch (error) {
			ctx.logger.warn(`dsh-workspace-manager: recovered move intents could not be cleared: ${messageOf(error)}`);
		}
		return next;
	};
	/**
	* Read one document, serializing refreshing reconciliation with every write.
	*
	* A GET reconciliation can advance the revision and rewrite the file; running
	* it alongside a POST commit would let either request overwrite the other's
	* cache and bytes. Non-refreshing cache hits stay synchronous.
	*/
	const readGroupsSnapshot = async (refresh = true) => {
		if (!refresh && cache !== void 0) return groupsSnapshot(cache, cachedOwnership);
		const run = writeTail.then(async () => {
			if (refresh && cache !== void 0 && cachedFacts !== void 0 && cachedFacts.sessionEpoch === sessionFactsEpoch && cachedFacts.ownershipEpoch === ownershipEpoch && activeMoveSessions.size === 0 && intentsCache !== void 0 && Object.keys(intentsCache).length === 0) return groupsSnapshot(cache, cachedOwnership);
			return groupsSnapshot(await readDocLocked(refresh), cachedOwnership);
		});
		writeTail = run.then(() => void 0, () => void 0);
		return run;
	};
	/**
	* Apply one mutation to the document on a single serialized chain. Every
	* accepted write bumps the revision and is committed before the promise
	* resolves; a failed write leaves the previous cached document intact.
	*/
	const commitGroupDoc = (mutate) => {
		const run = writeTail.then(async () => {
			const current = await readDocLocked();
			const next = normalizeGroupDocument(mutate(current));
			if (next === null) throw Object.assign(/* @__PURE__ */ new Error("group document rejected by validation"), { code: "bad-request" });
			next.revision = current.revision + 1;
			await writeStoredDocument(dir, file, next);
			cache = next;
			return next;
		});
		writeTail = run.then(() => void 0, () => void 0);
		return run;
	};
	/**
	* Commit one Client document against its expected revision.
	*
	* The expected revision is checked inside the serialized chain, so a write
	* based on an older snapshot is refused with the current snapshot instead of
	* overwriting another writer. The Host reconciles the accepted structure with
	* authoritative workspace ownership before persisting and returns that
	* canonical snapshot; unowned/missing sessions are filled by the Client from
	* its own session catalog on the next reconcile.
	*/
	const commitClientDocument = (expectedRevision, incoming) => {
		const run = writeTail.then(async () => {
			let current = cache ?? await readStoredDocument(file);
			const ownership = refreshOwnership();
			if (ownership !== void 0) {
				const recovered = await recoverMoveIntents(current, ownership);
				if (recovered.changed) {
					current = {
						...recovered.doc,
						revision: current.revision + 1
					};
					await writeStoredDocument(dir, file, current);
					cache = current;
				}
				if (recovered.consumed.length > 0) try {
					await dropMoveIntents(recovered.consumed);
				} catch (error) {
					ctx.logger.warn(`dsh-workspace-manager: recovered move intents could not be cleared: ${messageOf(error)}`);
				}
			}
			if (expectedRevision !== current.revision) return {
				conflict: true,
				snapshot: groupsSnapshot(current, cachedOwnership)
			};
			let next;
			if (ownership !== void 0) {
				const result = reconcileDocument({
					doc: incoming,
					workspaces: ownership,
					fillMissing: true
				});
				if (result.changed) {
					const normalized = normalizeGroupDocument({
						...result.doc,
						revision: current.revision + 1
					});
					if (normalized === null) throw Object.assign(/* @__PURE__ */ new Error("group document rejected by validation"), { code: "bad-request" });
					next = normalized;
				} else next = {
					...incoming,
					revision: current.revision + 1
				};
			} else next = {
				...incoming,
				revision: current.revision + 1
			};
			await writeStoredDocument(dir, file, next);
			cache = next;
			return {
				conflict: false,
				snapshot: groupsSnapshot(next, cachedOwnership)
			};
		});
		writeTail = run.then(() => void 0, () => void 0);
		return run;
	};
	/**
	* Commit the tree half of a session move after the official move succeeded.
	*
	* Removal of old references and insertion at the confirmed target slot share
	* one serialized document write, so no second Client POST can race with the
	* official snapshot. A target that vanished or belongs to another workspace
	* falls back to the target workspace's first slot with a warning.
	*/
	const commitMovePlacement = (sessionId, targetWorkspaceId, target) => {
		const run = writeTail.then(async () => {
			const current = cache ?? await readStoredDocument(file);
			refreshOwnership();
			let next = removeSessions(current, [sessionId]);
			let warning;
			if (target !== void 0) {
				let treeIndex = indexTree(next);
				let parent = target.parent;
				let index = target.index;
				const fallback = () => {
					parent = {
						kind: "workspace",
						id: targetWorkspaceId
					};
					index = 0;
					warning = "原定位置不可用，会话已迁移到目标工作区首位";
				};
				if (workspaceIdOfParent(treeIndex, parent) !== targetWorkspaceId) fallback();
				if (parent.kind === "workspace" && !hasParentLocation(treeIndex, parent)) {
					next = insertNode(next, {
						kind: "workspace",
						id: parent.id
					}, { kind: "root" }, 0);
					treeIndex = indexTree(next);
				}
				const placed = placeSession(next, sessionId, parent, index);
				if (placed === next) {
					fallback();
					treeIndex = indexTree(next);
					if (parent.kind === "workspace" && !hasParentLocation(treeIndex, parent)) next = insertNode(next, {
						kind: "workspace",
						id: parent.id
					}, { kind: "root" }, 0);
					const retried = placeSession(next, sessionId, parent, 0);
					if (retried !== next) next = retried;
				} else next = placed;
			}
			const normalized = normalizeGroupDocument({
				...next,
				revision: current.revision + 1
			});
			if (normalized === null) throw Object.assign(/* @__PURE__ */ new Error("group document rejected by validation"), { code: "bad-request" });
			await writeStoredDocument(dir, file, normalized);
			cache = normalized;
			return {
				doc: normalized,
				...warning === void 0 ? {} : { warning }
			};
		});
		writeTail = run.then(() => void 0, () => void 0);
		return run;
	};
	let core;
	const sessionCore = () => {
		if (core === void 0) core = createSessionCore(createSessionContext(ctx), { home });
		return core;
	};
	/** Drop group memberships for sessions that were deleted or moved away. */
	const forgetSessions = async (sessionIds) => {
		if (sessionIds.length === 0) return cache ?? await readStoredDocument(file);
		const committed = await commitGroupDoc((current) => {
			const next = removeSessions(current, sessionIds);
			return next === current ? current : next;
		});
		if (cachedFacts !== void 0) for (const sessionId of sessionIds) cachedFacts.sessions.delete(sessionId);
		refreshOwnership();
		return committed;
	};
	const enqueueExpansion = (operation) => {
		const run = expansionTail.then(operation);
		expansionTail = run.then(() => void 0, () => void 0);
		return run;
	};
	/**
	* Load the disclosure file once per Host lifetime while serialized with
	* replacements. A malformed/unreadable file rejects the operation instead of
	* being replaced by an empty map.
	*/
	const loadExpansionLocked = async () => {
		if (expansionCache === void 0) expansionCache = await readStoredExpansion(expansionFile);
		return expansionCache;
	};
	const readExpansionSnapshot = () => enqueueExpansion(async () => {
		const current = await loadExpansionLocked();
		return {
			version: current.version,
			expansion: { ...current.expansion }
		};
	});
	/**
	* Whole-map last-write-wins replacement. Requests serialize on one chain;
	* only a successful atomic write advances the version and cache.
	*/
	const replaceExpansion = (expansion) => enqueueExpansion(async () => {
		const current = await loadExpansionLocked();
		if (current.version >= Number.MAX_SAFE_INTEGER) throw new Error("expansion preference version exhausted");
		const next = {
			version: current.version + 1,
			expansion: { ...expansion }
		};
		await writeStoredExpansion(dir, expansionFile, next);
		expansionCache = next;
		return {
			version: next.version,
			expansion: { ...next.expansion }
		};
	});
	const reply = (res, code, body, head) => {
		res.statusCode = code;
		res.setHeader("content-type", "application/json; charset=utf-8");
		res.setHeader("cache-control", "no-store");
		if (head) {
			res.end();
			return;
		}
		res.end(JSON.stringify(body));
	};
	const readJsonBody = async (req) => {
		const text = await readBody(req);
		if (text.trim() === "") return {};
		try {
			return JSON.parse(text);
		} catch {
			throw Object.assign(/* @__PURE__ */ new Error("invalid json body"), { code: "bad-request" });
		}
	};
	const handleGroups = async (req, res) => {
		const method = req.method ?? "GET";
		const head = method === "HEAD";
		if (method === "GET" || head) {
			const snapshot = await readGroupsSnapshot(true);
			const etag = snapshotEtag(snapshot);
			res.setHeader("etag", etag);
			const ifNoneMatch = req.headers["if-none-match"];
			if ((typeof ifNoneMatch === "string" ? ifNoneMatch.split(",").map((tag) => tag.trim()) : []).includes(etag)) {
				res.statusCode = 304;
				res.setHeader("cache-control", "no-store");
				res.end();
				return;
			}
			reply(res, 200, snapshot, head);
			return;
		}
		if (method !== "POST") {
			reply(res, 405, { error: {
				code: "method-not-allowed",
				message: "method not allowed"
			} }, false);
			return;
		}
		if (!sameOriginWrite(req)) {
			reply(res, 403, { error: {
				code: "forbidden",
				message: "cross-origin write refused"
			} }, false);
			return;
		}
		const envelope = await readJsonBody(req);
		const expectedRevision = envelope?.expectedRevision;
		if (envelope === null || typeof envelope !== "object" || Array.isArray(envelope) || typeof expectedRevision !== "number" || !Number.isInteger(expectedRevision) || expectedRevision < 0 || envelope.doc === void 0) {
			reply(res, 400, { error: {
				code: "bad-request",
				message: "expectedRevision and doc are required"
			} }, false);
			return;
		}
		const doc = normalizeGroupDocument(envelope.doc);
		if (doc === null) {
			reply(res, 400, { error: {
				code: "bad-request",
				message: "invalid group document"
			} }, false);
			return;
		}
		const outcome = await commitClientDocument(expectedRevision, doc);
		if (outcome.conflict) {
			res.setHeader("etag", snapshotEtag(outcome.snapshot));
			reply(res, 409, {
				error: {
					code: "revision-conflict",
					message: "group document revision conflict"
				},
				snapshot: outcome.snapshot
			}, false);
			return;
		}
		res.setHeader("etag", snapshotEtag(outcome.snapshot));
		reply(res, 200, outcome.snapshot, false);
	};
	const handleExpansion = async (req, res) => {
		const method = req.method ?? "GET";
		const head = method === "HEAD";
		if (method === "GET" || head) {
			const snapshot = await readExpansionSnapshot();
			const etag = expansionEtag(snapshot);
			res.setHeader("etag", etag);
			const ifNoneMatch = req.headers["if-none-match"];
			if ((typeof ifNoneMatch === "string" ? ifNoneMatch.split(",").map((tag) => tag.trim()) : []).includes(etag)) {
				res.statusCode = 304;
				res.setHeader("cache-control", "no-store");
				res.end();
				return;
			}
			reply(res, 200, snapshot, head);
			return;
		}
		if (method !== "POST") {
			reply(res, 405, { error: {
				code: "method-not-allowed",
				message: "method not allowed"
			} }, false);
			return;
		}
		if (!sameOriginWrite(req)) {
			reply(res, 403, { error: {
				code: "forbidden",
				message: "cross-origin write refused"
			} }, false);
			return;
		}
		const envelope = await readJsonBody(req);
		if (envelope === null || typeof envelope !== "object" || Array.isArray(envelope) || envelope.expansion === void 0) {
			reply(res, 400, { error: {
				code: "bad-request",
				message: "expansion is required"
			} }, false);
			return;
		}
		const expansion = normalizeExpansionState(envelope.expansion);
		if (expansion === null) {
			reply(res, 400, { error: {
				code: "bad-request",
				message: "invalid expansion preferences"
			} }, false);
			return;
		}
		const snapshot = await replaceExpansion(expansion);
		res.setHeader("etag", expansionEtag(snapshot));
		reply(res, 200, snapshot, false);
	};
	const handleSession = async (req, res) => {
		if (req.method !== "POST") {
			reply(res, 405, { error: {
				code: "method-not-allowed",
				message: "method not allowed"
			} }, false);
			return;
		}
		if (!sameOriginWrite(req)) {
			reply(res, 403, { error: {
				code: "forbidden",
				message: "cross-origin write refused"
			} }, false);
			return;
		}
		const body = await readJsonBody(req);
		const action = typeof body.action === "string" ? body.action : "";
		const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
		if (sessionId === "") {
			reply(res, 400, { error: {
				code: "bad-request",
				message: "sessionId is required"
			} }, false);
			return;
		}
		try {
			const sessionOps = sessionCore();
			if (action === "delete-preview") {
				const preview = await sessionOps.withSessionCatalog(async () => {
					const artifact = await sessionOps.readSessionArtifact(sessionId, void 0, { headerOnly: true });
					if (artifact === void 0) throw Object.assign(/* @__PURE__ */ new Error("session not found"), { code: "session-not-found" });
					const descendants = await sessionOps.findDescendantSubagents([sessionId]);
					return {
						token: sessionOps.issueDeletePreview([sessionId], descendants),
						sessionId,
						title: artifact.meta.title ?? "",
						descendantIds: descendants.map((child) => child.id),
						descendantCount: descendants.length
					};
				});
				reply(res, 200, {
					ok: true,
					result: preview
				}, false);
				return;
			}
			if (action === "delete") {
				const token = typeof body.token === "string" ? body.token : "";
				if (token === "") throw Object.assign(/* @__PURE__ */ new Error("删除预览已失效，请重新打开确认"), { code: "delete-preview-required" });
				const allowed = sessionOps.consumeDeletePreview(token, [sessionId]);
				const result = await sessionOps.withSessionCatalog(() => sessionOps.mutate(sessionId, () => sessionOps.deleteSession(sessionId, { allowed })));
				const removedIds = [sessionId, ...Array.isArray(result.deletedSubagents) ? result.deletedSubagents : []];
				try {
					const doc = await forgetSessions(removedIds);
					reply(res, 200, {
						ok: true,
						result,
						snapshot: groupsSnapshot(doc, cachedOwnership)
					}, false);
				} catch (error) {
					result.warnings = [...Array.isArray(result.warnings) ? result.warnings : [], `会话已删除，但未能清理侧栏中的分组与排序：${messageOf(error)}`];
					reply(res, 200, {
						ok: true,
						result
					}, false);
				}
				return;
			}
			if (action === "move") {
				const targetWorkspaceId = typeof body.targetWorkspaceId === "string" ? body.targetWorkspaceId : "";
				if (targetWorkspaceId === "") throw Object.assign(/* @__PURE__ */ new Error("targetWorkspaceId is required"), { code: "bad-request" });
				let target;
				if (body.targetPlacement !== void 0) {
					target = parseMovePlacement(body.targetPlacement);
					if (target === void 0) {
						reply(res, 400, { error: {
							code: "bad-request",
							message: "invalid targetPlacement"
						} }, false);
						return;
					}
				}
				let recordedIntent = false;
				if (target !== void 0) {
					await recordMoveIntent({
						sessionId,
						targetWorkspaceId,
						placement: target,
						createdAt: Date.now()
					});
					recordedIntent = true;
					activeMoveSessions.add(sessionId);
				}
				try {
					let result;
					try {
						result = await sessionOps.mutate(sessionId, () => sessionOps.moveSession(sessionId, targetWorkspaceId));
					} catch (error) {
						if (recordedIntent) try {
							await dropMoveIntents([sessionId]);
						} catch (cleanupError) {
							ctx.logger.warn(`dsh-workspace-manager: failed move intent could not be cleared: ${messageOf(cleanupError)}`);
						}
						throw error;
					}
					try {
						const committed = await commitMovePlacement(sessionId, targetWorkspaceId, target);
						if (committed.warning !== void 0) result.warnings = [...Array.isArray(result.warnings) ? result.warnings : [], committed.warning];
						if (recordedIntent) try {
							await dropMoveIntents([sessionId]);
						} catch (cleanupError) {
							ctx.logger.warn(`dsh-workspace-manager: committed move intent could not be cleared: ${messageOf(cleanupError)}`);
						}
						reply(res, 200, {
							ok: true,
							result,
							snapshot: groupsSnapshot(committed.doc, cachedOwnership)
						}, false);
					} catch (error) {
						result.warnings = [...Array.isArray(result.warnings) ? result.warnings : [], `会话已迁移，但未能保存侧栏中的位置：${messageOf(error)}`];
						reply(res, 200, {
							ok: true,
							result
						}, false);
					}
				} finally {
					if (recordedIntent) activeMoveSessions.delete(sessionId);
				}
				return;
			}
			reply(res, 400, { error: {
				code: "bad-request",
				message: `unknown action "${action}"`
			} }, false);
		} catch (error) {
			ctx.logger.warn(`dsh-workspace-manager: session action "${action}" failed: ${messageOf(error)}`);
			const code = error?.code;
			reply(res, errorStatus(error), {
				ok: false,
				error: {
					code: typeof code === "string" ? code : "internal",
					message: messageOf(error),
					...error && typeof error === "object" && "details" in error ? { details: error.details } : {}
				}
			}, false);
		}
	};
	const makeHandler = (handler) => async (req, res) => {
		try {
			await handler(req, res);
		} catch (error) {
			if (isBodyTooLarge(error)) {
				res.setHeader("connection", "close");
				res.once("finish", () => req.destroy());
				reply(res, 413, { error: {
					code: "body-too-large",
					message: "body too large"
				} }, false);
				return;
			}
			ctx.logger.warn(`dsh-workspace-manager: ${req.method ?? "GET"} ${req.url ?? ""} failed: ${messageOf(error)}`);
			reply(res, errorStatus(error), { error: {
				code: "internal",
				message: "internal error"
			} }, false);
		}
	};
	const register = (path, handler) => webServer.register({
		kind: "exact",
		path,
		handler: makeHandler(handler),
		auth: "required"
	});
	const hostEvents = ctx;
	const subscribe = (event, listener) => {
		if (typeof hostEvents.on !== "function") return void 0;
		const dispose = hostEvents.on(event, listener, { global: true });
		return typeof dispose === "function" ? dispose : void 0;
	};
	const factsInvalidators = [
		subscribe("domain/changed", (...args) => {
			if (args[0]?.domain === "workspace") invalidateOwnership();
		}),
		subscribe("session/created", () => invalidateSessionFacts()),
		subscribe("session/disposed", () => invalidateSessionFacts()),
		subscribe("session/event", (...args) => {
			if (args[1]?.type !== "turn/start") return;
			const session = args[0];
			const id = typeof session?.id === "string" ? session.id : void 0;
			if (id !== void 0 && cachedFacts !== void 0 && cachedFacts.sessionEpoch === sessionFactsEpoch && cachedFacts.sessions.get(id)?.blank === false) return;
			invalidateSessionFacts();
		})
	].filter((dispose) => typeof dispose === "function");
	const disposers = [
		register(GROUP_ROUTE, handleGroups),
		register(EXPANSION_ROUTE, handleExpansion),
		register(SESSION_ROUTE, handleSession)
	];
	ctx.effect(() => () => {
		for (const dispose of disposers) if (typeof dispose === "function") dispose();
		for (const dispose of factsInvalidators) if (typeof dispose === "function") dispose();
	}, "dsh-workspace-manager: routes");
}
export { apply, inject };

//# sourceMappingURL=index.js.map