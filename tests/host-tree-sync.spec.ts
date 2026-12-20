import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  SYNC_INTERVAL_MS,
  useHostTree,
  type HostTreeOptions,
  type HostTreeSessionCatalog,
  type HostTreeWorkspaceSnapshot,
} from '../src/client/use-host-tree.ts'
import {
  GROUP_ROUTE,
  emptyGroupDocument,
  type GroupDocument,
  type GroupsSnapshot,
  type GroupsWriteRequest,
  type WorkspaceOwnership,
} from '../src/shared/contract.ts'

const interval = 12
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
const catalog: HostTreeSessionCatalog = { ids: ['s1'] }
const workspaces: HostTreeWorkspaceSnapshot[] = [{ workspaceId: 'w1', sessionIds: ['s1'] }]

function response(status: number, body?: unknown, etag?: string) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(etag === undefined ? {} : { etag }),
    text: async () => (body === undefined ? '' : String(body)),
    json: async () => body,
  }
}

function makeServer() {
  const state: {
    doc: GroupDocument
    ownership: WorkspaceOwnership[]
    failGet: boolean
    initialFailures: number
    holdPost: boolean
    holdPostResponse: boolean
    releasePost: (() => void) | undefined
    postResponseGates: Array<() => void>
  } = {
    doc: { ...emptyGroupDocument(), revision: 1 },
    ownership: [{ workspaceId: 'w1', sessionIds: ['s1'] }],
    failGet: false,
    initialFailures: 0,
    holdPost: false,
    holdPostResponse: false,
    releasePost: undefined,
    postResponseGates: [],
  }
  const gets: Array<{ ifNoneMatch: string | undefined; status: number }> = []
  const posts: Array<{ expectedRevision: number; doc: GroupDocument; status: number }> = []
  const snapshot = (): GroupsSnapshot => structuredClone({ doc: state.doc, ownership: state.ownership })
  const etag = (): string => {
    const value = snapshot()
    return `"dsm-test-${value.doc.revision}-${value.ownership
      .map(workspace => `${workspace.workspaceId}:${workspace.sessionIds.join('.')}`).join('|')}"`
  }
  const remote = (next: GroupDocument): void => {
    state.doc = structuredClone(next)
  }
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url !== GROUP_ROUTE) throw new Error(`unexpected URL: ${url}`)
    if ((init?.method ?? 'GET') === 'GET') {
      const headers = (init?.headers ?? {}) as Record<string, string>
      const ifNoneMatch = headers['if-none-match']
      if (state.initialFailures > 0) {
        state.initialFailures -= 1
        gets.push({ ifNoneMatch, status: 503 })
        return response(503, 'host is restarting')
      }
      if (state.failGet) {
        gets.push({ ifNoneMatch, status: 500 })
        return response(500, 'temporary failure')
      }
      if (ifNoneMatch === etag()) {
        gets.push({ ifNoneMatch, status: 304 })
        return response(304)
      }
      gets.push({ ifNoneMatch, status: 200 })
      return response(200, snapshot(), etag())
    }
    const body = JSON.parse(String(init?.body)) as GroupsWriteRequest
    if (state.holdPost) await new Promise<void>((resolve) => { state.releasePost = resolve })
    if (body.expectedRevision !== state.doc.revision) {
      posts.push({ expectedRevision: body.expectedRevision, doc: body.doc, status: 409 })
      return response(409, {
        error: { code: 'revision-conflict', message: 'revision conflict' },
        snapshot: snapshot(),
      }, etag())
    }
    state.doc = structuredClone({ ...body.doc, revision: state.doc.revision + 1 })
    posts.push({ expectedRevision: body.expectedRevision, doc: body.doc, status: 200 })
    const committed = snapshot()
    const committedEtag = etag()
    if (state.holdPostResponse) {
      await new Promise<void>((resolve) => { state.postResponseGates.push(resolve) })
    }
    return response(200, committed, committedEtag)
  })
  vi.stubGlobal('fetch', fetchMock)
  return { state, gets, posts, remote, fetchMock }
}

