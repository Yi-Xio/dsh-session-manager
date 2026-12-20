/**
 * Plugin-contributed actions for the shared session context menu.
 *
 * Builds the group-move submenu, cross-workspace move targets and delete
 * action from current tree state; Browser only wires the callbacks.
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import {
  type GroupDocument,
  type GroupRecord,
  type TreeParent,
} from '../shared/contract.ts'
import {
  childrenOfParent,
  nodeKey,
  type TreeIndex,
} from '../shared/ordering.ts'
import type { MenuAction } from './contract.ts'
import type { Messages } from './i18n.ts'

/** Workspace fields needed in a session move target menu. */
export interface MenuWorkspace {
  readonly workspaceId: WorkspaceId
  readonly title: string
}

/** Group creation input opened from a session menu action. */
export interface SessionMenuCreateGroupInput {
  parent: TreeParent
  role: 'workspace' | 'session'
  moveWorkspaceId?: string
  moveSessionId?: SessionId
}

/** Dependencies used to build session menu extras. */
export interface SessionMenuExtrasOptions {
  messages: Messages
  currentDoc: GroupDocument
  groupById: ReadonlyMap<string, GroupRecord>
  workspaces: readonly MenuWorkspace[]
  hasWorkspace: (workspaceId: string) => boolean
  workspaceTitle: (workspace: MenuWorkspace) => string
  ownerOfSession: ReadonlyMap<string, string>
  treeIndex: TreeIndex
  openCreateGroup: (input: SessionMenuCreateGroupInput) => void
  moveSessionToGroup: (sessionId: SessionId, groupId: string) => void
  removeSessionFromGroup: (sessionId: SessionId, workspaceId: string) => void
  openMoveSessionToWorkspace: (sessionId: SessionId, target: MenuWorkspace) => void
  requestDeleteSession: (sessionId: SessionId) => void
}

/**
 * Build the shared session-menu extras function for the current browser state.
 * @param options - current tree, ownership and action callbacks.
 * @returns function mapping one session menu target to plugin actions.
 */
export function buildSessionMenuExtras(
  options: SessionMenuExtrasOptions,
): (target: { sessionId: SessionId }) => MenuAction[] {
  const { messages, currentDoc, groupById, workspaces, ownerOfSession, treeIndex } = options

  const groupSubmenu = (parent: TreeParent, sessionId: SessionId): MenuAction[] => {
    const items: MenuAction[] = []
    for (const ref of childrenOfParent(currentDoc, parent)) {
      if (ref.kind !== 'group') continue
      const group = groupById.get(ref.id)
      if (group === undefined) continue
      const nested = groupSubmenu({ kind: 'group', id: group.id }, sessionId)
      nested.push({
        id: `dsm-sg-new-child:${group.id}`,
        label: messages.newChildSessionGroup,
        icon: { key: 'session.group.new' },
        ...(nested.length > 0 ? { separatorBefore: true } : {}),
        run: () => {
          options.openCreateGroup({
            parent: { kind: 'group', id: group.id },
            role: 'session',
            moveSessionId: sessionId,
          })
        },
      })
      items.push({
        id: `dsm-sg-${group.id}`,
        label: group.name,
        icon: { key: 'session.group' },
        run: () => { options.moveSessionToGroup(sessionId, group.id) },
        children: nested,
      })
    }
    return items
  }

  return (target) => {
    const sessionId = target.sessionId
    const ownWorkspaceId = ownerOfSession.get(String(sessionId))
    const actions: MenuAction[] = []
    if (ownWorkspaceId !== undefined && options.hasWorkspace(ownWorkspaceId)) {
      const currentParent = treeIndex.locations.get(nodeKey({ kind: 'session', id: String(sessionId) }))?.parent
      const currentGroupId = currentParent?.kind === 'group' ? currentParent.id : undefined
      const children = groupSubmenu({ kind: 'workspace', id: ownWorkspaceId }, sessionId)
      children.push({
        id: 'dsm-sg-new',
        label: messages.newSessionGroup,
        icon: { key: 'session.group.new' },
        ...(children.length > 0 ? { separatorBefore: true } : {}),
        run: () => {
          options.openCreateGroup({
            parent: { kind: 'workspace', id: ownWorkspaceId },
            role: 'session',
            moveSessionId: sessionId,
          })
        },
      })
      if (currentGroupId !== undefined) {
        children.push({
          id: 'dsm-sg-out',
          label: messages.sessionGroupRemove,
          icon: { key: 'session.group.remove' },
          run: () => { options.removeSessionFromGroup(sessionId, ownWorkspaceId) },
        })
      }
      actions.push({
        id: 'dsm-move-session-group',
        label: messages.sessionGroupMove,
        icon: { key: 'session.group.move' },
        children,
      })
    }
    const targets = workspaces.filter(candidate => String(candidate.workspaceId) !== ownWorkspaceId)
    if (targets.length > 0) {
      actions.push({
        id: 'dsm-move-workspace',
        label: messages.moveSessionWorkspaceMenu,
        icon: { key: 'session.workspace.move' },
        children: targets.map(candidate => ({
          id: `dsm-mw-${String(candidate.workspaceId)}`,
          label: options.workspaceTitle(candidate),
          icon: { key: 'session.workspace.target' },
          run: () => { options.openMoveSessionToWorkspace(sessionId, candidate) },
        })),
      })
    }
    actions.push({
      id: 'dsm-delete-session',
      label: messages.deleteSessionMenu,
      icon: { key: 'session.delete' },
      run: () => { options.requestDeleteSession(sessionId) },
    })
    const first = actions[0]
    if (first !== undefined) actions[0] = { ...first, separatorBefore: true }
    return actions
  }
}
