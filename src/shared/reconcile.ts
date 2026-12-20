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
import {
  ROOT_ORDER_KEY,
  groupOrderKey,
  type GroupDocument,
  type TreeNodeRef,
  type TreeParent,
  type WorkspaceOwnership,
} from './contract.ts'
import { indexTree, nodeKey } from './ordering.ts'
import { insertNodes, removeSessions, removeWorkspace } from './operations.ts'

/** One official workspace and the sessions it accounts for. */
export type LiveWorkspace = WorkspaceOwnership

/** Official session facts relevant to the sidebar tree. */
export interface LiveSession {
  /** DSH provisional blank New Session placeholder. */
  blank: boolean
  /** Session origin; subagents are shown under their parent, never as rows. */
  origin?: string
}

/** Input of one reconciliation pass. */
export interface ReconcileInput {
  doc: GroupDocument
  workspaces: readonly LiveWorkspace[]
  /**
   * Complete set of known sessions plus their facts. Omit when the caller
   * cannot enumerate sessions (Host without persistence); existing session
   * records are then kept unless official workspace ownership contradicts them.
   */
  sessions?: ReadonlyMap<string, LiveSession>
  /** Insert missing live workspaces/sessions at default positions. */
  fillMissing?: boolean
}

/** Result of one reconciliation pass. */
export interface ReconcileResult {
  doc: GroupDocument
  changed: boolean
}

/** Whether a live session can occupy a persisted tree node. */
function sessionEligible(session: LiveSession | undefined): session is LiveSession {
  return session !== undefined && !session.blank && session.origin !== 'subagent'
}

/** Collect workspace ids in tree display order. */
function workspaceIdsInTree(doc: GroupDocument): string[] {
  const out: string[] = []
  const walk = (key: string): void => {
    const list = doc.orders[key]
    if (list === undefined) return
    for (const ref of list) {
      if (ref.kind === 'workspace') out.push(ref.id)
      else if (ref.kind === 'group') walk(groupOrderKey(ref.id))
    }
  }
  walk(ROOT_ORDER_KEY)
  return out
}

/** All session ids currently referenced anywhere in the tree. */
function placedSessionIds(doc: GroupDocument): Set<string> {
  const out = new Set<string>()
  for (const list of Object.values(doc.orders)) {
    for (const ref of list) {
      if (ref.kind === 'session') out.add(ref.id)
    }
  }
  return out
}

/**
 * Reconcile one document against the live workspaces and session facts.
 */
export function reconcileDocument(input: ReconcileInput): ReconcileResult {
  const fillMissing = input.fillMissing === true
  const { workspaces, sessions } = input
  let next = input.doc
  let changed = false
  const apply = (candidate: GroupDocument): void => {
    if (candidate !== next) {
      next = candidate
      changed = true
    }
  }

  // Official workspace ownership map. First listing wins if data is malformed.
  const ownerBySession = new Map<string, string>()
  const workspaceById = new Map<string, LiveWorkspace>()
  for (const workspace of workspaces) {
    workspaceById.set(workspace.workspaceId, workspace)
    for (const sessionId of workspace.sessionIds) {
      if (!ownerBySession.has(sessionId)) ownerBySession.set(sessionId, workspace.workspaceId)
    }
  }

  // 1. Remove vanished workspaces (and their session groups) in tree order.
  const liveWorkspaceIds = new Set(workspaceById.keys())
  for (const workspaceId of workspaceIdsInTree(next)) {
    if (!liveWorkspaceIds.has(workspaceId)) apply(removeWorkspace(next, workspaceId))
  }

  // 2. Prune session references that are no longer live eligible sessions.
  if (sessions !== undefined) {
    const dead: string[] = []
    for (const list of Object.values(next.orders)) {
      for (const ref of list) {
        if (ref.kind === 'session' && !sessionEligible(sessions.get(ref.id))) dead.push(ref.id)
      }
    }
    if (dead.length > 0) apply(removeSessions(next, dead))
  }

  // 3. Drop placements that contradict official workspace membership.
  const misplaced: string[] = []
  let treeIndex = indexTree(next)
  for (const location of treeIndex.locations.values()) {
    if (location.ref.kind !== 'session') continue
    const expectedOwner = ownerBySession.get(location.ref.id)
    if (expectedOwner === undefined) {
      if (location.workspaceId !== undefined) misplaced.push(location.ref.id)
    } else if (location.workspaceId !== expectedOwner) {
      misplaced.push(location.ref.id)
    }
  }
  if (misplaced.length > 0) apply(removeSessions(next, misplaced))

  if (!fillMissing) {
    return { doc: next, changed }
  }

  const eligibleKnownIds: string[] = []
  if (sessions !== undefined) {
    for (const [sessionId, session] of sessions) {
      if (sessionEligible(session)) eligibleKnownIds.push(sessionId)
    }
  }

  // 4. New unowned sessions and workspaces enter the root at its head. Insert
  // unowned sessions first so a fresh install displays workspaces ahead of the
  // unowned tail while preserving each batch's natural order.
  treeIndex = indexTree(next)
  const placed = placedSessionIds(next)
  if (sessions !== undefined) {
    const missingUnowned: TreeNodeRef[] = []
    for (const sessionId of eligibleKnownIds) {
      if (ownerBySession.has(sessionId) || placed.has(sessionId)) continue
      missingUnowned.push({ kind: 'session', id: sessionId })
      placed.add(sessionId)
    }
    if (missingUnowned.length > 0) {
      apply(insertNodes(next, { kind: 'root' }, 0, missingUnowned))
      treeIndex = indexTree(next)
    }
  }

  const missingWorkspaces: TreeNodeRef[] = []
  for (const workspace of workspaces) {
    if (treeIndex.locations.has(nodeKey({ kind: 'workspace', id: workspace.workspaceId }))) continue
    missingWorkspaces.push({ kind: 'workspace', id: workspace.workspaceId })
  }
  if (missingWorkspaces.length > 0) {
    apply(insertNodes(next, { kind: 'root' }, 0, missingWorkspaces))
    treeIndex = indexTree(next)
  }

  // 5. New owned sessions enter their workspace's first movable position
  // (after the fixed blank placeholder) in official workspace order.
  if (sessions !== undefined) {
    for (const workspace of workspaces) {
      const parent: TreeParent = { kind: 'workspace', id: workspace.workspaceId }
      const workspaceRef = nodeKey({ kind: 'workspace', id: workspace.workspaceId })
      if (!treeIndex.locations.has(workspaceRef)) continue
      const missingOwned: TreeNodeRef[] = []
      for (const sessionId of workspace.sessionIds) {
        if (ownerBySession.get(sessionId) !== workspace.workspaceId) continue
        const info = sessions.get(sessionId)
        if (!sessionEligible(info)) continue
        if (placed.has(sessionId)) continue
        missingOwned.push({ kind: 'session', id: sessionId })
        placed.add(sessionId)
      }
      if (missingOwned.length > 0) {
        apply(insertNodes(next, parent, 0, missingOwned))
        treeIndex = indexTree(next)
      }
    }
  }

  return { doc: next, changed }
}
