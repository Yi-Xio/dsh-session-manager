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
export const API_PREFIX = '/api/dsh-workspace-manager'

/** Group document route (GET reads, POST replaces). */
export const GROUP_ROUTE = `${API_PREFIX}/groups`

/** Session operation route (POST with `{ action }`). */
export const SESSION_ROUTE = `${API_PREFIX}/session`

/** Per-client disclosure preference route (GET reads, POST replaces). */
export const EXPANSION_ROUTE = `${API_PREFIX}/expansion`

/** File name inside `$DSH_HOME/storages/dsh-workspace-manager`. */
export const GROUP_STORAGE_FILE = 'groups.json'

/** File name for Host-persisted group/workspace disclosure preferences. */
export const EXPANSION_STORAGE_FILE = 'expansion.json'

/** Request body cap in bytes; covers every document the validator accepts. */
export const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024

/** Cap on stored group records. */
export const MAX_GROUPS = 1_000

/** Cap on group name length in characters. */
export const MAX_GROUP_NAME_LENGTH = 200

/** Cap on id length in characters. */
export const MAX_ID_LENGTH = 128

/** Cap on member/order references in the whole document. */
export const MAX_TOTAL_MEMBERS = 10_000

/** Cap on explicit disclosure keys stored for groups and workspaces. */
export const MAX_EXPANSION_ENTRIES = 10_000

/** Cap on persisted child-order references across all parents. */
export const MAX_TOTAL_ORDER_ENTRIES = MAX_TOTAL_MEMBERS * 2

/** The three node classes the unified tree can contain. */
export type TreeNodeKind = 'group' | 'workspace' | 'session'

/** A reference to one tree node; ids are opaque and only unique per kind. */
export interface TreeNodeRef {
  kind: TreeNodeKind
  id: string
}

/** A generic group node; its workspace/session role is derived from location. */
export interface GroupRecord {
  /** Stable opaque id. */
  id: string
  /** Operator-facing name. */
  name: string
}

/** The parent of a node in the unified tree. */
export type TreeParent =
  | { kind: 'root' }
  | { kind: 'group'; id: string }
  | { kind: 'workspace'; id: string }

/** Key of the root parent's child list. */
export const ROOT_ORDER_KEY = ''

/** Key of one group's child list. */
export function groupOrderKey(id: string): string {
  return `group:${id}`
}

/** Key of one workspace's child list. */
export function workspaceOrderKey(id: string): string {
  return `workspace:${id}`
}

/** The child-list key of one parent. */
export function orderKeyOfParent(parent: TreeParent): string {
  switch (parent.kind) {
    case 'root': return ROOT_ORDER_KEY
    case 'group': return groupOrderKey(parent.id)
    case 'workspace': return workspaceOrderKey(parent.id)
  }
}

/** Parse a child-list key back into its parent; `undefined` for unknown keys. */
export function parentFromOrderKey(key: string): TreeParent | undefined {
  if (key === ROOT_ORDER_KEY) return { kind: 'root' }
  if (key.startsWith('group:')) {
    const id = key.slice('group:'.length)
    return id === '' ? undefined : { kind: 'group', id }
  }
  if (key.startsWith('workspace:')) {
    const id = key.slice('workspace:'.length)
    return id === '' ? undefined : { kind: 'workspace', id }
  }
  return undefined
}

/** Whether two node references name the same node. */
export function sameNodeRef(left: TreeNodeRef, right: TreeNodeRef): boolean {
  return left.kind === right.kind && left.id === right.id
}

/** Whether two parents name the same parent. */
export function sameParent(left: TreeParent, right: TreeParent): boolean {
  if (left.kind !== right.kind) return false
  if (left.kind === 'root' && right.kind === 'root') return true
  if (left.kind === 'group' && right.kind === 'group') return left.id === right.id
  if (left.kind === 'workspace' && right.kind === 'workspace') return left.id === right.id
  return false
}

/**
 * The whole persisted document.
 *
 * `orders` stores one unified child list per parent:
 *   - `''` is the root list (workspace-level groups, workspaces, unowned
 *     sessions);
 *   - `group:<id>` is a generic group's child list;
 *   - `workspace:<id>` is a workspace node's child list.
 * Empty child lists are omitted. Every group appears exactly once in the tree;
 * workspaces and sessions are official entities whose live membership is
 * checked by reconciliation rather than duplicated through membership maps.
 */
export interface GroupDocument {
  /** Monotonic revision, bumped by Host on each accepted write. */
  revision: number
  /** Every generic group record. */
  groups: GroupRecord[]
  /** Unified child order by parent key. */
  orders: Record<string, TreeNodeRef[]>
}

