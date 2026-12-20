import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXPANSION_ROUTE, type ExpansionState } from '../src/shared/contract.ts'
import { EXPANSION_STORAGE_KEY } from '../src/client/groups.ts'
import {
  EXPANSION_SYNC_INTERVAL_MS,
  useHostExpansion,
  type HostExpansionOptions,
} from '../src/client/use-host-expansion.ts'

const interval = 12
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

const stored = new Map<string, string>()
const memoryStorage = {
  get length(): number { return stored.size },
  clear: () => { stored.clear() },
  getItem: (key: string) => stored.get(key) ?? null,
  key: (index: number) => [...stored.keys()][index] ?? null,
  removeItem: (key: string) => { stored.delete(key) },
  setItem: (key: string, value: string) => { stored.set(key, String(value)) },
}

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
    version: number
    expansion: ExpansionState
    failGet: boolean
    failPost: boolean
    holdPost: boolean
    holdGet: boolean
    postGates: Array<() => void>
    releaseGet: (() => void) | undefined
  } = {
    version: 0,
    expansion: {},
    failGet: false,
    failPost: false,
    holdPost: false,
    holdGet: false,
    postGates: [],
    releaseGet: undefined,
  }
  const gets: Array<{ ifNoneMatch: string | undefined; status: number }> = []
  const postStarts: ExpansionState[] = []
  const posts: Array<{ expansion: ExpansionState; status: number; version?: number }> = []
  const snapshot = () => ({ version: state.version, expansion: { ...state.expansion } })
  const etag = (version: number) => `"exp-${String(version)}"`
  const remote = (expansion: ExpansionState): void => {
    state.version += 1
    state.expansion = { ...expansion }
  }
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url !== EXPANSION_ROUTE) throw new Error(`unexpected URL: ${url}`)
    if ((init?.method ?? 'GET') === 'POST') {
      const body = JSON.parse(String(init?.body)) as { expansion: ExpansionState }
      postStarts.push(body.expansion)
      if (state.holdPost) await new Promise<void>((resolve) => { state.postGates.push(resolve) })
      if (state.failPost) {
        posts.push({ expansion: body.expansion, status: 500 })
        return response(500, 'temporary save failure')
      }
      state.version += 1
      state.expansion = { ...body.expansion }
      const accepted = { expansion: { ...body.expansion }, status: 200, version: state.version }
      posts.push(accepted)
      return response(200, { version: state.version, expansion: state.expansion }, etag(state.version))
    }
    const headers = (init?.headers ?? {}) as Record<string, string>
    const ifNoneMatch = headers['if-none-match']
    const captured = snapshot()
    if (state.holdGet) await new Promise<void>((resolve) => { state.releaseGet = resolve })
    if (state.failGet) {
      gets.push({ ifNoneMatch, status: 500 })
      return response(500, 'temporary get failure')
    }
    if (ifNoneMatch === etag(captured.version)) {
      gets.push({ ifNoneMatch, status: 304 })
      return response(304, undefined, etag(captured.version))
    }
    gets.push({ ifNoneMatch, status: 200 })
    return response(200, captured, etag(captured.version))
  })
  vi.stubGlobal('fetch', fetchMock)
  return { state, gets, posts, postStarts, remote, fetchMock }
}

function hooked(overrides: Partial<HostExpansionOptions> = {}) {
  return renderHook(() => useHostExpansion({ syncIntervalMs: interval, ...overrides }))
}

async function releasePost(server: ReturnType<typeof makeServer>): Promise<void> {
  await waitFor(() => expect(server.state.postGates.length).toBeGreaterThan(0))
  server.state.postGates.shift()?.()
}

beforeEach(() => {
  stored.clear()
  vi.stubGlobal('localStorage', memoryStorage)
})

