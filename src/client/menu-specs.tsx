/**
 * Menu-entry builders for workspaces, groups and the toolbar view options.
 *
 * Builders receive the current tree indexes and action callbacks from Browser
 * so menu labels/icons/shape stay declarative and can be tested without
 * rendering the whole sidebar tree.
 */
import { useState } from 'react'
import {
  IconChevronsUpDownOutlineRegular,
  IconEditOutlineRegular,
  IconFolderCloseRegular,
  IconLayersOutlineRegular,
  IconNewChatOutlineRegular,
  IconProjectAddOutlineRegular,
  IconRightUpOutlineRegular,
  IconTrashOutlineRegular,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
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
import type { Dialog } from './dialogs.tsx'
import type { Messages } from './i18n.ts'
import { openInAppIconUrl } from './open-in-app.ts'

/** One opened context menu with its item list and action lookup. */
export interface MenuSpec {
  items: MenuEntry[]
  actions: Record<string, () => void>
  selectedId?: string
}

/** Application icon with the native-open glyph as its failure fallback. */
function OpenInAppIcon({ appId }: { appId: string }) {
  const [failed, setFailed] = useState(false)
  if (failed) return <IconRightUpOutlineRegular size={16} />
  return (
    <img
      src={openInAppIconUrl(appId)}
      width={16}
      height={16}
      alt=""
      draggable={false}
      onError={() => setFailed(true)}
    />
  )
}

/** Input accepted by the group-creation dialog opener. */
export interface MenuCreateGroupInput {
  parent: TreeParent
  role: 'workspace' | 'session'
  moveWorkspaceId?: string
  moveGroupId?: string
}

/** Dependencies for the workspace context menu. */
export interface WorkspaceMenuOptions {
  messages: Messages
  workspace: WorkspaceView
  label: string
  currentDoc: GroupDocument
  groupById: ReadonlyMap<string, GroupRecord>
  treeIndex: TreeIndex
  openInApps: readonly string[]
  openInAppLabel: (appId: string) => string
  startSession: (workspaceId: WorkspaceId) => unknown
  openInApp: (appId: string, path: string) => Promise<boolean>
  setNotice: (message: string) => void
  openCreateGroup: (input: MenuCreateGroupInput) => void
  moveWorkspaceToParent: (workspaceId: string, parent: TreeParent) => void
  setDialog: (dialog: Dialog) => void
}

/** Dependencies for a group context menu. */
export interface GroupMenuOptions {
  messages: Messages
  group: GroupRecord
  role: 'workspace' | 'session'
  currentDoc: GroupDocument
  groupById: ReadonlyMap<string, GroupRecord>
  treeIndex: TreeIndex
  openAddWorkspace: (groupId: string) => void
  openCreateGroup: (input: MenuCreateGroupInput) => void
  moveGroupToParent: (groupId: string, parent: TreeParent) => void
  setDialog: (dialog: Dialog) => void
}

/** Dependencies for the toolbar view-options menu. */
export interface ViewMenuOptions {
  messages: Messages
  canCreateGroup: boolean
  openCreateGroup: (input: MenuCreateGroupInput) => void
  setAllExpanded: (value: boolean) => void
}

/**
 * Build the workspace menu, including nested workspace-group movement and
 * open-in-app targets.
 * @param options - current workspace state and action callbacks.
 * @returns menu entries and action handlers.
 */
export function buildWorkspaceMenuSpec(options: WorkspaceMenuOptions): MenuSpec {
  const { messages, workspace, label, currentDoc, groupById, treeIndex } = options
  const workspaceId = String(workspace.workspaceId)
  const currentParent = treeIndex.locations.get(nodeKey({ kind: 'workspace', id: workspaceId }))?.parent
  const currentGroupId = currentParent?.kind === 'group' ? currentParent.id : undefined

  const buildWorkspaceGroups = (parent: TreeParent): { items: MenuEntry[]; actions: Record<string, () => void> } => {
    const items: MenuEntry[] = []
    const nestedActions: Record<string, () => void> = {}
    for (const ref of childrenOfParent(currentDoc, parent)) {
      if (ref.kind !== 'group') continue
      const group = groupById.get(ref.id)
      if (group === undefined) continue
      const nested = buildWorkspaceGroups({ kind: 'group', id: group.id })
      const submenu = [...nested.items]
      if (submenu.length > 0) submenu.push({ type: 'separator', id: `sep-new-child:${group.id}` })
      submenu.push({
        id: `newChild:${group.id}`,
        label: messages.newChildWorkspaceGroup,
        icon: <IconProjectAddOutlineRegular size={16} />,
      } as MenuEntry)
      items.push({
        id: `move:${group.id}`,
        label: group.name,
        icon: <IconLayersOutlineRegular size={16} />,
        submenu,
      } as MenuEntry)
      Object.assign(nestedActions, nested.actions)
      nestedActions[`move:${group.id}`] = () => {
        options.moveWorkspaceToParent(workspaceId, { kind: 'group', id: group.id })
      }
      nestedActions[`newChild:${group.id}`] = () => {
        options.openCreateGroup({
          parent: { kind: 'group', id: group.id },
          role: 'workspace',
          moveWorkspaceId: workspaceId,
        })
      }
    }
    return { items, actions: nestedActions }
  }

  const groupTree = buildWorkspaceGroups({ kind: 'root' })
  const groupSubmenuItems = [...groupTree.items]
  groupSubmenuItems.push({
    id: 'newGroup',
    label: messages.newWorkspaceGroup,
    icon: <IconProjectAddOutlineRegular size={16} />,
  } as MenuEntry)
  if (currentGroupId !== undefined) {
    groupSubmenuItems.push({
      id: 'remove',
      label: messages.workspaceGroupRemove,
      icon: <IconFolderCloseRegular size={16} />,
    } as MenuEntry)
  }

  const items: MenuEntry[] = [
    { id: 'rename', label: messages.renameWorkspace, icon: <IconEditOutlineRegular size={16} /> },
    { id: 'newSession', label: messages.newSession, icon: <IconNewChatOutlineRegular size={16} /> },
  ]
  const openApps = workspace.path === '' ? [] : options.openInApps
  if (openApps.length > 0) {
    items.push(
      { type: 'separator', id: 'sep-open' },
      {
        id: 'open',
        label: messages.open,
        icon: <IconRightUpOutlineRegular size={16} />,
        submenu: openApps.map(appId => ({
          id: `openApp:${appId}`,
          label: options.openInAppLabel(appId),
          icon: <OpenInAppIcon appId={appId} />,
        } as MenuEntry)),
      } as MenuEntry,
    )
  }
  items.push(
    { type: 'separator', id: 'sep-group' },
    {
      id: 'move',
      label: messages.workspaceGroupMove,
      icon: <IconLayersOutlineRegular size={16} />,
      submenu: groupSubmenuItems,
    },
    { type: 'separator', id: 'sep-delete' },
    {
      id: 'delete',
      label: messages.deleteWorkspace,
      icon: <IconTrashOutlineRegular size={16} />,
      danger: true,
    } as MenuEntry,
  )

  const actions: Record<string, () => void> = {
    ...groupTree.actions,
    rename: () => {
      options.setDialog({ kind: 'renameWorkspace', workspaceId: workspace.workspaceId, current: label })
    },
    newSession: () => { options.startSession(workspace.workspaceId) },
    newGroup: () => {
      options.openCreateGroup({
        parent: { kind: 'root' },
        role: 'workspace',
        moveWorkspaceId: workspaceId,
      })
    },
    remove: () => { options.moveWorkspaceToParent(workspaceId, { kind: 'root' }) },
    delete: () => options.setDialog({
      kind: 'deleteWorkspace',
      workspaceId: workspace.workspaceId,
      title: label,
      path: workspace.path,
    }),
  }
  for (const appId of openApps) {
    actions[`openApp:${appId}`] = () => {
      void options.openInApp(appId, workspace.path).then((ok) => {
        if (!ok) options.setNotice(messages.openFailed)
      })
    }
  }
  return { items, actions }
}

/**
 * Build a group menu; workspace-level groups get the add-workspace entry and
 * leading separator. Groups can move into an existing same-role group, or into
 * a newly created group/child group that adopts the source immediately.
 * @param options - group role, current tree and action callbacks.
 * @returns menu entries and action handlers.
 */
export function buildGroupMenuSpec(options: GroupMenuOptions): MenuSpec {
  const { messages, group, role, currentDoc, groupById, treeIndex } = options
  const addWorkspace = role === 'workspace'
  const newNodeLabel = role === 'workspace' ? messages.newWorkspaceGroup : messages.newSessionGroup
  const newChildLabel = role === 'workspace' ? messages.newChildWorkspaceGroup : messages.newChildSessionGroup
  const scopeRoot: TreeParent | undefined = role === 'workspace'
    ? { kind: 'root' }
    : (() => {
        const workspaceId = treeIndex.groupWorkspaces.get(group.id)
        return workspaceId === undefined ? undefined : { kind: 'workspace' as const, id: workspaceId }
      })()

  // Only same-role groups inside the same root/workspace are legal targets.
  // Skipping the source group also prunes its whole subtree so a group can
  // never be offered itself or one of its descendants as a destination.
  const buildMoveTargets = (
    parent: TreeParent,
  ): { items: MenuEntry[]; actions: Record<string, () => void> } => {
    const items: MenuEntry[] = []
    const nestedActions: Record<string, () => void> = {}
    for (const ref of childrenOfParent(currentDoc, parent)) {
      if (ref.kind !== 'group' || ref.id === group.id) continue
      if (treeIndex.groupRoles.get(ref.id) !== role) continue
      const target = groupById.get(ref.id)
      if (target === undefined) continue
      const nested = buildMoveTargets({ kind: 'group', id: target.id })
      const submenu = [...nested.items]
      if (submenu.length > 0) submenu.push({ type: 'separator', id: `sep-move-target:${target.id}` })
      submenu.push({
        id: `newChild:${target.id}`,
        label: newChildLabel,
        icon: <IconProjectAddOutlineRegular size={16} />,
      } as MenuEntry)
      items.push({
        id: `move:${target.id}`,
        label: target.name,
        icon: <IconLayersOutlineRegular size={16} />,
        submenu,
      } as MenuEntry)
      Object.assign(nestedActions, nested.actions)
      nestedActions[`move:${target.id}`] = () => {
        options.moveGroupToParent(group.id, { kind: 'group', id: target.id })
      }
      nestedActions[`newChild:${target.id}`] = () => {
        options.openCreateGroup({
          parent: { kind: 'group', id: target.id },
          role,
          moveGroupId: group.id,
        })
      }
    }
    return { items, actions: nestedActions }
  }

  const targets = scopeRoot === undefined ? { items: [], actions: {} } : buildMoveTargets(scopeRoot)
  const moveItems = [...targets.items]
  const moveActions: Record<string, () => void> = { ...targets.actions }
  if (scopeRoot !== undefined) {
    moveItems.push({
      id: 'newGroup',
      label: newNodeLabel,
      icon: <IconProjectAddOutlineRegular size={16} />,
    } as MenuEntry)
    moveActions.newGroup = () => {
      options.openCreateGroup({ parent: scopeRoot, role, moveGroupId: group.id })
    }
  }
  const currentParent = treeIndex.locations.get(nodeKey({ kind: 'group', id: group.id }))?.parent
  if (currentParent?.kind === 'group') {
    const moveOut: TreeParent | undefined = role === 'workspace'
      ? { kind: 'root' }
      : (scopeRoot?.kind === 'workspace' ? scopeRoot : undefined)
    if (moveOut !== undefined) {
      moveItems.push({
        id: 'removeFromGroup',
        label: role === 'workspace' ? messages.workspaceGroupRemove : messages.sessionGroupRemove,
        icon: <IconFolderCloseRegular size={16} />,
      } as MenuEntry)
      moveActions.removeFromGroup = () => {
        options.moveGroupToParent(group.id, moveOut)
      }
    }
  }

  const items: MenuEntry[] = [
    ...(addWorkspace
      ? [
          {
            id: 'addWorkspace',
            label: messages.addWorkspace,
            icon: <IconProjectAddOutlineRegular size={16} />,
          } as MenuEntry,
          { type: 'separator', id: 'sep-add-workspace' } as MenuEntry,
        ]
      : []),
    { id: 'rename', label: messages.renameGroup, icon: <IconEditOutlineRegular size={16} /> },
    {
      id: 'newChild',
      label: newChildLabel,
      icon: <IconProjectAddOutlineRegular size={16} />,
    },
    ...(moveItems.length > 0
      ? [{
          id: 'move',
          label: role === 'workspace' ? messages.workspaceGroupMove : messages.sessionGroupMove,
          icon: <IconLayersOutlineRegular size={16} />,
          submenu: moveItems,
        } as MenuEntry]
      : []),
    {
      id: 'delete',
      label: messages.deleteGroup,
      icon: <IconTrashOutlineRegular size={16} />,
      danger: true,
    } as MenuEntry,
  ]
  return {
    items,
    actions: {
      ...moveActions,
      ...(addWorkspace ? { addWorkspace: () => { options.openAddWorkspace(group.id) } } : {}),
      rename: () => {
        options.setDialog({ kind: 'renameGroup', groupId: group.id, current: group.name })
      },
      newChild: () => {
        options.openCreateGroup({
          parent: { kind: 'group', id: group.id },
          role,
        })
      },
      delete: () => {
        options.setDialog({ kind: 'deleteGroup', groupId: group.id, name: group.name })
      },
    },
  }
}

/**
 * Build the toolbar view-options menu.
 * @param options - creation availability and expansion callbacks.
 * @returns view menu spec.
 */
export function buildViewMenuSpec(options: ViewMenuOptions): MenuSpec {
  const { messages } = options
  const items: MenuEntry[] = [
    {
      id: 'newGroup',
      label: messages.newWorkspaceGroup,
      icon: <IconProjectAddOutlineRegular size={16} />,
      disabled: !options.canCreateGroup,
    },
    { id: 'expandAll', label: messages.expandAll, icon: <IconChevronsUpDownOutlineRegular size={16} /> },
    { id: 'collapseAll', label: messages.collapseAll, icon: <IconChevronsUpDownOutlineRegular size={16} /> },
  ]
  return {
    items,
    actions: {
      newGroup: () => options.openCreateGroup({ parent: { kind: 'root' }, role: 'workspace' }),
      expandAll: () => options.setAllExpanded(true),
      collapseAll: () => options.setAllExpanded(false),
    },
  }
}
