/**
 * Pure read-only traversal helpers for the unified tree.
 *
 * These helpers derive node depth, parent, workspace scope, and group role
 * from the persisted child lists. They never mutate the document and are
 * shared by drag resolution, reconciliation, the browser, and the Host.
 */
import {
  groupOrderKey,
  orderKeyOfParent,
  workspaceOrderKey,
  type GroupDocument,
  type TreeNodeRef,
  type TreeParent,
} from './contract.ts'

/** Role a generic group derives from its position in the tree. */
export type GroupRole = 'workspace' | 'session'

/** One node's derived position in the unified tree. */
export interface TreeLocation {
  ref: TreeNodeRef
  parent: TreeParent
  /** Indentation depth: root children are 0, nested children increment. */
  depth: number
  /** Nearest workspace ancestor for nodes inside a workspace subtree. */
  workspaceId?: string
}

/** Derived indexes over one valid document. */
export interface TreeIndex {
  locations: ReadonlyMap<string, TreeLocation>
  groupRoles: ReadonlyMap<string, GroupRole>
  /** Session-level group id -> bound workspace id. */
  groupWorkspaces: ReadonlyMap<string, string>
}

/** Stable map key for a node reference. */
export function nodeKey(ref: TreeNodeRef): string {
  return `${ref.kind}:${ref.id}`
}

/** Ordered child references of one parent. */
export function childrenOfParent(doc: GroupDocument, parent: TreeParent): readonly TreeNodeRef[] {
  return doc.orders[orderKeyOfParent(parent)] ?? []
}

/** Group record lookup by id. */
export function groupRecordOf(doc: GroupDocument, id: string) {
  return doc.groups.find(group => group.id === id)
}

/**
 * Build derived location and role maps for a valid document.
 * @param doc - tree document; assumed structurally valid.
 * @returns locations, group roles and session-group workspace bindings.
 */
export function indexTree(doc: GroupDocument): TreeIndex {
  const locations = new Map<string, TreeLocation>()
  const groupRoles = new Map<string, GroupRole>()
  const groupWorkspaces = new Map<string, string>()

  type Pending = {
    key: string
    parent: TreeParent
    depth: number
    workspaceId?: string
  }
  const pending: Pending[] = [{ key: '', parent: { kind: 'root' }, depth: 0 }]

  while (pending.length > 0) {
    const current = pending.pop()!
    const list = doc.orders[current.key]
    if (list === undefined) continue
    for (const ref of list) {
      const location: TreeLocation = {
        ref,
        parent: current.parent,
        depth: current.depth,
        ...(current.workspaceId === undefined ? {} : { workspaceId: current.workspaceId }),
      }
      locations.set(nodeKey(ref), location)

      if (ref.kind === 'group') {
        const role: GroupRole = current.workspaceId === undefined ? 'workspace' : 'session'
        groupRoles.set(ref.id, role)
        if (role === 'session' && current.workspaceId !== undefined) {
          groupWorkspaces.set(ref.id, current.workspaceId)
        }
        const groupKey = groupOrderKey(ref.id)
        if (doc.orders[groupKey] !== undefined) {
          pending.push({
            key: groupKey,
            parent: { kind: 'group', id: ref.id },
            depth: current.depth + 1,
            ...(current.workspaceId === undefined ? {} : { workspaceId: current.workspaceId }),
          })
        }
      } else if (ref.kind === 'workspace') {
        const workspaceKey = workspaceOrderKey(ref.id)
        if (doc.orders[workspaceKey] !== undefined) {
          pending.push({
            key: workspaceKey,
            parent: { kind: 'workspace', id: ref.id },
            depth: current.depth + 1,
            workspaceId: ref.id,
          })
        }
      }
    }
  }

  return { locations, groupRoles, groupWorkspaces }
}

/** Depth at which children of one parent appear. */
export function childDepth(index: TreeIndex, parent: TreeParent): number {
  if (parent.kind === 'root') return 0
  const location = index.locations.get(nodeKey({ kind: parent.kind, id: parent.id }))
  return location === undefined ? 0 : location.depth + 1
}

/** Effective official-workspace scope of one parent. */
export function workspaceIdOfParent(index: TreeIndex, parent: TreeParent): string | undefined {
  if (parent.kind === 'workspace') return parent.id
  if (parent.kind === 'group') return index.groupWorkspaces.get(parent.id)
  return undefined
}

/**
 * Display path of a group through its group ancestors.
 * @param doc - tree document.
 * @param id - group id.
 * @param index - optional prebuilt index.
 * @returns names joined by ` / `; a missing group returns `''`.
 */
export function groupPathOf(doc: GroupDocument, id: string, index: TreeIndex = indexTree(doc)): string {
  const names: string[] = []
  const seen = new Set<string>()
  let cursor: string | null = id
  while (cursor !== null && !seen.has(cursor)) {
    seen.add(cursor)
    const group = groupRecordOf(doc, cursor)
    if (group === undefined) break
    names.unshift(group.name)
    const location = index.locations.get(nodeKey({ kind: 'group', id: cursor }))
    cursor = location?.parent.kind === 'group' ? location.parent.id : null
  }
  return names.join(' / ')
}
