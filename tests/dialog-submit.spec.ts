import { describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import {
  emptyGroupDocument,
  type GroupDocument,
  type GroupsSnapshot,
} from '../src/shared/contract.ts'
import { submitBrowserDialog, type DialogSubmitDeps } from '../src/client/dialog-submit.ts'
import type { Messages } from '../src/client/i18n.ts'
import { messages as copy } from './i18n.ts'

function documentWithSessions(): GroupDocument {
  return {
    ...emptyGroupDocument(),
    orders: {
      '': [{ kind: 'workspace', id: 'w1' }, { kind: 'workspace', id: 'w2' }],
      'workspace:w1': [{ kind: 'session', id: 's1' }],
      'workspace:w2': [{ kind: 'session', id: 's2' }],
    },
  }
}

function deps(overrides: Partial<DialogSubmitDeps> = {}): DialogSubmitDeps {
  const currentDoc = documentWithSessions()
  return {
    messages: {
      moveTargetMissing: 'target missing',
      moveTreeWriteFailed: 'tree write failed',
      clauseSeparator: '; ',
      nameGroupRequired: 'group name required',
      nameWorkspaceRequired: 'workspace name required',
      nameSessionRequired: 'session name required',
    } as Messages,
    services: {
      renameWorkspace: vi.fn(async () => undefined),
      renameSession: vi.fn(async () => undefined),
      deleteWorkspace: vi.fn(async () => undefined),
      deleteSession: vi.fn(async () => ({ ok: true })),
      moveSession: vi.fn(async () => ({ result: { ok: true } })),
    },
    currentDoc,
    latestDocument: () => currentDoc,
    persist: vi.fn(async (next: GroupDocument) => ({
      ok: true as const,
      snapshot: { doc: next, ownership: [] },
    })),
    adoptHostSnapshot: vi.fn(),
    setLocalDocument: vi.fn(),
    setDialog: vi.fn(),
    setBusy: vi.fn(),
    setNotice: vi.fn(),
    addPendingDeletes: vi.fn(),
    addPendingMove: vi.fn(),
    ...overrides,
  }
}

describe('dialog submission', () => {
  it('creates a group and moves the triggering session into it', async () => {
    const options = deps()
    await submitBrowserDialog({
      kind: 'createGroup',
      parent: { kind: 'workspace', id: 'w1' },
      role: 'session',
      moveSessionId: 's1' as SessionId,
    }, 'New group', options)
    expect(options.persist).toHaveBeenCalledTimes(1)
    const next = (options.persist as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as GroupDocument
    const group = next.groups.find(candidate => candidate.name === 'New group')
    expect(group).toBeDefined()
    expect(next.orders[`group:${group!.id}`]).toEqual([{ kind: 'session', id: 's1' }])
    expect(options.setDialog).toHaveBeenCalledWith(undefined)

  })

  it('creates a child group and moves the triggering group into it', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      groups: [
        { id: 'src', name: 'Source' },
        { id: 'kid', name: 'Source child' },
        { id: 'host', name: 'Host' },
      ],
      orders: {
        '': [{ kind: 'group', id: 'src' }, { kind: 'group', id: 'host' }],
        'group:src': [{ kind: 'group', id: 'kid' }],
      },
    }
    const options = deps({ currentDoc: doc, latestDocument: () => doc })
    await submitBrowserDialog({
      kind: 'createGroup',
      parent: { kind: 'group', id: 'host' },
      role: 'workspace',
      moveGroupId: 'src',
    }, 'New child', options)
    expect(options.persist).toHaveBeenCalledTimes(1)
    const next = (options.persist as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as GroupDocument
    const child = next.groups.find(candidate => candidate.name === 'New child')
    expect(child).toBeDefined()
    expect(next.orders['group:host']).toEqual([{ kind: 'group', id: child!.id }])
    expect(next.orders[`group:${child!.id}`]).toEqual([{ kind: 'group', id: 'src' }])
    // The source group's own children key follows the group as one subtree.
    expect(next.orders['group:src']).toEqual([{ kind: 'group', id: 'kid' }])
    expect(next.orders['']).toEqual([{ kind: 'group', id: 'host' }])
    expect(options.setDialog).toHaveBeenCalledWith(undefined)
  })

  it('rejects blank names for every naming dialog without closing or writing', async () => {
    const messages = {
      moveTargetMissing: 'target missing',
      moveTreeWriteFailed: 'tree write failed',
      clauseSeparator: '; ',
      nameGroupRequired: copy.nameGroupRequired,
      nameWorkspaceRequired: copy.nameWorkspaceRequired,
      nameSessionRequired: copy.nameSessionRequired,
    }
    const create = deps({ messages })
    await expect(submitBrowserDialog({
      kind: 'createGroup',
      parent: { kind: 'root' },
      role: 'workspace',
    }, ' \t ', create)).rejects.toThrow(copy.nameGroupRequired)
    expect(create.persist).not.toHaveBeenCalled()
    expect(create.setDialog).not.toHaveBeenCalled()

    const renameGroup = deps({ messages })
    await expect(submitBrowserDialog({
      kind: 'renameGroup',
      groupId: 'g1',
      current: 'Group',
    }, '   ', renameGroup)).rejects.toThrow(copy.nameGroupRequired)
    expect(renameGroup.persist).not.toHaveBeenCalled()
    expect(renameGroup.setDialog).not.toHaveBeenCalled()

    const renameWorkspace = deps({ messages })
    await expect(submitBrowserDialog({
      kind: 'renameWorkspace',
      workspaceId: 'w1' as WorkspaceId,
      current: 'Alpha',
    }, '\n ', renameWorkspace)).rejects.toThrow(copy.nameWorkspaceRequired)
    expect(renameWorkspace.services.renameWorkspace).not.toHaveBeenCalled()
    expect(renameWorkspace.setDialog).not.toHaveBeenCalled()

    const renameSession = deps({ messages })
    await expect(submitBrowserDialog({
      kind: 'renameSession',
      sessionId: 's1' as SessionId,
      current: 'One',
    }, '  ', renameSession)).rejects.toThrow(copy.nameSessionRequired)
    expect(renameSession.services.renameSession).not.toHaveBeenCalled()
    expect(renameSession.setDialog).not.toHaveBeenCalled()
  })

  it('adopts a canonical move snapshot without a fallback tree save', async () => {
    const snapshot: GroupsSnapshot = {
      doc: { ...documentWithSessions(), revision: 4 },
      ownership: [],
    }
    const options = deps({
      services: {
        ...deps().services,
        moveSession: vi.fn(async () => ({
          result: { ok: true, warnings: ['moved warning'] },
          snapshot,
        })),
      },
    })
    await submitBrowserDialog({
      kind: 'moveSessionWorkspace',
      sessionId: 's1' as SessionId,
      title: 'Session 1',
      sourceWorkspaceTitle: 'W1',
      targetWorkspaceId: 'w2',
      targetWorkspaceTitle: 'W2',
      targetParent: { kind: 'workspace', id: 'w2' },
      targetIndex: 0,
      targetPosition: 1,
    }, '', options)
    expect(options.adoptHostSnapshot).toHaveBeenCalledWith(snapshot)
    expect(options.persist).not.toHaveBeenCalled()
    expect(options.addPendingMove).toHaveBeenCalledWith('s1', 'w2')
    expect(options.setNotice).toHaveBeenCalledWith('moved warning')
    expect(vi.mocked(options.setBusy).mock.calls).toEqual([[true], [false]])
    expect(options.setDialog).toHaveBeenCalledWith(undefined)
  })

  it('falls back to the target workspace head and preserves the local fallback when saving degrades', async () => {
    const options = deps({
      persist: vi.fn(async () => ({ ok: false as const, detail: 'save failed' })),
    })
    await submitBrowserDialog({
      kind: 'moveSessionWorkspace',
      sessionId: 's1' as SessionId,
      title: 'Session 1',
      sourceWorkspaceTitle: 'W1',
      targetWorkspaceId: 'w2',
      targetWorkspaceTitle: 'W2',
      targetParent: { kind: 'group', id: 'missing' },
      targetIndex: 5,
      targetPosition: 6,
    }, '', options)
    expect(options.services.moveSession).toHaveBeenCalledWith(
      's1',
      'w2',
      { parent: { kind: 'group', id: 'missing' }, index: 5 },
    )
    expect(options.setNotice).toHaveBeenCalledWith('tree write failed')
    expect(options.setLocalDocument).toHaveBeenCalledTimes(1)
    const fallback = (options.setLocalDocument as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as GroupDocument
    expect(fallback.orders['workspace:w2']).toEqual([
      { kind: 'session', id: 's1' },
      { kind: 'session', id: 's2' },
    ])
    expect(vi.mocked(options.setBusy).mock.calls).toEqual([[true], [false]])
    expect(options.setDialog).toHaveBeenCalledWith(undefined)
  })
})
