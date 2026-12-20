/**
 * Pure derivation of the ownership and session facts used by reconciliation.
 *
 * Host ownership is authoritative for sessions known when the facts were
 * fetched. A workspace snapshot ownership change observed after those facts is
 * newer official state; blank placeholders and newly appearing sessions fall
 * back to the official WorkspaceView. Optimistic move/delete/create overlays
 * are applied last.
 */
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { WorkspaceOwnership } from '../shared/contract.ts'
import type { LiveSession, LiveWorkspace } from '../shared/reconcile.ts'
import type { SessionMembershipCatalog } from './session-membership.ts'

/** Inputs for deriving effective live workspaces. */
export interface BuildLiveWorkspacesInput {
  list: SessionMembershipCatalog
  workspaces: readonly WorkspaceView[]
  hostOwnership: readonly WorkspaceOwnership[]
  factsKnownSessionIds: ReadonlySet<string>
  factsSnapshotOwners: ReadonlyMap<string, string>
  pendingMoves: ReadonlyMap<string, string>
  pendingDeletes: ReadonlySet<string>
  pendingWorkspaces: ReadonlySet<string>
}

/**
 * Derive effective workspace ownership lists for reconcile/tree visibility.
 * @param input - snapshots, Host facts and optimistic overlays.
 * @returns workspaces with effective session ids in display order.
 */
export function buildLiveWorkspaces(input: BuildLiveWorkspacesInput): LiveWorkspace[] {
  const {
    list,
    workspaces,
    hostOwnership,
    factsKnownSessionIds,
    factsSnapshotOwners,
    pendingMoves,
    pendingDeletes,
    pendingWorkspaces,
  } = input
  const hostOwner = new Map<string, string>()
  const hostSessionsByWorkspace = new Map<string, readonly string[]>()
  for (const entry of hostOwnership) {
    hostSessionsByWorkspace.set(entry.workspaceId, entry.sessionIds)
    for (const raw of entry.sessionIds) {
      const id = String(raw)
      if (!hostOwner.has(id)) hostOwner.set(id, entry.workspaceId)
    }
  }
  const snapshotOwner = new Map<string, string>()
  for (const workspace of workspaces) {
    const workspaceId = String(workspace.workspaceId)
    for (const raw of workspace.sessionIds) {
      const id = String(raw)
      if (!snapshotOwner.has(id)) snapshotOwner.set(id, workspaceId)
    }
  }
  const effectiveOwner = (id: string, blank: boolean): string | undefined => {
    // A workspace snapshot move observed after the last Host facts is newer
    // official state; an unchanged mismatch is a stale filtered WorkspaceView
    // baseline and the Host's durable ownership wins.
    if (snapshotOwner.get(id) !== factsSnapshotOwners.get(id)) {
      return snapshotOwner.get(id)
    }
    const host = hostOwner.get(id)
    if (host !== undefined) return host
    if (factsKnownSessionIds.has(id) && !blank) return undefined
    return snapshotOwner.get(id)
  }
  const result: LiveWorkspace[] = []
  const knownWorkspaces = new Set<string>()
  const addWorkspace = (workspaceId: string, snapshotIds: readonly unknown[]): void => {
    if (knownWorkspaces.has(workspaceId)) return
    knownWorkspaces.add(workspaceId)
    const sessionIds: string[] = []
    const seen = new Set<string>()
    const add = (raw: unknown): void => {
      const id = String(raw)
      if (seen.has(id) || pendingDeletes.has(id)) return
      const row = list.byId[id]
      if (row === undefined) return
      const moveTarget = pendingMoves.get(id)
      if (moveTarget !== undefined) {
        if (moveTarget !== workspaceId) return
      } else if (effectiveOwner(id, row.blank) !== workspaceId) {
        return
      }
      seen.add(id)
      sessionIds.push(id)
    }
    for (const raw of hostSessionsByWorkspace.get(workspaceId) ?? []) add(raw)
    for (const raw of snapshotIds) add(raw)
    for (const [sessionId, target] of pendingMoves) {
      if (target === workspaceId) add(sessionId)
    }
    result.push({ workspaceId, sessionIds })
  }
  for (const workspace of workspaces) {
    addWorkspace(String(workspace.workspaceId), workspace.sessionIds)
  }
  for (const entry of hostOwnership) {
    addWorkspace(entry.workspaceId, [])
  }
  for (const workspaceId of pendingWorkspaces) {
    addWorkspace(workspaceId, [])
  }
  return result
}

/**
 * Derive the eligible session facts map presented to reconciliation.
 * @param list - stable official session membership catalog.
 * @param pendingDeletes - optimistic deleted ids.
 * @returns blank/origin facts by session id.
 */
export function buildLiveSessions(
  list: SessionMembershipCatalog,
  pendingDeletes: ReadonlySet<string>,
): Map<string, LiveSession> {
  const map = new Map<string, LiveSession>()
  for (const id of list.ids) {
    if (pendingDeletes.has(String(id))) continue
    const row = list.byId[String(id)]
    map.set(String(id), {
      blank: row?.blank === true,
      ...(row?.origin === undefined ? {} : { origin: row.origin }),
    })
  }
  return map
}
