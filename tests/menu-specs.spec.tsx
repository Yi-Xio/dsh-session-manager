import { describe, expect, it, vi } from 'vitest'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { asWorkspaceId } from '../src/client/contract.ts'
import type { Messages } from '../src/client/i18n.ts'
import {
  buildGroupMenuSpec,
  buildViewMenuSpec,
  buildWorkspaceMenuSpec,
} from '../src/client/menu-specs.tsx'
import { emptyGroupDocument, type GroupDocument } from '../src/shared/contract.ts'
import { indexTree } from '../src/shared/ordering.ts'

const messages = {
  newChildWorkspaceGroup: 'New nested workspace group',
  newChildSessionGroup: 'New nested session group',
  newWorkspaceGroup: 'New workspace group',
  workspaceGroupRemove: 'Remove from group',
  workspaceGroupMove: 'Move to group',
  sessionGroupRemove: 'Remove from session group',
  sessionGroupMove: 'Move to session group',
  renameWorkspace: 'Rename workspace',
  newSession: 'New session',
  open: 'Open',
  deleteWorkspace: 'Delete workspace',
  addWorkspace: 'Add workspace',
  renameGroup: 'Rename group',
  deleteGroup: 'Delete group',
  expandAll: 'Expand all',
  collapseAll: 'Collapse all',
  openFailed: 'Open failed',
} as unknown as Messages

function menuIds(items: readonly unknown[]): string[] {
  return items.map((item) => {
    const entry = item as { id: string; type?: string }
    return entry.type === 'separator' ? `separator:${entry.id}` : entry.id
  })
}

function workspaceDoc(workspacePath = '/tmp/w1'): {
  doc: GroupDocument
  workspace: WorkspaceView
} {
  const doc: GroupDocument = {
    ...emptyGroupDocument(),
    groups: [
      { id: 'rootG', name: 'Root group' },
      { id: 'childG', name: 'Child group' },
    ],
    orders: {
      '': [{ kind: 'group', id: 'rootG' }],
      'group:rootG': [
        { kind: 'workspace', id: 'w1' },
        { kind: 'group', id: 'childG' },
      ],
      'group:childG': [],
      'workspace:w1': [],
    },
  }
  const workspace = {
    workspaceId: asWorkspaceId('w1'),
    path: workspacePath,
    title: 'Alpha',
  } as unknown as WorkspaceView
  return { doc, workspace }
}

