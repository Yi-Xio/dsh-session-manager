/**
 * Durable intent for a workspace move whose target tree placement must survive
 * a crash between the official session move and the group-document commit.
 *
 * The intent is written before the official move starts. Recovery applies it
 * only when the authoritative workspace ownership shows the session already
 * belongs to the target workspace; stale intents from failed moves are dropped.
 */
import {
  MAX_ID_LENGTH,
  type GroupDocument,
  type TreeParent,
  type WorkspaceOwnership,
} from '../shared/contract.ts'
import { indexTree, nodeKey, workspaceIdOfParent } from '../shared/ordering.ts'
import { insertNode, placeSession, removeSessions } from '../shared/operations.ts'
import { readOptionalJsonFile, writeJsonFile } from './storage.ts'

/** One pending confirmed target placement keyed by session id. */
export interface PendingMoveIntent {
  sessionId: string
  targetWorkspaceId: string
  placement: { parent: TreeParent; index: number }
  createdAt: number
}

/** Pending move intents by session id. */
export type MoveIntentMap = Record<string, PendingMoveIntent>

/** Parse one tree target placement supplied by a Client or stored in an intent. */
export function parseMovePlacement(value: unknown): { parent: TreeParent; index: number } | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const target = value as { parent?: unknown; index?: unknown }
  if (typeof target.index !== 'number' || !Number.isInteger(target.index) || target.index < 0) return undefined
  if (target.parent === null || typeof target.parent !== 'object' || Array.isArray(target.parent)) return undefined
  const parent = target.parent as { kind?: unknown; id?: unknown }
  if (parent.kind === 'root') return { parent: { kind: 'root' }, index: target.index }
  if (parent.kind !== 'group' && parent.kind !== 'workspace') return undefined
  if (typeof parent.id !== 'string' || parent.id.length === 0 || parent.id.length > MAX_ID_LENGTH) return undefined
  return { parent: { kind: parent.kind, id: parent.id }, index: target.index }
}

/** Validate one untrusted intent map read from disk. */
export function normalizeMoveIntents(raw: unknown): MoveIntentMap {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: MoveIntentMap = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
    const record = value as {
      sessionId?: unknown
      targetWorkspaceId?: unknown
      placement?: unknown
      createdAt?: unknown
    }
    if (typeof record.sessionId !== 'string' || record.sessionId.length === 0
      || record.sessionId.length > MAX_ID_LENGTH || record.sessionId !== key) continue
    if (typeof record.targetWorkspaceId !== 'string' || record.targetWorkspaceId.length === 0
      || record.targetWorkspaceId.length > MAX_ID_LENGTH) continue
    if (typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt)) continue
    const placement = parseMovePlacement(record.placement)
    if (placement === undefined) continue
    out[key] = {
      sessionId: record.sessionId,
      targetWorkspaceId: record.targetWorkspaceId,
      placement,
      createdAt: record.createdAt,
    }
  }
  return out
}

/** Read pending move intents; a missing file means none. */
export async function readMoveIntentsFile(file: string): Promise<MoveIntentMap> {
  return normalizeMoveIntents(await readOptionalJsonFile(file))
}

/** Persist pending move intents atomically. */
export async function writeMoveIntentsFile(dir: string, file: string, intents: MoveIntentMap): Promise<void> {
  await writeJsonFile(dir, file, intents)
}

/**
 * Apply recovered intents to one document using authoritative ownership.
 * @param doc - current canonical group document.
 * @param intents - pending intents read from disk.
 * @param ownership - authoritative workspace ownership.
 * @param knownSessionIds - live session ids when the caller listed sessions; omitted means do not test existence.
 * @returns updated document, whether it changed, and intent ids safe to clear.
 */
export function applyPendingMoveIntents(
  doc: GroupDocument,
  intents: MoveIntentMap,
  ownership: readonly WorkspaceOwnership[],
  knownSessionIds?: ReadonlySet<string>,
): { doc: GroupDocument; changed: boolean; consumed: string[] } {
  const list = Object.values(intents).sort((left, right) => left.createdAt - right.createdAt)
  if (list.length === 0) return { doc, changed: false, consumed: [] }
  const owners = new Map<string, string>()
  for (const workspace of ownership) {
    for (const raw of workspace.sessionIds) {
      const id = String(raw)
      if (!owners.has(id)) owners.set(id, workspace.workspaceId)
    }
  }
  let current = doc
  let changed = false
  const consumed: string[] = []
  for (const intent of list) {
    consumed.push(intent.sessionId)
    if (owners.get(intent.sessionId) !== intent.targetWorkspaceId) continue
    if (knownSessionIds !== undefined && !knownSessionIds.has(intent.sessionId)) continue
    let next = removeSessions(current, [intent.sessionId])
    let treeIndex = indexTree(next)
    let parent = intent.placement.parent
    let index = intent.placement.index
    const fallbackWorkspace: TreeParent = { kind: 'workspace', id: intent.targetWorkspaceId }
    if (workspaceIdOfParent(treeIndex, parent) !== intent.targetWorkspaceId) {
      parent = fallbackWorkspace
      index = 0
    }
    if (parent.kind === 'workspace'
      && !treeIndex.locations.has(nodeKey({ kind: 'workspace', id: parent.id }))) {
      next = insertNode(next, { kind: 'workspace', id: parent.id }, { kind: 'root' }, 0)
      treeIndex = indexTree(next)
    }
    const placed = placeSession(next, intent.sessionId, parent, index)
    if (placed !== next) {
      next = placed
    } else {
      parent = fallbackWorkspace
      index = 0
      const fallbackIndex = indexTree(next)
      if (!fallbackIndex.locations.has(nodeKey({ kind: 'workspace', id: intent.targetWorkspaceId }))) {
        next = insertNode(next, { kind: 'workspace', id: intent.targetWorkspaceId }, { kind: 'root' }, 0)
      }
      const retried = placeSession(next, intent.sessionId, parent, index)
      if (retried !== next) next = retried
    }
    if (next !== current) {
      current = next
      changed = true
    }
  }
  return { doc: current, changed, consumed }
}
