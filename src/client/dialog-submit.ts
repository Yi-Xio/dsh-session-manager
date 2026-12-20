/**
 * Async submission handlers for workspace/group/session dialogs.
 *
 * Mutates or persists the unified tree document and translates Host session
 * move/delete outcomes into canonical snapshots or explicit degraded recovery.
 */
import type {
  GroupDocument,
  GroupsSnapshot,
  TreeParent,
} from '../shared/contract.ts'
import { indexTree, nodeKey } from '../shared/ordering.ts'
import {
  addGroup,
  deleteGroup,
  insertNode,
  moveNode,
  placeSession,
  removeSessions,
  renameGroup,
} from '../shared/operations.ts'
import {
  asWorkspaceId,
  type Services,
} from './contract.ts'
import type { Dialog } from './dialogs.tsx'
import { joinNotices } from './feedback.ts'
import type { SaveOutcome } from './groups.ts'
import type { Messages } from './i18n.ts'

/** Dependencies required to submit one dialog. */
export interface DialogSubmitDeps {
  messages: Pick<
    Messages,
    | 'moveTargetMissing'
    | 'moveTreeWriteFailed'
    | 'clauseSeparator'
    | 'nameGroupRequired'
    | 'nameWorkspaceRequired'
    | 'nameSessionRequired'
  >
  services: Pick<
    Services,
    'renameWorkspace' | 'renameSession' | 'deleteWorkspace' | 'deleteSession' | 'moveSession'
  >
  currentDoc: GroupDocument
  latestDocument: () => GroupDocument | undefined
  persist: (next: GroupDocument) => Promise<SaveOutcome>
  adoptHostSnapshot: (snapshot: GroupsSnapshot) => void
  setLocalDocument: (next: GroupDocument) => void
  setDialog: (dialog: Dialog | undefined) => void
  setBusy: (busy: boolean) => void
  setNotice: (notice: string | undefined) => void
  addPendingDeletes: (ids: readonly string[]) => void
  addPendingMove: (sessionId: string, workspaceId: string) => void
}

function targetParentAvailable(
  parent: TreeParent,
  targetWorkspaceId: string,
  tree: ReturnType<typeof indexTree>,
): boolean {
  if (parent.kind === 'workspace') {
    return parent.id === targetWorkspaceId
      && tree.locations.has(nodeKey({ kind: 'workspace', id: parent.id }))
  }
  if (parent.kind === 'group') {
    const location = tree.locations.get(nodeKey({ kind: 'group', id: parent.id }))
    return location?.workspaceId === targetWorkspaceId
      && tree.groupRoles.get(parent.id) === 'session'
  }
  return false
}

/**
 * Execute the dialog's confirmed action.
 * @param current - dialog payload currently shown.
 * @param name - entered value for create/rename dialogs, otherwise ignored.
 * @param deps - current document accessors, services and state setters.
 */
