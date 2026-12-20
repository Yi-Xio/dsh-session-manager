import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { Messages } from '../src/client/i18n.ts'
import {
  placeNewWorkspaceInGroup,
  useAddWorkspace,
  type AddWorkspaceOptions,
} from '../src/client/use-add-workspace.ts'
import { asWorkspaceId } from '../src/client/contract.ts'
import {
  emptyGroupDocument,
  type GroupDocument,
} from '../src/shared/contract.ts'

const messages = {
  directoryPickerUnavailable: 'Picker unavailable',
  addWorkspaceFailed: 'Add failed',
  detailSeparator: ': ',
} as unknown as Messages

function baseDoc(withWorkspace = true): GroupDocument {
  return {
    ...emptyGroupDocument(),
    groups: [{ id: 'g1', name: 'Workspace group' }],
    orders: {
      '': [
        { kind: 'group', id: 'g1' },
        ...(withWorkspace ? [{ kind: 'workspace' as const, id: 'new-ws' }] : []),
      ],
      'group:g1': [],
    },
  }
}

function makeOptions(overrides: Partial<AddWorkspaceOptions> = {}): AddWorkspaceOptions {
  const currentDoc = baseDoc()
  return {
    messages,
    directoryFlowAvailable: vi.fn(() => true),
    createWorkspace: vi.fn(async () => ({ workspaceId: asWorkspaceId('new-ws') })),
    startSession: vi.fn(),
    currentDoc,
    latestDocument: () => currentDoc,
    persist: vi.fn(),
    setPendingWorkspaces: vi.fn(),
    setExpanded: vi.fn(),
    setNotice: vi.fn(),
    ...overrides,
  }
}

describe('add workspace flow', () => {
  it('places a new workspace at the head of a workspace-level group and opens its session', async () => {
    const options = makeOptions()
    const { result } = renderHook(() => useAddWorkspace(options))
    act(() => { result.current.openAddWorkspace('g1') })
    expect(result.current.addWorkspaceOpen).toBe(true)
    await act(async () => { result.current.adoptWorkspaceDirectory('/tmp/new') })
    await waitFor(() => expect(options.startSession).toHaveBeenCalledWith(asWorkspaceId('new-ws')))
    expect(options.createWorkspace).toHaveBeenCalledWith({ path: '/tmp/new' })
    expect(options.setPendingWorkspaces).toHaveBeenCalledTimes(1)
    const updater = (options.setPendingWorkspaces as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as
      (current: ReadonlySet<string>) => ReadonlySet<string>
    const pending = updater(new Set())
    expect(pending.has('new-ws')).toBe(true)
    expect(updater(pending)).toBe(pending)
    expect(options.setExpanded).toHaveBeenCalledWith('g:g1', true)
    const saved = (options.persist as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as GroupDocument
    expect(saved.orders['group:g1']).toEqual([{ kind: 'workspace', id: 'new-ws' }])
    expect(result.current.addWorkspaceOpen).toBe(false)
    expect(result.current.addWorkspaceBusy).toBe(false)
  })

  it('reports an unavailable picker and a creation failure while closing the flow', async () => {
    const unavailable = makeOptions({ directoryFlowAvailable: vi.fn(() => false) })
    const first = renderHook(() => useAddWorkspace(unavailable))
    act(() => { first.result.current.openAddWorkspace() })
    expect(unavailable.setNotice).toHaveBeenCalledWith('Picker unavailable')
    expect(first.result.current.addWorkspaceOpen).toBe(false)

    const failing = makeOptions({
      createWorkspace: vi.fn(async () => { throw new Error('disk full') }),
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const second = renderHook(() => useAddWorkspace(failing))
    act(() => { second.result.current.openAddWorkspace() })
    await act(async () => { second.result.current.adoptWorkspaceDirectory('/tmp/fail') })
    await waitFor(() => expect(failing.setNotice).toHaveBeenCalledWith('Add failed: disk full'))
    expect(second.result.current.addWorkspaceOpen).toBe(false)
    expect(second.result.current.addWorkspaceBusy).toBe(false)
    expect(failing.startSession).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('inserts a not-yet-indexed workspace into the group and ignores a missing group', () => {
    const missingWorkspace = baseDoc(false)
    const inserted = placeNewWorkspaceInGroup(missingWorkspace, 'new-ws', 'g1')
    expect(inserted.orders['group:g1']).toEqual([{ kind: 'workspace', id: 'new-ws' }])
    expect(inserted.orders['']).toEqual([{ kind: 'group', id: 'g1' }])
    const doc = baseDoc()
    expect(placeNewWorkspaceInGroup(doc, 'new-ws', 'missing')).toBe(doc)
  })
})