/** Authoritative official workspace membership supplied by the Host. */
export interface WorkspaceOwnership {
  workspaceId: string
  sessionIds: readonly string[]
}

/**
 * One Host group-tree observation: the persisted/reconciled document plus the
 * authoritative workspace ownership facts used to reconcile it.
 */
export interface GroupsSnapshot {
  doc: GroupDocument
  ownership: WorkspaceOwnership[]
}

/** One optimistic write against the Host document revision. */
export interface GroupsWriteRequest {
  expectedRevision: number
  doc: GroupDocument
}

/** Explicit disclosure choices keyed by `g:<groupId>` or `ws:<workspaceId>`. */
export type ExpansionState = Readonly<Record<string, boolean>>

/** Whole-map last-write-wins disclosure snapshot stored on the Host. */
export interface ExpansionSnapshot {
  version: number
  expansion: ExpansionState
}

/** One unconditional replacement of the whole disclosure map. */
export interface ExpansionWriteRequest {
  expansion: ExpansionState
}

/** The document a fresh install starts from. */
export function emptyGroupDocument(): GroupDocument {
  return { revision: 0, groups: [], orders: {} }
}

/** Fresh disclosure state before any client has saved an explicit choice. */
export function emptyExpansionSnapshot(): ExpansionSnapshot {
  return { version: 0, expansion: {} }
}

/** A non-empty string no longer than `limit` characters. */
function isBoundedId(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= limit
}

/** Whether `value` is a plain object record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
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
export function normalizeGroupDocument(raw: unknown): GroupDocument | null {
  if (!isRecord(raw)) return null
  const revisionRaw = raw.revision
  const revision = typeof revisionRaw === 'number' && Number.isFinite(revisionRaw) && revisionRaw >= 0
    ? Math.floor(revisionRaw)
    : 0
  if (!Array.isArray(raw.groups) || raw.groups.length > MAX_GROUPS) return null

  const groups: GroupRecord[] = []
  const groupIds = new Set<string>()
  for (const entry of raw.groups) {
    if (!isRecord(entry)) return null
    const { id, name } = entry
    if (!isBoundedId(id, MAX_ID_LENGTH) || groupIds.has(id)) return null
    if (typeof name !== 'string') return null
    const trimmed = name.trim()
    if (trimmed === '' || trimmed.length > MAX_GROUP_NAME_LENGTH) return null
    groupIds.add(id)
    groups.push({ id, name: trimmed })
  }

  if (!isRecord(raw.orders)) return null
  const orders: Record<string, TreeNodeRef[]> = {}
  let totalEntries = 0
  for (const [key, value] of Object.entries(raw.orders)) {
    const parent = parentFromOrderKey(key)
    if (parent === undefined) return null
    if (parent.kind !== 'root' && !isBoundedId(parent.id, MAX_ID_LENGTH)) return null
    if (parent.kind === 'group' && !groupIds.has(parent.id)) return null
    if (!Array.isArray(value)) return null
    const refs: TreeNodeRef[] = []
    for (const candidate of value) {
      if (!isRecord(candidate)) return null
      const { kind, id } = candidate
      if (kind !== 'group' && kind !== 'workspace' && kind !== 'session') return null
      if (!isBoundedId(id, MAX_ID_LENGTH)) return null
      refs.push({ kind, id })
      totalEntries += 1
      if (totalEntries > MAX_TOTAL_ORDER_ENTRIES) return null
    }
    // Canonical form omits empty child lists.
    if (refs.length > 0) orders[key] = refs
  }

  // Walk the tree from the root, deriving each group's role from the nearest
  // workspace ancestor and checking the parent/child matrix as we go.
  type TraversalContext = {
    parentKind: 'root' | 'group' | 'workspace'
    groupRole?: 'workspace' | 'session'
    workspaceId?: string
  }
  const visitedRefs = new Set<string>()
  const visitedGroups = new Set<string>()
  const visitedParents = new Set<string>([ROOT_ORDER_KEY])
  const pending: Array<{ key: string; context: TraversalContext }> = [
    { key: ROOT_ORDER_KEY, context: { parentKind: 'root' } },
  ]

  while (pending.length > 0) {
    const current = pending.pop()!
    const list = orders[current.key]
    if (list === undefined) continue
    for (const ref of list) {
      const refKey = `${ref.kind}:${ref.id}`
      if (visitedRefs.has(refKey)) return null
      visitedRefs.add(refKey)

      if (ref.kind === 'group') {
        if (!groupIds.has(ref.id)) return null
        visitedGroups.add(ref.id)
        const role = current.context.workspaceId === undefined ? 'workspace' : 'session'
        const nextKey = groupOrderKey(ref.id)
        if (orders[nextKey] !== undefined) {
          if (!visitedParents.add(nextKey)) return null
          pending.push({
            key: nextKey,
            context: { parentKind: 'group', groupRole: role, workspaceId: current.context.workspaceId },
          })
        }
        continue
      }

      if (ref.kind === 'workspace') {
        // Workspaces may only sit at the root or under a workspace-level group.
        if (current.context.workspaceId !== undefined) return null
        if (current.context.parentKind === 'group' && current.context.groupRole !== 'workspace') return null
        const nextKey = workspaceOrderKey(ref.id)
        if (orders[nextKey] !== undefined) {
          if (!visitedParents.add(nextKey)) return null
          pending.push({
            key: nextKey,
            context: { parentKind: 'workspace', groupRole: 'session', workspaceId: ref.id },
          })
        }
        continue
      }

      // Sessions are leaves allowed at the root (unowned), directly under a
      // workspace, or inside a session-level group; workspace-level groups
      // never contain sessions.
      if (current.context.parentKind === 'group' && current.context.groupRole === 'workspace') return null
    }
  }

  // Every group record must be reachable exactly once from the root.
  if (visitedGroups.size !== groups.length) return null

  // Every non-root parent list must belong to a reachable parent node.
  for (const key of Object.keys(orders)) {
    if (key === ROOT_ORDER_KEY) continue
    if (!visitedParents.has(key)) return null
  }

  return { revision, groups, orders }
}

/**
 * Validate one Host group-tree observation.
 *
 * The document keeps its all-or-nothing structural validation; ownership must
 * name bounded workspace ids and may list each session under at most one
 * workspace. Any malformed snapshot is rejected as a whole.
 * @param raw - parsed JSON from the Host or a test double.
 * @returns the normalized snapshot, or `null` when malformed.
 */