describe('menu specification builders', () => {
  it('builds workspace actions with nested group moves and open-in-app fallback', async () => {
    const { doc, workspace } = workspaceDoc()
    const setDialog = vi.fn()
    const openCreateGroup = vi.fn()
    const moveWorkspaceToParent = vi.fn()
    const startSession = vi.fn()
    const setNotice = vi.fn()
    const openInApp = vi.fn(async () => false)
    const spec = buildWorkspaceMenuSpec({
      messages,
      workspace,
      label: 'Alpha',
      currentDoc: doc,
      groupById: new Map(doc.groups.map(group => [group.id, group])),
      treeIndex: indexTree(doc),
      openInApps: ['app1'],
      openInAppLabel: appId => `App ${appId}`,
      startSession,
      openInApp,
      setNotice,
      openCreateGroup,
      moveWorkspaceToParent,
      setDialog,
    })
    expect(menuIds(spec.items)).toEqual([
      'rename',
      'newSession',
      'separator:sep-open',
      'open',
      'separator:sep-group',
      'move',
      'separator:sep-delete',
      'delete',
    ])
    const move = spec.items.find(item => 'id' in item && item.id === 'move') as {
      submenu?: Array<{ id?: string; submenu?: Array<{ id?: string }> }>
    }
    expect(move.submenu?.map(item => item.id)).toEqual(['move:rootG', 'newGroup', 'remove'])
    expect(move.submenu?.[0]?.submenu?.map(item => item.id)).toEqual([
      'move:childG',
      'sep-new-child:rootG',
      'newChild:rootG',
    ])

    spec.actions.rename?.()
    expect(setDialog).toHaveBeenLastCalledWith({
      kind: 'renameWorkspace',
      workspaceId: asWorkspaceId('w1'),
      current: 'Alpha',
    })
    spec.actions.delete?.()
    expect(setDialog).toHaveBeenLastCalledWith({
      kind: 'deleteWorkspace',
      workspaceId: asWorkspaceId('w1'),
      title: 'Alpha',
      path: '/tmp/w1',
    })
    spec.actions.newSession?.()
    expect(startSession).toHaveBeenCalledWith(asWorkspaceId('w1'))
    spec.actions['move:rootG']?.()
    expect(moveWorkspaceToParent).toHaveBeenCalledWith('w1', { kind: 'group', id: 'rootG' })
    spec.actions['newChild:rootG']?.()
    expect(openCreateGroup).toHaveBeenCalledWith({
      parent: { kind: 'group', id: 'rootG' },
      role: 'workspace',
      moveWorkspaceId: 'w1',
    })
    spec.actions.newGroup?.()
    expect(openCreateGroup).toHaveBeenLastCalledWith({
      parent: { kind: 'root' },
      role: 'workspace',
      moveWorkspaceId: 'w1',
    })
    spec.actions.remove?.()
    expect(moveWorkspaceToParent).toHaveBeenLastCalledWith('w1', { kind: 'root' })
    spec.actions['openApp:app1']?.()
    await Promise.resolve()
    expect(openInApp).toHaveBeenCalledWith('app1', '/tmp/w1')
    expect(setNotice).toHaveBeenCalledWith('Open failed')
  })

  it('hides open-in-app targets for an empty workspace path and separates group roles', () => {
    const { doc, workspace } = workspaceDoc('')
    const spec = buildWorkspaceMenuSpec({
      messages,
      workspace,
      label: 'Alpha',
      currentDoc: doc,
      groupById: new Map(doc.groups.map(group => [group.id, group])),
      treeIndex: indexTree(doc),
      openInApps: ['app1'],
      openInAppLabel: appId => appId,
      startSession: vi.fn(),
      openInApp: vi.fn(async () => true),
      setNotice: vi.fn(),
      openCreateGroup: vi.fn(),
      moveWorkspaceToParent: vi.fn(),
      setDialog: vi.fn(),
    })
    expect(menuIds(spec.items)).not.toContain('open')
    expect(spec.actions['openApp:app1']).toBeUndefined()

    const setDialog = vi.fn()
    const openAddWorkspace = vi.fn()
    const openCreateGroup = vi.fn()
    const moveGroupToParent = vi.fn()
    const group = { id: 'g1', name: 'Group 1' }
    const menuDoc = emptyGroupDocument()
    const workspaceRole = buildGroupMenuSpec({
      messages,
      group,
      role: 'workspace',
      currentDoc: menuDoc,
      groupById: new Map([[group.id, group]]),
      treeIndex: indexTree(menuDoc),
      openAddWorkspace,
      openCreateGroup,
      moveGroupToParent,
      setDialog,
    })
    expect(menuIds(workspaceRole.items)).toEqual([
      'addWorkspace',
      'separator:sep-add-workspace',
      'rename',
      'newChild',
      'move',
      'delete',
    ])
    workspaceRole.actions.addWorkspace?.()
    expect(openAddWorkspace).toHaveBeenCalledWith('g1')
    workspaceRole.actions.newChild?.()
    expect(openCreateGroup).toHaveBeenCalledWith({
      parent: { kind: 'group', id: 'g1' },
      role: 'workspace',
    })
    workspaceRole.actions.rename?.()
    expect(setDialog).toHaveBeenLastCalledWith({
      kind: 'renameGroup',
      groupId: 'g1',
      current: 'Group 1',
    })
    workspaceRole.actions.delete?.()
    expect(setDialog).toHaveBeenLastCalledWith({
      kind: 'deleteGroup',
      groupId: 'g1',
      name: 'Group 1',
    })

    const sessionRole = buildGroupMenuSpec({
      messages,
      group,
      role: 'session',
      currentDoc: menuDoc,
      groupById: new Map([[group.id, group]]),
      treeIndex: indexTree(menuDoc),
      openAddWorkspace,
      openCreateGroup,
      moveGroupToParent,
      setDialog,
    })
    expect(menuIds(sessionRole.items)).toEqual(['rename', 'newChild', 'delete'])
    expect(sessionRole.actions.addWorkspace).toBeUndefined()
    sessionRole.actions.newChild?.()
    expect(openCreateGroup).toHaveBeenLastCalledWith({
      parent: { kind: 'group', id: 'g1' },
      role: 'session',
    })
  })

  it('offers only non-self workspace-level groups as move targets and lets nested groups move out', () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      groups: [
        { id: 'parent', name: 'Parent' },
        { id: 'nested', name: 'Nested' },
        { id: 'leaf', name: 'Leaf' },
        { id: 'sibling', name: 'Sibling' },
      ],
      orders: {
        '': [{ kind: 'group', id: 'parent' }, { kind: 'group', id: 'sibling' }],
        'group:parent': [{ kind: 'group', id: 'nested' }],
        'group:nested': [{ kind: 'group', id: 'leaf' }],
      },
    }
    const groupById = new Map(doc.groups.map(group => [group.id, group]))
    const treeIndex = indexTree(doc)
    const moveGroupToParent = vi.fn()
    const openCreateGroup = vi.fn()
    const build = (group: { id: string; name: string }) => buildGroupMenuSpec({
      messages,
      group,
      role: 'workspace',
      currentDoc: doc,
      groupById,
      treeIndex,
      openAddWorkspace: vi.fn(),
      openCreateGroup,
      moveGroupToParent,
      setDialog: vi.fn(),
    })

    const parent = build(groupById.get('parent')!)
    expect(menuIds(parent.items)).toEqual([
      'addWorkspace',
      'separator:sep-add-workspace',
      'rename',
      'newChild',
      'move',
      'delete',
    ])
    const parentMove = parent.items.find(item => 'id' in item && item.id === 'move') as {
      label?: string
      submenu?: Array<{ id?: string; label?: string; submenu?: Array<{ id?: string; label?: string }> }>
    }
    expect(parentMove.label).toBe(messages.workspaceGroupMove)
    expect(parentMove.submenu?.map(item => item.label)).toEqual(['Sibling', messages.newWorkspaceGroup])
    expect(parentMove.submenu?.map(item => item.id)).not.toContain('removeFromGroup')
    expect(parentMove.submenu?.[0]?.submenu?.map(item => item.id)).toEqual(['newChild:sibling'])
    expect(parentMove.submenu?.[0]?.submenu?.map(item => item.label)).toEqual([messages.newChildWorkspaceGroup])
    parent.actions['move:sibling']?.()
    expect(moveGroupToParent).toHaveBeenLastCalledWith('parent', { kind: 'group', id: 'sibling' })
    parent.actions['newChild:sibling']?.()
    expect(openCreateGroup).toHaveBeenLastCalledWith({
      parent: { kind: 'group', id: 'sibling' },
      role: 'workspace',
      moveGroupId: 'parent',
    })
    parent.actions.newGroup?.()
    expect(openCreateGroup).toHaveBeenLastCalledWith({
      parent: { kind: 'root' },
      role: 'workspace',
      moveGroupId: 'parent',
    })

    const nested = build(groupById.get('nested')!)
    const nestedMove = nested.items.find(item => 'id' in item && item.id === 'move') as {
      submenu?: Array<{ id?: string; label?: string; submenu?: Array<{ id?: string }> }>
    }
    // The source's own subtree (Leaf) is absent; its parent and the sibling are legal.
    expect(nestedMove.submenu?.map(item => item.label)).toEqual([
      'Parent',
      'Sibling',
      messages.newWorkspaceGroup,
      messages.workspaceGroupRemove,
    ])
    // Hovering a target lists its children followed by "new child group",
    // never a repeated parent name for selecting the parent itself.
    expect(nestedMove.submenu?.[0]?.submenu?.map(item => item.id)).toEqual(['newChild:parent'])
    nested.actions['move:parent']?.()
    expect(moveGroupToParent).toHaveBeenLastCalledWith('nested', { kind: 'group', id: 'parent' })
    nested.actions['newChild:parent']?.()
    expect(openCreateGroup).toHaveBeenLastCalledWith({
      parent: { kind: 'group', id: 'parent' },
      role: 'workspace',
      moveGroupId: 'nested',
    })
    nested.actions.removeFromGroup?.()
    expect(moveGroupToParent).toHaveBeenLastCalledWith('nested', { kind: 'root' })

    // Nested targets come from recursively merged action tables: both moving
    // into a deeper existing target and creating a child under it must keep
    // the original source as the moving group.
    const leaf = build(groupById.get('leaf')!)
    leaf.actions['move:nested']?.()
    expect(moveGroupToParent).toHaveBeenLastCalledWith('leaf', { kind: 'group', id: 'nested' })
    leaf.actions['newChild:nested']?.()
    expect(openCreateGroup).toHaveBeenLastCalledWith({
      parent: { kind: 'group', id: 'nested' },
      role: 'workspace',
      moveGroupId: 'leaf',
    })
  })

  it('limits session-level move targets to its own workspace and excludes its subtree', () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      groups: [
        { id: 'wgroup', name: 'Workspace group' },
        { id: 'sgA', name: 'Session A' },
        { id: 'sgChild', name: 'Session child' },
        { id: 'sgLeaf', name: 'Session leaf' },
        { id: 'sgB', name: 'Session B' },
        { id: 'otherSg', name: 'Other workspace session' },
      ],
      orders: {
        '': [{ kind: 'group', id: 'wgroup' }, { kind: 'workspace', id: 'w2' }],
        'group:wgroup': [{ kind: 'workspace', id: 'w1' }],
        'workspace:w1': [{ kind: 'group', id: 'sgA' }, { kind: 'group', id: 'sgB' }],
        'group:sgA': [{ kind: 'group', id: 'sgChild' }],
        'group:sgChild': [{ kind: 'group', id: 'sgLeaf' }],
        'workspace:w2': [{ kind: 'group', id: 'otherSg' }],
      },
    }
    const groupById = new Map(doc.groups.map(group => [group.id, group]))
    const treeIndex = indexTree(doc)
    const moveGroupToParent = vi.fn()
    const openCreateGroup = vi.fn()
    const build = (group: { id: string; name: string }) => buildGroupMenuSpec({
      messages,
      group,
      role: 'session',
      currentDoc: doc,
      groupById,
      treeIndex,
      openAddWorkspace: vi.fn(),
      openCreateGroup,
      moveGroupToParent,
      setDialog: vi.fn(),
    })

    const topLevel = build(groupById.get('sgA')!)
    expect(menuIds(topLevel.items)).toEqual(['rename', 'newChild', 'move', 'delete'])
    const topMove = topLevel.items.find(item => 'id' in item && item.id === 'move') as {
      label?: string
      submenu?: Array<{ id?: string; label?: string; submenu?: Array<{ id?: string; label?: string }> }>
    }
    expect(topMove.label).toBe(messages.sessionGroupMove)
    expect(topMove.submenu?.map(item => item.label)).toEqual(['Session B', messages.newSessionGroup])
    expect(topMove.submenu?.map(item => item.label)).not.toContain('Other workspace session')
    expect(topMove.submenu?.[0]?.submenu?.map(item => item.id)).toEqual(['newChild:sgB'])
    expect(topMove.submenu?.[0]?.submenu?.map(item => item.label)).toEqual([messages.newChildSessionGroup])
    topLevel.actions['move:sgB']?.()
    expect(moveGroupToParent).toHaveBeenLastCalledWith('sgA', { kind: 'group', id: 'sgB' })
    topLevel.actions['newChild:sgB']?.()
    expect(openCreateGroup).toHaveBeenLastCalledWith({
      parent: { kind: 'group', id: 'sgB' },
      role: 'session',
      moveGroupId: 'sgA',
    })
    topLevel.actions.newGroup?.()
    expect(openCreateGroup).toHaveBeenLastCalledWith({
      parent: { kind: 'workspace', id: 'w1' },
      role: 'session',
      moveGroupId: 'sgA',
    })

    const nested = build(groupById.get('sgChild')!)
    const nestedMove = nested.items.find(item => 'id' in item && item.id === 'move') as {
      submenu?: Array<{ id?: string; label?: string; submenu?: Array<{ id?: string }> }>
    }
    expect(nestedMove.submenu?.map(item => item.label)).toEqual([
      'Session A',
      'Session B',
      messages.newSessionGroup,
      messages.sessionGroupRemove,
    ])
    expect(nestedMove.submenu?.[0]?.submenu?.map(item => item.id)).toEqual(['newChild:sgA'])
    nested.actions['move:sgA']?.()
    expect(moveGroupToParent).toHaveBeenLastCalledWith('sgChild', { kind: 'group', id: 'sgA' })
    nested.actions['newChild:sgA']?.()
    expect(openCreateGroup).toHaveBeenLastCalledWith({
      parent: { kind: 'group', id: 'sgA' },
      role: 'session',
      moveGroupId: 'sgChild',
    })
    nested.actions.removeFromGroup?.()
    expect(moveGroupToParent).toHaveBeenLastCalledWith('sgChild', { kind: 'workspace', id: 'w1' })

    const leaf = build(groupById.get('sgLeaf')!)
    leaf.actions['move:sgChild']?.()
    expect(moveGroupToParent).toHaveBeenLastCalledWith('sgLeaf', { kind: 'group', id: 'sgChild' })
    leaf.actions['newChild:sgChild']?.()
    expect(openCreateGroup).toHaveBeenLastCalledWith({
      parent: { kind: 'group', id: 'sgChild' },
      role: 'session',
      moveGroupId: 'sgLeaf',
    })
  })

  it('gates view-menu group creation and expands or collapses the tree', () => {
    const openCreateGroup = vi.fn()
    const setAllExpanded = vi.fn()
    const disabledSpec = buildViewMenuSpec({
      messages,
      canCreateGroup: false,
      openCreateGroup,
      setAllExpanded,
    })
    expect(disabledSpec.items[0]).toMatchObject({ id: 'newGroup', disabled: true })
    disabledSpec.actions.newGroup?.()
    expect(openCreateGroup).toHaveBeenCalledWith({ parent: { kind: 'root' }, role: 'workspace' })
    disabledSpec.actions.expandAll?.()
    disabledSpec.actions.collapseAll?.()
    expect(setAllExpanded.mock.calls).toEqual([[true], [false]])

    const enabledSpec = buildViewMenuSpec({
      messages,
      canCreateGroup: true,
      openCreateGroup,
      setAllExpanded,
    })
    expect(enabledSpec.items[0]).toMatchObject({ id: 'newGroup', disabled: false })
  })
})