export async function submitBrowserDialog(
  current: Dialog,
  name: string,
  deps: DialogSubmitDeps,
): Promise<void> {
  switch (current.kind) {
    case 'createGroup': {
      const trimmed = name.trim()
      if (trimmed === '') throw new Error(deps.messages.nameGroupRequired)
      const base = deps.latestDocument() ?? deps.currentDoc
      const added = addGroup(base, { parent: current.parent, name: trimmed })
      let next = added.doc
      if (next === base) {
        deps.setDialog(undefined)
        return
      }
      if (current.moveWorkspaceId !== undefined) {
        next = moveNode(
          next,
          { kind: 'workspace', id: current.moveWorkspaceId },
          { kind: 'group', id: added.id },
          0,
        )
      }
      if (current.moveSessionId !== undefined) {
        next = moveNode(
          next,
          { kind: 'session', id: String(current.moveSessionId) },
          { kind: 'group', id: added.id },
          0,
        )
      }
      if (current.moveGroupId !== undefined) {
        next = moveNode(
          next,
          { kind: 'group', id: current.moveGroupId },
          { kind: 'group', id: added.id },
          0,
        )
      }
      void deps.persist(next)
      deps.setDialog(undefined)
      return
    }
    case 'renameGroup': {
      const trimmed = name.trim()
      if (trimmed === '') throw new Error(deps.messages.nameGroupRequired)
      const base = deps.latestDocument() ?? deps.currentDoc
      const next = renameGroup(base, current.groupId, trimmed)
      if (next !== base) void deps.persist(next)
      deps.setDialog(undefined)
      return
    }
    case 'renameWorkspace': {
      const trimmed = name.trim()
      if (trimmed === '') throw new Error(deps.messages.nameWorkspaceRequired)
      await deps.services.renameWorkspace(current.workspaceId, trimmed)
      deps.setDialog(undefined)
      return
    }
    case 'renameSession': {
      const trimmed = name.trim()
      if (trimmed === '') throw new Error(deps.messages.nameSessionRequired)
      await deps.services.renameSession(current.sessionId, trimmed)
      deps.setDialog(undefined)
      return
    }
    case 'deleteWorkspace': {
      await deps.services.deleteWorkspace(current.workspaceId)
      deps.setDialog(undefined)
      return
    }
    case 'deleteGroup': {
      const base = deps.latestDocument() ?? deps.currentDoc
      const next = deleteGroup(base, current.groupId)
      if (next !== base) void deps.persist(next)
      deps.setDialog(undefined)
      return
    }
    case 'deleteSession': {
      deps.setBusy(true)
      try {
        const result = await deps.services.deleteSession(current.sessionId, current.token)
        const warnings = Array.isArray(result.warnings) ? (result.warnings as string[]) : []
        const deletedSubagents = Array.isArray(result.deletedSubagents)
          ? (result.deletedSubagents as string[])
          : []
        const removedIds = [String(current.sessionId), ...deletedSubagents.map(String)]
        deps.addPendingDeletes(removedIds)
        if (result.snapshot !== undefined) {
          deps.adoptHostSnapshot(result.snapshot)
        } else {
          const base = deps.latestDocument() ?? deps.currentDoc
          const next = removeSessions(base, removedIds)
          if (next !== base) {
            const outcome = await deps.persist(next)
            if (!outcome.ok) console.warn('dsh-workspace-manager: cleanup save after delete failed')
          }
        }
        if (warnings.length > 0) deps.setNotice(joinNotices(warnings, deps.messages))
        deps.setDialog(undefined)
      } finally {
        deps.setBusy(false)
      }
      return
    }
    case 'moveSessionWorkspace': {
      deps.setBusy(true)
      try {
        const moveOutcome = await deps.services.moveSession(
          current.sessionId,
          asWorkspaceId(current.targetWorkspaceId),
          { parent: current.targetParent, index: current.targetIndex },
        )
        const result = moveOutcome.result ?? {}
        deps.addPendingMove(String(current.sessionId), current.targetWorkspaceId)
        const warnings = Array.isArray(result.warnings) ? (result.warnings as string[]) : []
        let degradedMessage: string | undefined

        if (moveOutcome.snapshot !== undefined) {
          // Host committed the official move and the target tree placement in
          // one operation and returned the canonical snapshot.
          deps.adoptHostSnapshot(moveOutcome.snapshot)
        } else {
          // Degraded Host response: the official move succeeded, but the tree
          // placement was not committed and no canonical snapshot was returned.
          const base = deps.latestDocument() ?? deps.currentDoc
          let tree = indexTree(base)
          let parent = current.targetParent
          let index = current.targetIndex
          if (!targetParentAvailable(parent, current.targetWorkspaceId, tree)) {
            parent = { kind: 'workspace', id: current.targetWorkspaceId }
            index = 0
            degradedMessage = deps.messages.moveTargetMissing
          }
          let placementBase = base
          if (parent.kind === 'workspace'
            && !tree.locations.has(nodeKey({ kind: 'workspace', id: parent.id }))) {
            placementBase = insertNode(
              placementBase,
              { kind: 'workspace', id: parent.id },
              { kind: 'root' },
              0,
            )
            tree = indexTree(placementBase)
          }
          const next = placeSession(placementBase, String(current.sessionId), parent, index)
          // `placeSession` returns its input unchanged when the session already
          // sits at the exact target slot. Reconciling a faster official
          // snapshot can place it there while the Host move response is still
          // in flight, so an unchanged document is success, not a missing parent.
          const outcome = next === base ? { ok: true } : await deps.persist(next)
          if (!outcome.ok) {
            degradedMessage = deps.messages.moveTreeWriteFailed
            // Show the target workspace's ungrouped fallback in the local tree;
            // retry save then persists this fallback rather than the failed slot.
            let fallback = base
            if (!indexTree(fallback).locations.has(nodeKey({ kind: 'workspace', id: current.targetWorkspaceId }))) {
              fallback = insertNode(
                fallback,
                { kind: 'workspace', id: current.targetWorkspaceId },
                { kind: 'root' },
                0,
              )
            }
            fallback = placeSession(
              fallback,
              String(current.sessionId),
              { kind: 'workspace', id: current.targetWorkspaceId },
              0,
            )
            deps.setLocalDocument(fallback)
          }
        }

        const notices: string[] = []
        if (degradedMessage !== undefined) notices.push(degradedMessage)
        if (warnings.length > 0) notices.push(...warnings)
        if (notices.length > 0) deps.setNotice(joinNotices(notices, deps.messages))
        deps.setDialog(undefined)
      } finally {
        deps.setBusy(false)
      }
      return
    }
  }
}
