/**
 * Pure mutations over the unified tree document.
 *
 * These functions never touch React, the DOM, or official DSH registries. They
 * are shared by the Client tree, drag/drop resolution, reconciliation, and the
 * Host's session cleanup so every surface applies the same tree rules.
 */
import {
  MAX_GROUP_NAME_LENGTH,
  MAX_ID_LENGTH,
  ROOT_ORDER_KEY,
  groupOrderKey,
  orderKeyOfParent,
  sameNodeRef,
  workspaceOrderKey,
  type GroupDocument,
  type GroupRecord,
  type TreeNodeRef,
  type TreeParent,
} from './contract.ts'
import {
  groupRecordOf,
  indexTree,
  nodeKey,
  type TreeIndex,
} from './ordering.ts'

/** A fresh opaque generic group id. */
export function newGroupId(): string {
  const random = Math.random().toString(36).slice(2, 10)
  return `g-${random}${Date.now().toString(36)}`
}

/** Whether a group parent exists in the tree. */
function parentExists(index: TreeIndex, parent: TreeParent): boolean {
  if (parent.kind === 'root') return true
  return index.locations.has(nodeKey({ kind: parent.kind, id: parent.id }))
}

/** Whether `parent` is the source group itself or lies inside its subtree. */
function parentInsideGroup(index: TreeIndex, parent: TreeParent, groupId: string): boolean {
  let current: TreeParent = parent
  const seen = new Set<string>()
  while (current.kind !== 'root') {
    if (current.kind === 'group' && current.id === groupId) return true
    const key = `${current.kind}:${current.id}`
    if (seen.has(key)) return false
    seen.add(key)
    const location = index.locations.get(key)
    if (location === undefined) return false
    current = location.parent
  }
  return false
}

/** Whether a parent may structurally accept one session leaf. */
function parentAcceptsSession(index: TreeIndex, parent: TreeParent): boolean {
  if (parent.kind === 'root' || parent.kind === 'workspace') return true
  return parent.kind === 'group' && index.groupRoles.get(parent.id) === 'session'
}

/** Whether a parent may structurally accept one workspace node. */
function parentAcceptsWorkspace(index: TreeIndex, parent: TreeParent): boolean {
  if (parent.kind === 'root') return true
  return parent.kind === 'group' && index.groupRoles.get(parent.id) === 'workspace'
}

/**
 * Whether one existing tree node can move under `parent`.
 *
 * Group role/scope and workspace-level placement are checked here. Session
 * ownership against the official workspace registry is a live fact checked by
 * callers (drag resolution and reconciliation), because this document alone
 * does not know which official workspace owns a session.
 */