afterEach(() => {
  delete (document as unknown as { visibilityState?: DocumentVisibilityState }).visibilityState
  stored.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('automatic disclosure synchronization', () => {
  it('shows cached preferences immediately then adopts the newer Host map and caches it without posting back', async () => {
    localStorage.setItem(EXPANSION_STORAGE_KEY, JSON.stringify({ 'g:work': false, 'ws:old': true }))
    const server = makeServer()
    server.state.version = 3
    server.state.expansion = { 'g:work': true, 'ws:w1': false }
    const { result, unmount } = hooked()
    expect(result.current.expansion).toEqual({ 'g:work': false, 'ws:old': true })

    await waitFor(() => expect(result.current.expansion).toEqual({ 'g:work': true, 'ws:w1': false }))
    expect(JSON.parse(localStorage.getItem(EXPANSION_STORAGE_KEY) ?? '{}')).toEqual({
      'g:work': true,
      'ws:w1': false,
    })
    expect(server.gets[0]).toEqual({ ifNoneMatch: undefined, status: 200 })
    await waitFor(() => expect(server.gets.some(call => call.status === 304)).toBe(true))
    expect(server.postStarts).toEqual([])
    expect(server.posts).toEqual([])
    unmount()
  })

  it('seeds a fresh Host from pre-sync local preferences once, but an empty cache stays empty', async () => {
    localStorage.setItem(EXPANSION_STORAGE_KEY, JSON.stringify({ 'g:work': false, 'ws:w1': true }))
    const server = makeServer()
    const first = hooked()
    await waitFor(() => expect(server.posts).toHaveLength(1))
    expect(server.posts[0]).toEqual({
      expansion: { 'g:work': false, 'ws:w1': true },
      status: 200,
      version: 1,
    })
    expect(server.state.version).toBe(1)
    expect(first.result.current.expansion).toEqual({ 'g:work': false, 'ws:w1': true })
    await waitFor(() => expect(server.gets.some(call => call.ifNoneMatch === '"exp-1"' && call.status === 304)).toBe(true))
    first.unmount()

    localStorage.clear()
    const fresh = makeServer()
    const second = hooked()
    await waitFor(() => expect(fresh.gets.some(call => call.ifNoneMatch === undefined && call.status === 200)).toBe(true))
    await sleep(interval * 4)
    expect(fresh.posts).toEqual([])
    expect(second.result.current.expansion).toEqual({})
    second.unmount()
  })

  it('publishes rapid local actions immediately, in order, without an older response replacing newer intent', async () => {
    const server = makeServer()
    server.state.holdPost = true
    const { result, unmount } = hooked()
    await waitFor(() => expect(server.gets).toHaveLength(1))

    const firstMap = { 'g:work': true }
    const secondMap = { 'g:work': true, 'ws:w1': false }
    act(() => { result.current.updateExpansion(firstMap) })
    expect(result.current.expansion).toEqual(firstMap)
    expect(JSON.parse(localStorage.getItem(EXPANSION_STORAGE_KEY) ?? '{}')).toEqual(firstMap)
    await waitFor(() => expect(server.postStarts).toEqual([firstMap]))

    act(() => { result.current.updateExpansion(secondMap) })
    expect(result.current.expansion).toEqual(secondMap)
    expect(server.postStarts).toEqual([firstMap])
    await releasePost(server)
    await waitFor(() => expect(server.postStarts).toEqual([firstMap, secondMap]))
    expect(result.current.expansion).toEqual(secondMap)
    await releasePost(server)
    await waitFor(() => expect(server.posts).toHaveLength(2))
    expect(server.posts.map(entry => entry.version)).toEqual([1, 2])
    expect(result.current.expansion).toEqual(secondMap)
    expect(server.state.expansion).toEqual(secondMap)
    unmount()
  })

  it('applies a remote whole-map change once, preserves local state across probe failures and recovers', async () => {
    const server = makeServer()
    const { result, unmount } = hooked()
    await waitFor(() => expect(server.gets).toHaveLength(1))
    const remoteMap = { 'g:remote': false, 'ws:w2': true }
    server.remote(remoteMap)
    await waitFor(() => expect(result.current.expansion).toEqual(remoteMap))
    await waitFor(() => expect(server.gets.some(call => call.status === 304)).toBe(true))

    server.state.failGet = true
    server.remote({ 'g:later': true })
    await sleep(interval * 3)
    expect(result.current.expansion).toEqual(remoteMap)
    expect(JSON.parse(localStorage.getItem(EXPANSION_STORAGE_KEY) ?? '{}')).toEqual(remoteMap)
    server.state.failGet = false
    await waitFor(() => expect(result.current.expansion).toEqual({ 'g:later': true }))
    unmount()
  })

  it('keeps a failed local publish dirty, retries the latest map and does not accept older remote state meanwhile', async () => {
    const server = makeServer()
    server.state.failPost = true
    const { result, unmount } = hooked()
    await waitFor(() => expect(server.gets).toHaveLength(1))
    const localMap = { 'g:local': true }
    act(() => { result.current.updateExpansion(localMap) })
    await waitFor(() => expect(server.posts.some(entry => entry.status === 500)).toBe(true))

    server.remote({ 'g:remote-wins-only-if-clean': true })
    await sleep(interval * 3)
    expect(result.current.expansion).toEqual(localMap)
    expect(JSON.parse(localStorage.getItem(EXPANSION_STORAGE_KEY) ?? '{}')).toEqual(localMap)
    expect(server.posts.filter(entry => entry.status === 200)).toEqual([])

    server.state.failPost = false
    await waitFor(() => expect(server.posts.some(entry => entry.status === 200)).toBe(true))
    expect(server.state.expansion).toEqual(localMap)
    const acceptedVersion = server.state.version
    expect(acceptedVersion).toBe(2)
    expect(result.current.expansion).toEqual(localMap)

    server.remote({ 'g:after-recovery': false })
    await waitFor(() => expect(result.current.expansion).toEqual({ 'g:after-recovery': false }))
    expect(server.state.version).toBe(3)
    unmount()
  })

  it('discards a stale poll response that started before a local explicit action', async () => {
    const server = makeServer()
    const { result, unmount } = hooked()
    await waitFor(() => expect(server.gets).toHaveLength(1))

    server.state.holdGet = true
    server.remote({ 'g:stale-remote': true })
    await waitFor(() => expect(server.state.releaseGet).toBeTypeOf('function'))
    const localMap = { 'g:local-newer': true }
    act(() => { result.current.updateExpansion(localMap) })
    await waitFor(() => expect(server.posts).toHaveLength(1))
    expect(result.current.expansion).toEqual(localMap)

    server.state.releaseGet?.()
    server.state.releaseGet = undefined
    server.state.holdGet = false
    await sleep(interval * 2)
    expect(result.current.expansion).toEqual(localMap)
    expect(JSON.parse(localStorage.getItem(EXPANSION_STORAGE_KEY) ?? '{}')).toEqual(localMap)
    unmount()
  })

  it('defers remote changes behind the interaction gate, pauses while hidden and stops after unmount', async () => {
    let visibility: DocumentVisibilityState = 'visible'
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    })
    const server = makeServer()
    let allowed = false
    const { result, unmount } = hooked({ canAcceptRemote: () => allowed })
    await sleep(interval * 3)
    expect(server.gets).toEqual([])

    allowed = true
    while (server.gets.length === 0) await sleep(1)
    allowed = false
    expect(result.current.expansion).toEqual({})
    const blockedGets = server.gets.length
    server.remote({ 'g:blocked': true })
    await sleep(interval * 3)
    expect(result.current.expansion).toEqual({})
    expect(server.gets).toHaveLength(blockedGets)
    allowed = true
    while (JSON.stringify(result.current.expansion) !== JSON.stringify({ 'g:blocked': true })) await sleep(1)
    allowed = false

    visibility = 'hidden'
    document.dispatchEvent(new Event('visibilitychange'))
    const hiddenGets = server.gets.length
    server.remote({ 'g:hidden': true })
    await sleep(interval * 3)
    expect(result.current.expansion).toEqual({ 'g:blocked': true })
    expect(server.gets).toHaveLength(hiddenGets)

    visibility = 'visible'
    allowed = true
    document.dispatchEvent(new Event('visibilitychange'))
    while (JSON.stringify(result.current.expansion) !== JSON.stringify({ 'g:hidden': true })) await sleep(1)
    allowed = false
    unmount()
    const stopped = server.gets.length
    await sleep(interval * 4)
    expect(server.gets).toHaveLength(stopped)
    expect(EXPANSION_SYNC_INTERVAL_MS).toBe(2_000)
  })
})
