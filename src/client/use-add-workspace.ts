/**
 * Add-workspace flow: directory picker state, workspace creation and optional
 * insertion into a workspace-level group before opening its first session.
 */
import { useState } from 'react'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import {
  type GroupDocument,
  type TreeNodeRef,
  type TreeParent,
} from '../shared/contract.ts'
import { indexTree, nodeKey } from '../shared/ordering.ts'
import { insertNode, moveNode } from '../shared/operations.ts'
import { withDetail } from './feedback.ts'
import type { Messages } from './i18n.ts'

/** Place a newly created workspace at the head of one workspace-level group. */
export function placeNewWorkspaceInGroup(
  doc: GroupDocument,
  workspaceId: string,
  groupId: string,
): GroupDocument {
  const index = indexTree(doc)
  if (index.groupRoles.get(groupId) !== 'workspace') return doc
  const ref: TreeNodeRef = { kind: 'workspace', id: workspaceId }
  const parent: TreeParent = { kind: 'group', id: groupId }
  return index.locations.has(nodeKey(ref))
    ? moveNode(doc, ref, parent, 0)
    : insertNode(doc, ref, parent, 0)
}

/** Dependencies for the add-workspace state machine. */
export interface AddWorkspaceOptions {
  messages: Pick<Messages, 'directoryPickerUnavailable' | 'addWorkspaceFailed' | 'detailSeparator'>
  directoryFlowAvailable: () => boolean
  createWorkspace: (input: { path: string }) => Promise<{ workspaceId: WorkspaceId }>
  startSession: (workspaceId: WorkspaceId) => void
  currentDoc: GroupDocument
  latestDocument: () => GroupDocument | undefined
  persist: (next: GroupDocument) => unknown
  setPendingWorkspaces: (
    updater: (current: ReadonlySet<string>) => ReadonlySet<string>,
  ) => void
  setExpanded: (key: string, value: boolean) => void
  setNotice: (message: string | undefined) => void
}

/** State and handlers for adding one workspace. */
export interface AddWorkspaceController {
  addWorkspaceOpen: boolean
  addWorkspaceBusy: boolean
  openAddWorkspace: (targetGroupId?: string) => void
  closeAddWorkspaceFlow: () => void
  adoptWorkspaceDirectory: (path: string) => void
}

/**
 * Own the directory-picker handoff for adding a workspace.
 * @param options - services, current tree accessors and UI setters.
 * @returns picker visibility/busy state and open/close/adopt handlers.
 */
export function useAddWorkspace(options: AddWorkspaceOptions): AddWorkspaceController {
  const [addWorkspaceOpen, setAddWorkspaceOpen] = useState(false)
  const [addWorkspaceBusy, setAddWorkspaceBusy] = useState(false)
  const [addWorkspaceTargetGroupId, setAddWorkspaceTargetGroupId] = useState<string | undefined>(undefined)

  const closeAddWorkspaceFlow = (): void => {
    setAddWorkspaceOpen(false)
    setAddWorkspaceTargetGroupId(undefined)
  }

  const openAddWorkspace = (targetGroupId?: string): void => {
    if (addWorkspaceOpen || addWorkspaceBusy) return
    if (!options.directoryFlowAvailable()) {
      options.setNotice(options.messages.directoryPickerUnavailable)
      return
    }
    setAddWorkspaceTargetGroupId(targetGroupId)
    setAddWorkspaceOpen(true)
  }

  const adoptWorkspaceDirectory = (path: string): void => {
    setAddWorkspaceBusy(true)
    void (async () => {
      try {
        const workspace = await options.createWorkspace({ path })
        const workspaceId = String(workspace.workspaceId)
        const targetGroupId = addWorkspaceTargetGroupId
        if (targetGroupId !== undefined) {
          options.setPendingWorkspaces((current) => {
            if (current.has(workspaceId)) return current
            const next = new Set(current)
            next.add(workspaceId)
            return next
          })
          const base = options.latestDocument() ?? options.currentDoc
          const next = placeNewWorkspaceInGroup(base, workspaceId, targetGroupId)
          if (next !== base) {
            options.setExpanded(`g:${targetGroupId}`, true)
            void options.persist(next)
          }
        }
        closeAddWorkspaceFlow()
        options.startSession(workspace.workspaceId)
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error)
        console.warn('dsh-workspace-manager: add workspace failed', error)
        closeAddWorkspaceFlow()
        options.setNotice(withDetail(options.messages.addWorkspaceFailed, detail, options.messages))
      } finally {
        setAddWorkspaceBusy(false)
      }
    })()
  }

  return {
    addWorkspaceOpen,
    addWorkspaceBusy,
    openAddWorkspace,
    closeAddWorkspaceFlow,
    adoptWorkspaceDirectory,
  }
}