export function canMoveNode(
  doc: GroupDocument,
  source: TreeNodeRef,
  parent: TreeParent,
  index: TreeIndex = indexTree(doc),
): boolean {
  const location = index.locations.get(nodeKey(source))
  if (location === undefined) return false
  if (!parentExists(index, parent)) return false

  if (source.kind === 'workspace') {
    return parentAcceptsWorkspace(index, parent)
  }

  if (source.kind === 'group') {
    const role = index.groupRoles.get(source.id)
    if (role === undefined) return false
    if (parentInsideGroup(index, parent, source.id)) return false
    if (role === 'workspace') {
      return parent.kind === 'root'
        || (parent.kind === 'group' && index.groupRoles.get(parent.id) === 'workspace')
    }
    const workspaceId = index.groupWorkspaces.get(source.id)
    if (workspaceId === undefined) return false
    if (parent.kind === 'workspace') return parent.id === workspaceId
    return parent.kind === 'group'
      && index.groupRoles.get(parent.id) === 'session'
      && index.groupWorkspaces.get(parent.id) === workspaceId
  }

  return parentAcceptsSession(index, parent)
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
export function insertNodes(
  doc: GroupDocument,
  parent: TreeParent,
  index: number,
  refs: readonly TreeNodeRef[],
): GroupDocument {
  if (refs.length === 0) return doc
  const treeIndex = indexTree(doc)
  if (!parentExists(treeIndex, parent)) return doc
  const batchKeys = new Set<string>()
  for (const ref of refs) {
    if (ref.id.length === 0 || ref.id.length > MAX_ID_LENGTH) return doc
    const key = nodeKey(ref)
    if (treeIndex.locations.has(key) || batchKeys.has(key)) return doc
    batchKeys.add(key)
    if (ref.kind === 'group') {
      if (groupRecordOf(doc, ref.id) === undefined) return doc
    } else if (ref.kind === 'workspace') {
      if (!parentAcceptsWorkspace(treeIndex, parent)) return doc
    } else if (!parentAcceptsSession(treeIndex, parent)) {
      return doc
    }
  }

  const parentKey = orderKeyOfParent(parent)
  const current = doc.orders[parentKey] ?? []
  const insertAt = Number.isFinite(index) ? Math.min(Math.max(0, Math.floor(index)), current.length) : current.length
  const nextList = [
    ...current.slice(0, insertAt),
    ...refs.map(ref => ({ ...ref })),
    ...current.slice(insertAt),
  ]
  return {
    ...doc,
    orders: { ...doc.orders, [parentKey]: nextList },
  }
}

/** Insert one new node reference at the target parent/index. */
export function insertNode(
  doc: GroupDocument,
  ref: TreeNodeRef,
  parent: TreeParent,
  index: number,
): GroupDocument {
  return insertNodes(doc, parent, index, [ref])
}

/**
 * Create a generic group at the default position of its parent.
 *
 * Non-drag creation always inserts at the parent's first movable position
 * (index 0; a workspace's fixed blank placeholder is rendered outside the
 * persisted order). The group role follows the chosen parent automatically.
 * @param doc - tree document.
 * @param input - new group id/name and parent node.
 * @returns the new document plus the chosen/generated id.
 */
export function addGroup(
  doc: GroupDocument,
  input: { id?: string; parent: TreeParent; name: string },
): { doc: GroupDocument; id: string } {
  const id = input.id ?? newGroupId()
  if (
    id.length === 0
    || id.length > MAX_ID_LENGTH
    || groupRecordOf(doc, id) !== undefined
  ) return { doc, id }
  const name = input.name.trim()
  if (name === '' || name.length > MAX_GROUP_NAME_LENGTH) return { doc, id }
  const treeIndex = indexTree(doc)
  if (!parentExists(treeIndex, input.parent)) return { doc, id }
  const group: GroupRecord = { id, name }
  const withRecord: GroupDocument = { ...doc, groups: [...doc.groups, group] }
  const next = insertNode(withRecord, { kind: 'group', id }, input.parent, 0)
  return { doc: next, id }
}

/** Rename one group node. */
export function renameGroup(doc: GroupDocument, id: string, name: string): GroupDocument {
  const trimmed = name.trim()
  if (trimmed === '' || trimmed.length > MAX_GROUP_NAME_LENGTH) return doc
  const target = groupRecordOf(doc, id)
  if (target === undefined || target.name === trimmed) return doc
  return {
    ...doc,
    groups: doc.groups.map(group => group.id === id ? { ...group, name: trimmed } : group),
  }
}

/**
 * Delete one group, promoting its direct children into its slot in the parent.
 * The promoted nodes keep their relative order; nested subgroups keep their
 * own subtrees. Empty groups elsewhere are retained.
 */
export function deleteGroup(doc: GroupDocument, id: string): GroupDocument {
  const target = groupRecordOf(doc, id)
  if (target === undefined) return doc
  const treeIndex = indexTree(doc)
  const location = treeIndex.locations.get(nodeKey({ kind: 'group', id }))
  if (location === undefined) return doc
  const parent = location.parent
  const parentKey = orderKeyOfParent(parent)
  const parentList = doc.orders[parentKey] ?? []
  const at = parentList.findIndex(ref => ref.kind === 'group' && ref.id === id)
  if (at === -1) return doc
  const childList = doc.orders[groupOrderKey(id)] ?? []
  const nextParentList = [
    ...parentList.slice(0, at),
    ...childList.map(ref => ({ ...ref })),
    ...parentList.slice(at + 1),
  ]
  const orders: Record<string, TreeNodeRef[]> = { ...doc.orders }
  delete orders[groupOrderKey(id)]
  if (nextParentList.length > 0) orders[parentKey] = nextParentList
  else delete orders[parentKey]
  return {
    ...doc,
    groups: doc.groups.filter(group => group.id !== id),
    orders,
  }
}

/**
 * Move one existing node to a target parent and final index.
 *
 * `index` is the desired final index after the source has been removed from
 * its old list, which lets both reordering and reparenting share one rule.
 * Session ownership is not checked here; callers enforce it from live facts.
 */
export function moveNode(
  doc: GroupDocument,
  source: TreeNodeRef,
  parent: TreeParent,
  index: number,
): GroupDocument {
  const treeIndex = indexTree(doc)
  const sourceLocation = treeIndex.locations.get(nodeKey(source))
  if (sourceLocation === undefined) return doc
  if (!canMoveNode(doc, source, parent, treeIndex)) return doc
  if (source.kind === 'session') return placeSession(doc, source.id, parent, index)

  const sourceKey = orderKeyOfParent(sourceLocation.parent)
  const targetKey = orderKeyOfParent(parent)
  const safeIndex = Number.isFinite(index) ? Math.max(0, Math.floor(index)) : 0
  const orders: Record<string, TreeNodeRef[]> = { ...doc.orders }

  if (sourceKey === targetKey) {
    const current = doc.orders[targetKey] ?? []
    const from = current.findIndex(ref => sameNodeRef(ref, source))
    if (from === -1) return doc
    const without = [...current.slice(0, from), ...current.slice(from + 1)]
    const at = Math.min(safeIndex, without.length)
    if (at === from) return doc
    const moved = current[from]!
    orders[targetKey] = [
      ...without.slice(0, at),
      { ...moved },
      ...without.slice(at),
    ]
    return { ...doc, orders }
  }

  const sourceList = (doc.orders[sourceKey] ?? []).filter(ref => !sameNodeRef(ref, source))
  if (sourceList.length === 0) delete orders[sourceKey]
  else orders[sourceKey] = sourceList

  const targetList = [...(doc.orders[targetKey] ?? [])]
  const at = Math.min(safeIndex, targetList.length)
  targetList.splice(at, 0, { ...source })
  orders[targetKey] = targetList
  return { ...doc, orders }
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
export function placeSession(
  doc: GroupDocument,
  sessionId: string,
  parent: TreeParent,
  index: number,
): GroupDocument {
  if (sessionId.length === 0 || sessionId.length > MAX_ID_LENGTH) return doc
  const treeIndex = indexTree(doc)
  if (!parentExists(treeIndex, parent)) return doc
  if (!parentAcceptsSession(treeIndex, parent)) return doc

  const targetKey = orderKeyOfParent(parent)
  const orders: Record<string, TreeNodeRef[]> = { ...doc.orders }
  const ref: TreeNodeRef = { kind: 'session', id: sessionId }
  const location = treeIndex.locations.get(nodeKey(ref))

  if (location !== undefined) {
    const oldKey = orderKeyOfParent(location.parent)
    if (oldKey !== targetKey) {
      const oldList = (orders[oldKey] ?? []).filter(candidate => !sameNodeRef(candidate, ref))
      if (oldList.length === 0) delete orders[oldKey]
      else orders[oldKey] = oldList
    }
  }

  const current = orders[targetKey] ?? []
  const existingAt = current.findIndex(candidate => sameNodeRef(candidate, ref))
  const without = existingAt === -1
    ? [...current]
    : [...current.slice(0, existingAt), ...current.slice(existingAt + 1)]
  const safeIndex = Number.isFinite(index) ? Math.max(0, Math.floor(index)) : 0
  const at = Math.min(safeIndex, without.length)
  if (existingAt !== -1 && existingAt === at) return doc

  orders[targetKey] = [
    ...without.slice(0, at),
    { ...ref },
    ...without.slice(at),
  ]
  return { ...doc, orders }
}

/** Remove session references from every child list; empty groups stay. */
export function removeSessions(doc: GroupDocument, sessionIds: readonly string[]): GroupDocument {
  const dead = new Set(sessionIds)
  if (dead.size === 0) return doc
  let changed = false
  const orders: Record<string, TreeNodeRef[]> = { ...doc.orders }
  for (const [key, list] of Object.entries(doc.orders)) {
    const next = list.filter(ref => !(ref.kind === 'session' && dead.has(ref.id)))
    if (next.length === list.length) continue
    changed = true
    if (next.length === 0) delete orders[key]
    else orders[key] = next
  }
  return changed ? { ...doc, orders } : doc
}

/**
 * Remove one deleted official workspace from the tree.
 *
 * Its whole session-group subtree and child lists disappear; every session
 * that was under that workspace becomes an unowned root leaf, appended to the
 * root list in its previous depth-first display order.
 */
export function removeWorkspace(doc: GroupDocument, workspaceId: string): GroupDocument {
  const treeIndex = indexTree(doc)
  const workspaceRef: TreeNodeRef = { kind: 'workspace', id: workspaceId }
  const location = treeIndex.locations.get(nodeKey(workspaceRef))
  if (location === undefined) return doc

  const groupsToRemove = new Set<string>()
  const movedSessions: string[] = []
  const walk = (refs: readonly TreeNodeRef[] | undefined): void => {
    if (refs === undefined) return
    for (const ref of refs) {
      if (ref.kind === 'session') {
        movedSessions.push(ref.id)
      } else if (ref.kind === 'group') {
        if (groupsToRemove.has(ref.id)) continue
        groupsToRemove.add(ref.id)
        walk(doc.orders[groupOrderKey(ref.id)])
      }
    }
  }
  walk(doc.orders[workspaceOrderKey(workspaceId)])

  const orders: Record<string, TreeNodeRef[]> = { ...doc.orders }
  delete orders[workspaceOrderKey(workspaceId)]
  for (const groupId of groupsToRemove) delete orders[groupOrderKey(groupId)]

  const parentKey = orderKeyOfParent(location.parent)
  const remaining = (doc.orders[parentKey] ?? []).filter(ref => !sameNodeRef(ref, workspaceRef))
  if (remaining.length === 0) delete orders[parentKey]
  else orders[parentKey] = remaining

  if (movedSessions.length > 0) {
    const rootList = [...(orders[ROOT_ORDER_KEY] ?? [])]
    for (const sessionId of movedSessions) rootList.push({ kind: 'session', id: sessionId })
    orders[ROOT_ORDER_KEY] = rootList
  }

  return {
    ...doc,
    groups: doc.groups.filter(group => !groupsToRemove.has(group.id)),
    orders,
  }
}
