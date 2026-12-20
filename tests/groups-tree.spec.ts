import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { emptyGroupDocument, GROUP_ROUTE, type GroupDocument } from '../src/shared/contract.ts'
import {
  childrenOfParent,
  groupPathOf,
  indexTree,
  nodeKey,
} from '../src/shared/ordering.ts'
import {
  loadExpansion,
  loadGroupDocument,
  pruneExpansion,
  saveExpansion,
  saveGroupDocument,
} from '../src/client/groups.ts'

function sample(): GroupDocument {
  return {
    revision: 1,
    groups: [
      { id: 'work', name: 'Work' },
      { id: 'client', name: 'Client' },
      { id: 'bugs', name: 'Bugs' },
    ],
    orders: {
      '': [
        { kind: 'group', id: 'work' },
        { kind: 'workspace', id: 'w1' },
        { kind: 'session', id: 'u1' },
      ],
      'group:work': [
        { kind: 'group', id: 'client' },
        { kind: 'workspace', id: 'w2' },
      ],
      'workspace:w1': [
        { kind: 'group', id: 'bugs' },
        { kind: 'session', id: 's1' },
      ],
      'group:bugs': [{ kind: 'session', id: 's2' }],
    },
  }
}

const stored = new Map<string, string>()
const memoryStorage = {
  get length(): number { return stored.size },
  clear: () => { stored.clear() },
  getItem: (key: string) => stored.get(key) ?? null,
  key: (index: number) => [...stored.keys()][index] ?? null,
  removeItem: (key: string) => { stored.delete(key) },
  setItem: (key: string, value: string) => { stored.set(key, String(value)) },
}

beforeEach(() => {
  stored.clear()
  vi.stubGlobal('localStorage', memoryStorage)
})

afterEach(() => {
  stored.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('unified tree query helpers', () => {
  it('derives depths, parents, scopes and both group roles from positions', () => {
    const doc = sample()
    const tree = indexTree(doc)
    const get = (kind: 'group' | 'workspace' | 'session', id: string) =>
      tree.locations.get(nodeKey({ kind, id }))!
    expect(get('group', 'work')).toMatchObject({ parent: { kind: 'root' }, depth: 0 })
    expect(get('workspace', 'w1')).toMatchObject({ parent: { kind: 'root' }, depth: 0 })
    expect(get('group', 'client')).toMatchObject({ parent: { kind: 'group', id: 'work' }, depth: 1 })
    expect(get('workspace', 'w2')).toMatchObject({ parent: { kind: 'group', id: 'work' }, depth: 1 })
    expect(get('group', 'bugs')).toMatchObject({
      parent: { kind: 'workspace', id: 'w1' },
      depth: 1,
      workspaceId: 'w1',
    })
    expect(get('session', 's2')).toMatchObject({
      parent: { kind: 'group', id: 'bugs' },
      depth: 2,
      workspaceId: 'w1',
    })
    expect(get('session', 'u1').workspaceId).toBeUndefined()
    expect(tree.groupRoles.get('work')).toBe('workspace')
    expect(tree.groupRoles.get('client')).toBe('workspace')
    expect(tree.groupRoles.get('bugs')).toBe('session')
    expect(tree.groupWorkspaces.get('bugs')).toBe('w1')
    expect(tree.groupWorkspaces.has('work')).toBe(false)
  })

  it('returns each parent child list and group display paths', () => {
    const doc = sample()
    const tree = indexTree(doc)
    expect(childrenOfParent(doc, { kind: 'root' })).toEqual([
      { kind: 'group', id: 'work' },
      { kind: 'workspace', id: 'w1' },
      { kind: 'session', id: 'u1' },
    ])
    expect(childrenOfParent(doc, { kind: 'group', id: 'bugs' })).toEqual([{ kind: 'session', id: 's2' }])
    expect(groupPathOf(doc, 'bugs', tree)).toBe('Bugs')
    expect(groupPathOf(doc, 'client', tree)).toBe('Work / Client')
    expect(groupPathOf(doc, 'missing', tree)).toBe('')
  })
})

describe('client group transport and disclosure preferences', () => {
  it('loads only from the Host route, never from a localStorage tree mirror', async () => {
    localStorage.setItem('dshWorkspaceManager.groups', JSON.stringify(sample()))
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 500,
      text: async () => 'down',
      json: async () => ({}),
    }))
    vi.stubGlobal('fetch', fetchMock)
    const outcome = await loadGroupDocument()
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.detail).toContain('HTTP 500')
    expect(fetchMock).toHaveBeenCalledWith(GROUP_ROUTE, { cache: 'no-store' })
  })

  it('normalizes a Host snapshot and reports malformed snapshots as failures', async () => {
    const doc = sample()
    const snapshot = {
      doc,
      ownership: [{ workspaceId: 'w1', sessionIds: ['s1'] }],
    }
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => '',
      json: async () => snapshot,
    })))
    const ok = await loadGroupDocument()
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.snapshot).toEqual(snapshot)

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => '',
      json: async () => ({ doc: { groups: [] }, ownership: [] }),
    })))
    expect((await loadGroupDocument()).ok).toBe(false)
  })

  it('POSTs the whole tree document and surfaces Host refusal details', async () => {
    const doc = emptyGroupDocument()
    const calls: Array<{ url: string; init?: RequestInit }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return { ok: false, status: 400, text: async () => 'invalid group document' }
    }))
    const outcome = await saveGroupDocument(doc, 7)
    expect(calls[0]?.url).toBe(GROUP_ROUTE)
    expect(calls[0]?.init?.method).toBe('POST')
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ expectedRevision: 7, doc })
    expect(outcome).toEqual({
      ok: false,
      detail: 'HTTP 400: invalid group document',
    })
  })

  it('returns the current snapshot when the Host rejects a stale revision', async () => {
    const doc = sample()
    const current = { doc: { ...doc, revision: 9 }, ownership: [] }
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 409,
      json: async () => ({
        error: { code: 'revision-conflict', message: 'group document revision conflict' },
        snapshot: current,
      }),
    })))
    const outcome = await saveGroupDocument(doc, 8)
    expect(outcome).toMatchObject({
      ok: false,
      code: 'revision-conflict',
      detail: 'group document revision conflict',
      snapshot: current,
    })
  })

  it('stores only disclosure preferences in localStorage and prunes removed nodes', () => {
    saveExpansion({ 'g:a': false, 'ws:w1': true })
    expect(loadExpansion()).toEqual({ 'g:a': false, 'ws:w1': true })
    const pruned = pruneExpansion({ 'g:a': false, 'ws:w1': true }, new Set(['g:a']))
    expect(pruned).toEqual({ 'g:a': false })
    expect(pruneExpansion(pruned, new Set(['g:a']))).toBe(pruned)
  })
})