function hooked(overrides: Partial<HostTreeOptions> = {}) {
  const onNotice = vi.fn()
  const hook = renderHook(() => useHostTree(catalog, workspaces, {
    saveConflictMessage: 'conflict',
    onNotice,
    syncIntervalMs: interval,
    ...overrides,
  }))
  return { ...hook, onNotice }
}

function withGroup(revision: number, id: string): GroupDocument {
  return {
    ...emptyGroupDocument(),
    revision,
    groups: [{ id, name: id }],
    orders: { '': [{ kind: 'group', id }] },
  }
}

afterEach(() => {
  delete (document as unknown as { visibilityState?: DocumentVisibilityState }).visibilityState
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('automatic Host tree synchronization', () => {
  it('reuses 304 for the adopted revision and applies a newer remote snapshot once', async () => {
    const server = makeServer()
    const { result, unmount } = hooked()
    await waitFor(() => expect(result.current.doc?.revision).toBe(1))
    const firstEtag = await waitFor(() => {
      const call = server.gets.find(entry => entry.ifNoneMatch !== undefined && entry.status === 304)
      expect(call).toBeDefined()
      return call?.ifNoneMatch
    })
    expect(result.current.doc?.groups).toEqual([])

    server.remote(withGroup(2, 'from-phone'))
    await waitFor(() => expect(result.current.doc?.revision).toBe(2))
    expect(result.current.doc?.groups).toEqual([{ id: 'from-phone', name: 'from-phone' }])
    await waitFor(() => expect(server.gets.some(call =>
      call.ifNoneMatch !== undefined && call.ifNoneMatch !== firstEtag && call.status === 304)).toBe(true))
    expect(server.gets.filter(call => call.status === 200)).toHaveLength(2)
    expect(server.posts).toEqual([])
    expect(result.current.loadError).toBeUndefined()
    expect(result.current.hostSaved).toBe(true)
    unmount()
  })

  it('adopts an ownership-only change with the same document revision when its ETag changes', async () => {
    const server = makeServer()
    const { result, unmount } = hooked()
    await waitFor(() => expect(result.current.doc?.revision).toBe(1))
    expect(result.current.hostOwnership).toEqual([{ workspaceId: 'w1', sessionIds: ['s1'] }])
    await waitFor(() => expect(server.gets.some(call => call.status === 304)).toBe(true))

    server.state.ownership = [{ workspaceId: 'w1', sessionIds: ['s1', 's2'] }]
    await waitFor(() => expect(result.current.hostOwnership).toEqual([
      { workspaceId: 'w1', sessionIds: ['s1', 's2'] },
    ]))
    expect(result.current.doc?.revision).toBe(1)
    expect(server.gets.filter(call => call.status === 200)).toHaveLength(2)
    expect(result.current.saveFailed).toBe(false)
    unmount()
  })

  it('waits while the interaction gate is closed and resumes when it opens', async () => {
    const server = makeServer()
    let allowed = false
    const { result, unmount } = hooked({ canAcceptRemote: () => allowed })
    await waitFor(() => expect(result.current.doc?.revision).toBe(1))
    const initialGets = server.gets.length
    server.remote(withGroup(2, 'deferred'))
    await sleep(interval * 4)
    expect(result.current.doc?.revision).toBe(1)
    expect(server.gets).toHaveLength(initialGets)

    allowed = true
    await waitFor(() => expect(result.current.doc?.revision).toBe(2))
    allowed = false
    server.remote(withGroup(3, 'deferred-again'))
    await sleep(interval * 4)
    expect(result.current.doc?.revision).toBe(2)
    allowed = true
    await waitFor(() => expect(result.current.doc?.revision).toBe(3))
    expect(result.current.doc?.groups?.[0]?.id).toBe('deferred-again')
    unmount()
  })

  it('pauses hidden pages and probes immediately when visible again', async () => {
    let visibility: DocumentVisibilityState = 'visible'
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    })
    const server = makeServer()
    const { result, unmount } = hooked({ syncIntervalMs: 1_000 })
    await waitFor(() => expect(result.current.doc?.revision).toBe(1))
    visibility = 'hidden'
    document.dispatchEvent(new Event('visibilitychange'))
    const hiddenGets = server.gets.length
    server.remote(withGroup(2, 'while-hidden'))
    await sleep(50)
    expect(result.current.doc?.revision).toBe(1)
    expect(server.gets).toHaveLength(hiddenGets)

    visibility = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    await waitFor(() => expect(result.current.doc?.revision).toBe(2))
    expect(result.current.doc?.groups?.[0]?.id).toBe('while-hidden')
    unmount()
    delete (document as unknown as { visibilityState?: DocumentVisibilityState }).visibilityState
  })

  it('does not overwrite a pending local save and adopts the canonical conflict snapshot', async () => {
    const server = makeServer()
    server.state.holdPost = true
    const { result, unmount, onNotice } = hooked()
    await waitFor(() => expect(result.current.doc?.revision).toBe(1))
    const local = withGroup(1, 'local-group')
    const saving = result.current.persist(local)
    await waitFor(() => expect(server.state.releasePost).toBeTypeOf('function'))
    const getsWhileSaving = server.gets.length

    server.remote(withGroup(2, 'remote-winner'))
    await sleep(interval * 4)
    expect(result.current.latestDocument()?.groups?.[0]?.id).toBe('local-group')
    expect(result.current.doc?.revision).toBe(1)
    expect(server.gets).toHaveLength(getsWhileSaving)

    server.state.holdPost = false
    server.state.releasePost?.()
    const outcome = await saving
    expect(outcome).toMatchObject({ ok: false, code: 'revision-conflict' })
    await waitFor(() => expect(result.current.doc?.revision).toBe(2))
    expect(result.current.doc?.groups).toEqual([{ id: 'remote-winner', name: 'remote-winner' }])
    expect(server.posts).toHaveLength(1)
    expect(server.posts[0]?.status).toBe(409)
    expect(onNotice).toHaveBeenCalledWith('conflict')
    expect(result.current.hostSaved).toBe(true)
    unmount()
  })

  it('keeps the reloaded conflict snapshot healthy after cancelling later queued saves', async () => {
    const server = makeServer()
    server.state.holdPost = true
    const { result, unmount, onNotice } = hooked()
    await waitFor(() => expect(result.current.doc?.revision).toBe(1))

    const first = result.current.persist(withGroup(1, 'first-local'))
    await waitFor(() => expect(server.state.releasePost).toBeTypeOf('function'))
    const second = result.current.persist(withGroup(1, 'second-local'))
    server.remote(withGroup(2, 'remote-winner'))
    server.state.holdPost = false
    server.state.releasePost?.()

    expect(await first).toMatchObject({ ok: false, code: 'revision-conflict' })
    expect(await second).toMatchObject({ ok: false, code: 'revision-conflict' })
    expect(server.posts).toHaveLength(1)
    expect(server.posts[0]?.status).toBe(409)
    await waitFor(() => expect(result.current.doc?.revision).toBe(2))
    expect(result.current.doc?.groups?.map(group => group.id)).toEqual(['remote-winner'])
    expect(result.current.hostSaved).toBe(true)
    expect(result.current.saveFailed).toBe(false)
    expect(result.current.saveError).toBeUndefined()
    expect(onNotice).toHaveBeenCalledTimes(1)

    server.remote(withGroup(3, 'after-conflict'))
    await waitFor(() => expect(result.current.doc?.revision).toBe(3))
    expect(result.current.doc?.groups?.map(group => group.id)).toEqual(['after-conflict'])
    unmount()
  })

  it('ignores transient poll failures, recovers on the next change and stops after unmount', async () => {
    const server = makeServer()
    const { result, unmount } = hooked()
    await waitFor(() => expect(result.current.doc?.revision).toBe(1))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    server.state.failGet = true
    await waitFor(() => expect(server.gets.some(call => call.status === 500)).toBe(true))
    expect(result.current.doc?.revision).toBe(1)
    expect(result.current.loadError).toBeUndefined()
    expect(result.current.saveFailed).toBe(false)
    expect(warn).not.toHaveBeenCalled()

    server.state.failGet = false
    server.remote(withGroup(2, 'recovered'))
    await waitFor(() => expect(result.current.doc?.revision).toBe(2))
    expect(result.current.doc?.groups?.[0]?.id).toBe('recovered')
    unmount()
    const stopped = server.gets.length
    await sleep(interval * 4)
    expect(server.gets).toHaveLength(stopped)
    expect(SYNC_INTERVAL_MS).toBe(2_000)
  })

  it('retries a transient initial load failure and then accepts edits', async () => {
    const server = makeServer()
    server.state.initialFailures = 1
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { result, unmount } = hooked({ syncIntervalMs: 100 })
    await waitFor(() => expect(result.current.loadError).toBe('HTTP 503: host is restarting'))
    expect(result.current.doc?.revision).toBe(0)
    expect(server.gets[0]?.status).toBe(503)

    await waitFor(() => expect(result.current.doc?.revision).toBe(1))
    expect(result.current.loadError).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(server.gets[1]?.status).toBe(200)
    const outcome = await result.current.persist(withGroup(1, 'after-recovery'))
    expect(outcome).toMatchObject({ ok: true })
    await waitFor(() => expect(server.state.doc.groups[0]?.id).toBe('after-recovery'))
    expect(server.posts).toHaveLength(1)
    unmount()
  })

  it('does not regress a newer adopted snapshot when an older successful write response arrives late', async () => {
    const server = makeServer()
    server.state.holdPostResponse = true
    const { result, unmount } = hooked()
    await waitFor(() => expect(result.current.doc?.revision).toBe(1))

    const slowSave = result.current.persist(withGroup(1, 'slow-success'))
    await waitFor(() => expect(server.state.postResponseGates).toHaveLength(1))
    expect(server.state.doc.revision).toBe(2)
    server.remote(withGroup(3, 'newer-out-of-band'))
    const newer = server.state.doc
    act(() => {
      result.current.adoptHostSnapshot({ doc: structuredClone(newer), ownership: [{ workspaceId: 'w1', sessionIds: ['s1'] }] })
    })
    expect(result.current.doc?.revision).toBe(3)

    server.state.postResponseGates.shift()?.()
    server.state.holdPostResponse = false
    expect(await slowSave).toMatchObject({ ok: true })
    await waitFor(() => expect(result.current.hostSaved).toBe(true))
    expect(result.current.doc?.revision).toBe(3)
    expect(result.current.latestDocument()?.groups[0]?.id).toBe('newer-out-of-band')

    const nextSave = await result.current.persist(withGroup(3, 'after-stale-response'))
    expect(nextSave).toMatchObject({ ok: true })
    expect(server.posts.map(post => ({ expected: post.expectedRevision, status: post.status }))).toEqual([
      { expected: 1, status: 200 },
      { expected: 3, status: 200 },
    ])
    expect(server.state.doc.revision).toBe(4)
    unmount()
  })

  it('adopts an authoritative lower revision when a reset Host presents a new ETag', async () => {
    const server = makeServer()
    server.remote(withGroup(5, 'before-reset'))
    const { result, unmount } = hooked()
    await waitFor(() => expect(result.current.doc?.revision).toBe(5))
    expect(result.current.doc?.groups[0]?.id).toBe('before-reset')

    server.remote(withGroup(1, 'after-reset'))
    await waitFor(() => expect(result.current.doc?.revision).toBe(1))
    expect(result.current.doc?.groups[0]?.id).toBe('after-reset')
    expect(result.current.loadError).toBeUndefined()
    const outcome = await result.current.persist(withGroup(1, 'after-reset-edit'))
    expect(outcome).toMatchObject({ ok: true })
    expect(server.posts).toHaveLength(1)
    expect(server.posts[0]).toMatchObject({ expectedRevision: 1, status: 200 })
    expect(server.state.doc.revision).toBe(2)
    unmount()
  })
})
