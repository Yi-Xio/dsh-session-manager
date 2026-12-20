import { describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { emptyGroupDocument, type GroupDocument } from '../src/shared/contract.ts'
import { indexTree } from '../src/shared/ordering.ts'
import { asWorkspaceId } from '../src/client/contract.ts'
import type { Messages } from '../src/client/i18n.ts'
import {
  buildSessionMenuExtras,
  type SessionMenuExtrasOptions,
} from '../src/client/session-menu-extras.ts'

const messages = {
  newChildSessionGroup: 'New nested group',
  newSessionGroup: 'New session group',
  sessionGroupRemove: 'Remove from group',
  sessionGroupMove: 'Move to group',
  moveSessionWorkspaceMenu: 'Move to workspace',
  deleteSessionMenu: 'Delete session',
} as unknown as Messages

const w1 = { workspaceId: asWorkspaceId('w1'), title: 'Alpha' }
const w2 = { workspaceId: asWorkspaceId('w2'), title: 'Beta' }

function makeOptions(
  doc: GroupDocument,
  overrides: Partial<SessionMenuExtrasOptions> = {},
): SessionMenuExtrasOptions {
  const groupById = new Map(doc.groups.map(group => [group.id, group]))
  const treeIndex = indexTree(doc)
  return {
    messages,
    currentDoc: doc,
    groupById,
    workspaces: [w1, w2],
    hasWorkspace: workspaceId => workspaceId === 'w1' || workspaceId === 'w2',
    workspaceTitle: workspace => workspace.title,
    ownerOfSession: new Map([['s1', 'w1']]),
    treeIndex,
    openCreateGroup: vi.fn(),
    moveSessionToGroup: vi.fn(),
    removeSessionFromGroup: vi.fn(),
    openMoveSessionToWorkspace: vi.fn(),
    requestDeleteSession: vi.fn(),
    ...overrides,
  }
}

function groupedDocument(): GroupDocument {
  return {
    ...emptyGroupDocument(),
    groups: [{ id: 'sg', name: 'Session group' }],
    orders: {
      '': [
        { kind: 'workspace', id: 'w1' },
        { kind: 'workspace', id: 'w2' },
      ],
      'workspace:w1': [
        { kind: 'session', id: 's1' },
        { kind: 'group', id: 'sg' },
      ],
      'group:sg': [],
    },
  }
}

describe('session menu extras', () => {
  it('builds group move, workspace move and delete actions from current ownership', () => {
    const options = makeOptions(groupedDocument())
    const actions = buildSessionMenuExtras(options)({ sessionId: 's1' as SessionId })
    expect(actions.map(action => action.id)).toEqual([
      'dsm-move-session-group',
      'dsm-move-workspace',
      'dsm-delete-session',
    ])
    expect(actions[0]?.separatorBefore).toBe(true)
    expect(actions[1]?.separatorBefore).toBeUndefined()

    const groupAction = actions[0]!
    expect(groupAction.children?.map(child => child.id)).toEqual([
      'dsm-sg-sg',
      'dsm-sg-new',
    ])
    groupAction.children?.[0]?.run?.()
    expect(options.moveSessionToGroup).toHaveBeenCalledWith('s1', 'sg')
    groupAction.children?.[0]?.children?.[0]?.run?.()
    expect(options.openCreateGroup).toHaveBeenCalledWith({
      parent: { kind: 'group', id: 'sg' },
      role: 'session',
      moveSessionId: 's1',
    })
    groupAction.children?.[1]?.run?.()
    expect(options.openCreateGroup).toHaveBeenCalledWith({
      parent: { kind: 'workspace', id: 'w1' },
      role: 'session',
      moveSessionId: 's1',
    })

    const moveTargets = actions[1]?.children ?? []
    expect(moveTargets.map(child => [child.id, child.label])).toEqual([['dsm-mw-w2', 'Beta']])
    moveTargets[0]?.run?.()
    expect(options.openMoveSessionToWorkspace).toHaveBeenCalledWith('s1', w2)

    actions[2]?.run?.()
    expect(options.requestDeleteSession).toHaveBeenCalledWith('s1')
  })

  it('adds group removal only when the session sits inside a group', () => {
    const doc = groupedDocument()
    doc.orders['group:sg'] = [{ kind: 'session', id: 's1' }]
    doc.orders['workspace:w1'] = [{ kind: 'group', id: 'sg' }]
    const options = makeOptions(doc)
    const actions = buildSessionMenuExtras(options)({ sessionId: 's1' as SessionId })
    const groupChildren = actions[0]?.children ?? []
    expect(groupChildren.map(child => child.id)).toEqual(['dsm-sg-sg', 'dsm-sg-new', 'dsm-sg-out'])
    expect(groupChildren[2]?.separatorBefore).toBeUndefined()
    groupChildren[2]?.run?.()
    expect(options.removeSessionFromGroup).toHaveBeenCalledWith('s1', 'w1')
  })

  it('omits workspace-dependent actions for an unowned session', () => {
    const doc = groupedDocument()
    const options = makeOptions(doc, { ownerOfSession: new Map() })
    const actions = buildSessionMenuExtras(options)({ sessionId: 's1' as SessionId })
    expect(actions.map(action => action.id)).toEqual(['dsm-move-workspace', 'dsm-delete-session'])
    expect(actions[0]?.separatorBefore).toBe(true)
    expect(actions[0]?.children?.map(child => child.id)).toEqual(['dsm-mw-w1', 'dsm-mw-w2'])

    const none = makeOptions(doc, { ownerOfSession: new Map(), workspaces: [] })
    const onlyDelete = buildSessionMenuExtras(none)({ sessionId: 's1' as SessionId })
    expect(onlyDelete.map(action => action.id)).toEqual(['dsm-delete-session'])
    expect(onlyDelete[0]?.separatorBefore).toBe(true)
  })
})