export function normalizeGroupsSnapshot(raw: unknown): GroupsSnapshot | null {
  if (!isRecord(raw)) return null
  const doc = normalizeGroupDocument(raw.doc)
  if (doc === null || !Array.isArray(raw.ownership)) return null
  const ownership: WorkspaceOwnership[] = []
  const workspaces = new Set<string>()
  const sessions = new Set<string>()
  for (const entry of raw.ownership) {
    if (!isRecord(entry)) return null
    const { workspaceId, sessionIds } = entry
    if (!isBoundedId(workspaceId, MAX_ID_LENGTH) || workspaces.has(workspaceId)) return null
    if (!Array.isArray(sessionIds)) return null
    const ids: string[] = []
    for (const sessionId of sessionIds) {
      if (!isBoundedId(sessionId, MAX_ID_LENGTH) || sessions.has(sessionId)) return null
      sessions.add(sessionId)
      ids.push(sessionId)
    }
    workspaces.add(workspaceId)
    ownership.push({ workspaceId, sessionIds: ids })
  }
  return { doc, ownership }
}

/**
 * Validate one whole disclosure map. Only explicit boolean choices for group
 * and workspace keys are accepted; unknown keys or non-boolean values reject
 * the whole map instead of silently dropping user intent.
 * @param raw - parsed value from the Host, storage file or client cache.
 * @returns a canonical key-sorted map, or `null` when malformed.
 */
export function normalizeExpansionState(raw: unknown): ExpansionState | null {
  if (!isRecord(raw)) return null
  const entries = Object.entries(raw)
  if (entries.length > MAX_EXPANSION_ENTRIES) return null
  const normalized: Record<string, boolean> = {}
  for (const [key, value] of entries.sort(([left], [right]) => left.localeCompare(right))) {
    const prefix = key.startsWith('ws:') ? 'ws:' : key.startsWith('g:') ? 'g:' : ''
    if (prefix === '') return null
    if (!isBoundedId(key.slice(prefix.length), MAX_ID_LENGTH)) return null
    if (typeof value !== 'boolean') return null
    normalized[key] = value
  }
  return normalized
}

/**
 * Validate one versioned Host disclosure snapshot.
 * @param raw - parsed value from the Host or its JSON file.
 * @returns normalized snapshot, or `null` when the envelope is malformed.
 */
export function normalizeExpansionSnapshot(raw: unknown): ExpansionSnapshot | null {
  if (!isRecord(raw)) return null
  const { version } = raw
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) return null
  const expansion = normalizeExpansionState(raw.expansion)
  if (expansion === null) return null
  return { version, expansion }
}
