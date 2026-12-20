/**
 * Host route, storage and reconciliation tests for the unified tree document.
 *
 * The web carrier and the session operations core are doubles: routes are captured
 * by path and driven with EventEmitter-backed request/response objects, while
 * the session core mock records move/delete calls and succeeds or fails on
 * demand. All storage uses a temporary DSH_HOME.
 */
import { EventEmitter } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../src/index.ts'
import {
  EXPANSION_ROUTE,
  EXPANSION_STORAGE_FILE,
  GROUP_ROUTE,
  MAX_EXPANSION_ENTRIES,
  SESSION_ROUTE,
  emptyGroupDocument,
  type ExpansionSnapshot,
  type GroupDocument,
} from '../src/shared/contract.ts'

const sessionCore = vi.hoisted(() => ({
  issueDeletePreview: vi.fn((ids: string[]) => `token:${ids.join(',')}`),
  consumeDeletePreview: vi.fn((_token: string, ids: string[]) => new Set(ids)),
  findDescendantSubagents: vi.fn(async () => [] as Array<{ id: string }>),
  readSessionArtifact: vi.fn(async (sessionId: string) => ({
    meta: { id: sessionId, title: 'Session title' },
    path: `/tmp/${sessionId}.jsonl`,
  })),
  deleteSession: vi.fn(async () => ({ ok: true, deletedSubagents: [] as string[] })),
  moveSession: vi.fn(async (): Promise<Record<string, unknown>> => ({ ok: true })),
  mutate: vi.fn(async (_id: string, operation: () => unknown) => operation()),
  withSessionCatalog: vi.fn(async (operation: () => unknown) => operation()),
}))

vi.mock('../src/host/session/session-core.js', () => ({
  createSessionCore: () => sessionCore,
}))

interface CapturedRoute {
  kind: string
  path: string
  auth?: unknown
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
}

class FakeResponse extends EventEmitter {
  statusCode = 0
  headers: Record<string, string> = {}
  body = ''
  setHeader(name: string, value: string): void { this.headers[name.toLowerCase()] = value }
  writeHead(code: number, headers: Record<string, string> = {}): void {
    this.statusCode = code
    for (const [key, value] of Object.entries(headers)) this.setHeader(key, value)
  }
  end(chunk?: string): void {
    this.body += chunk ?? ''
    this.emit('finish')
  }
}

function request(method: string, body?: unknown, headers: Record<string, string> = {}): IncomingMessage {
  const req = new EventEmitter() as EventEmitter & {
    method: string
    headers: Record<string, string>
    pause: () => EventEmitter
  }
  req.method = method
  req.headers = { host: 'localhost:3080', ...headers }
  req.pause = () => req
  queueMicrotask(() => {
    if (body !== undefined) req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)))
    req.emit('end')
  })
  return req as unknown as IncomingMessage
}

async function call(route: CapturedRoute, req: IncomingMessage): Promise<FakeResponse> {
  const res = new FakeResponse()
  await route.handler(req, res as unknown as ServerResponse)
  return res
}

let home: string
let routes: Map<string, CapturedRoute>
let cleanups: Array<unknown> = []
let liveRegistry: { list: () => unknown[] } | undefined
let livePersistence: { list: () => Promise<unknown[]> } | undefined
let liveSessions: { get: (sessionId: string) => unknown } | undefined
let liveSessionQuery: { getListMetadata: (session: unknown) => { blank?: boolean } } | undefined
let file: string
let eventListeners: Map<string, Set<(...args: unknown[]) => void>>

function emitHostEvent(name: string, ...args: unknown[]): void {
  for (const listener of [...(eventListeners.get(name) ?? [])]) listener(...args)
}

function docPath(): string {
  return join(home, 'storages', 'dsh-workspace-manager', 'groups.json')
}

async function seedDocument(doc: unknown): Promise<void> {
  await mkdir(join(home, 'storages', 'dsh-workspace-manager'), { recursive: true })
  await writeFile(file, typeof doc === 'string' ? doc : JSON.stringify(doc), 'utf8')
}

async function storedDocument(): Promise<GroupDocument> {
  return JSON.parse(await readFile(file, 'utf8')) as GroupDocument
}

function expansionPath(): string {
  return join(home, 'storages', 'dsh-workspace-manager', EXPANSION_STORAGE_FILE)
}

async function storedExpansion(): Promise<ExpansionSnapshot> {
  return JSON.parse(await readFile(expansionPath(), 'utf8')) as ExpansionSnapshot
}

function workspaceEntity(id: string, sessionIds: string[]) {
  return { id, record: { sessionIds } }
}

function snapshotOf(response: FakeResponse): {
  doc: GroupDocument
  ownership: Array<{ workspaceId: string; sessionIds: string[] }>
} {
  return JSON.parse(response.body) as {
    doc: GroupDocument
    ownership: Array<{ workspaceId: string; sessionIds: string[] }>
  }
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'dsm-route-'))
  process.env.DSH_HOME = home
  file = docPath()
  routes = new Map()
  cleanups = []
  liveRegistry = undefined
  livePersistence = undefined
  liveSessions = undefined
  liveSessionQuery = undefined
  eventListeners = new Map()
  sessionCore.issueDeletePreview.mockReset().mockImplementation((ids: string[]) => `token:${ids.join(',')}`)
  sessionCore.consumeDeletePreview.mockReset().mockImplementation((_token: string, ids: string[]) => new Set(ids))
  sessionCore.findDescendantSubagents.mockReset().mockResolvedValue([])
  sessionCore.readSessionArtifact.mockReset().mockImplementation(async (sessionId: string) => ({
    meta: { id: sessionId, title: 'Session title' },
    path: `/tmp/${sessionId}.jsonl`,
  }))
  sessionCore.deleteSession.mockReset().mockResolvedValue({ ok: true, deletedSubagents: [] })
  sessionCore.moveSession.mockReset().mockResolvedValue({ ok: true })
  sessionCore.mutate.mockReset().mockImplementation(async (_id: string, operation: () => unknown) => operation())
  sessionCore.withSessionCatalog.mockReset().mockImplementation(async (operation: () => unknown) => operation())
  const ctx = {
    get: (name: string) => {
      if (name === 'webServer') {
        return {
          register: (route: CapturedRoute) => {
            routes.set(route.path, route)
            return () => { routes.delete(route.path) }
          },
        }
      }
      if (name === 'workspaceRegistry') return liveRegistry
      if (name === 'sessionPersistence') return livePersistence
      if (name === 'sessions') return liveSessions
      if (name === 'sessionQuery') return liveSessionQuery
      return undefined
    },
    logger: { warn: () => undefined, info: () => undefined },
    on: (name: string, listener: (...args: unknown[]) => void) => {
      const listeners = eventListeners.get(name) ?? new Set()
      listeners.add(listener)
      eventListeners.set(name, listeners)
      return () => {
        listeners.delete(listener)
      }
    },
    effect: (execute: () => unknown) => {
      const cleanup = execute()
      cleanups.push(cleanup)
      return () => {
        if (typeof cleanup === 'function') cleanup()
      }
    },
  }
  apply(ctx as never)
})

afterEach(async () => {
  delete process.env.DSH_HOME
  await rm(home, { recursive: true, force: true })
  vi.restoreAllMocks()
})

function routeOf(path: string): CapturedRoute {
  const route = routes.get(path)
  if (route === undefined) throw new Error(`route not registered: ${path}`)
  return route
}

function sampleDocument(): GroupDocument {
  return {
    revision: 42,
    groups: [
      { id: 'work', name: 'Work' },
      { id: 'bugs', name: 'Bugs' },
    ],
    orders: {
      '': [
        { kind: 'group', id: 'work' },
        { kind: 'workspace', id: 'w1' },
        { kind: 'session', id: 'u1' },
      ],
      'group:work': [{ kind: 'workspace', id: 'w2' }],
      'workspace:w1': [
        { kind: 'group', id: 'bugs' },
        { kind: 'session', id: 's1' },
      ],
      'group:bugs': [{ kind: 'session', id: 's2' }],
    },
  }
}

describe('group document route', () => {
  it('registers all routes and unregisters them on dispose', () => {
    expect(routes.has(GROUP_ROUTE)).toBe(true)
    expect(routes.has(SESSION_ROUTE)).toBe(true)
    expect(routes.has(EXPANSION_ROUTE)).toBe(true)
    expect(routeOf(GROUP_ROUTE).auth).toBe('required')
    expect(routeOf(SESSION_ROUTE).auth).toBe('required')
    expect(routeOf(EXPANSION_ROUTE).auth).toBe('required')
    for (const cleanup of cleanups) {
      if (typeof cleanup === 'function') cleanup()
    }
    expect(routes.size).toBe(0)
    expect([...eventListeners.values()].every(listeners => listeners.size === 0)).toBe(true)
  })

  it('reads a fresh empty document with no live facts', async () => {
    const response = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(response.statusCode).toBe(200)
    expect(snapshotOf(response)).toEqual({ doc: emptyGroupDocument(), ownership: [] })
  })

  it('answers a matching conditional GET with 304 and returns a new document after a write', async () => {
    const first = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(first.statusCode).toBe(200)
    const etag = first.headers.etag ?? ''
    expect(etag).toMatch(/^"dsm-[A-Za-z0-9_-]+"$/)
    expect(first.headers['cache-control']).toBe('no-store')

    const unchanged = await call(routeOf(GROUP_ROUTE), request('GET', undefined, {
      'if-none-match': etag,
    }))
    expect(unchanged.statusCode).toBe(304)
    expect(unchanged.body).toBe('')
    expect(unchanged.headers.etag).toBe(etag)
    expect(unchanged.headers['cache-control']).toBe('no-store')

    const doc = snapshotOf(first).doc
    const next: GroupDocument = {
      ...doc,
      groups: [{ id: 'sync-group', name: '同步分组' }],
      orders: { ...doc.orders, '': [{ kind: 'group', id: 'sync-group' }] },
    }
    const saved = await call(routeOf(GROUP_ROUTE), request('POST', {
      expectedRevision: 0,
      doc: next,
    }, { 'sec-fetch-site': 'same-origin' }))
    expect(saved.statusCode).toBe(200)
    expect(snapshotOf(saved).doc.revision).toBe(1)
    const savedEtag = saved.headers.etag ?? ''
    expect(savedEtag).toMatch(/^"dsm-/)
    expect(savedEtag).not.toBe(etag)

    const changed = await call(routeOf(GROUP_ROUTE), request('GET', undefined, {
      'if-none-match': etag,
    }))
    expect(changed.statusCode).toBe(200)
    expect(changed.headers.etag).toBe(savedEtag)
    expect(snapshotOf(changed).doc.groups).toEqual([{ id: 'sync-group', name: '同步分组' }])
  })

  it('changes the ETag for an ownership-only update with the same tree revision', async () => {
    let members = ['s1']
    liveRegistry = { list: () => [workspaceEntity('w1', members)] }
    livePersistence = { list: async () => members.map(id => ({ header: { id } })) }
    const first = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(first.statusCode).toBe(200)
    const etag = first.headers.etag ?? ''
    expect(snapshotOf(first)).toMatchObject({
      doc: { revision: 1 },
      ownership: [{ workspaceId: 'w1', sessionIds: ['s1'] }],
    })

    members = ['s1', 'blank']
    const liveBlank = { id: 'blank' }
    liveSessions = { get: sessionId => sessionId === 'blank' ? liveBlank : undefined }
    liveSessionQuery = { getListMetadata: session => ({ blank: session === liveBlank }) }
    emitHostEvent('session/created', { id: 'blank' })
    const changed = await call(routeOf(GROUP_ROUTE), request('GET', undefined, {
      'if-none-match': etag,
    }))
    expect(changed.statusCode).toBe(200)
    expect(changed.headers.etag).not.toBe(etag)
    const snapshot = snapshotOf(changed)
    expect(snapshot.doc.revision).toBe(1)
    expect(snapshot.ownership).toEqual([{ workspaceId: 'w1', sessionIds: ['s1', 'blank'] }])
  })

  it('does not persist an official live blank placeholder during reconciliation', async () => {
    liveRegistry = { list: () => [workspaceEntity('w1', ['s1', 'blank'])] }
    livePersistence = { list: async () => [{ header: { id: 's1' } }, { header: { id: 'blank' } }] }
    const liveBlank = { id: 'blank' }
    liveSessions = { get: sessionId => sessionId === 'blank' ? liveBlank : undefined }
    liveSessionQuery = { getListMetadata: session => ({ blank: session === liveBlank }) }
    const response = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(response.statusCode).toBe(200)
    const snapshot = snapshotOf(response)
    expect(snapshot.doc.revision).toBe(1)
    expect(snapshot.doc.orders['workspace:w1']).toEqual([{ kind: 'session', id: 's1' }])
    expect(JSON.stringify(snapshot.doc.orders)).not.toContain('"blank"')
    expect(snapshot.ownership).toEqual([{ workspaceId: 'w1', sessionIds: ['s1', 'blank'] }])
  })

  it('serializes concurrent refreshing reads without corrupting the document', async () => {
    liveRegistry = { list: () => [workspaceEntity('w1', ['s1'])] }
    livePersistence = { list: async () => [{ header: { id: 's1' } }] }
    const [first, second] = await Promise.all([
      call(routeOf(GROUP_ROUTE), request('GET')),
      call(routeOf(GROUP_ROUTE), request('GET')),
    ])
    expect(first.statusCode).toBe(200)
    expect(second.statusCode).toBe(200)
    const a = snapshotOf(first)
    const b = snapshotOf(second)
    expect(a.ownership).toEqual([{ workspaceId: 'w1', sessionIds: ['s1'] }])
    expect(b.ownership).toEqual(a.ownership)
    expect(a.doc.revision).toBe(1)
    expect(b.doc.revision).toBe(1)
    expect(a.doc.orders['']).toEqual([{ kind: 'workspace', id: 'w1' }])
    expect(a.doc.orders['workspace:w1']).toEqual([{ kind: 'session', id: 's1' }])
    expect(await storedDocument()).toEqual(a.doc)
  })

  it('reuses unchanged live facts across GETs and refreshes after a new session event', async () => {
    let members = ['s1']
    const rows: Array<{ header: { id: string } }> = [{ header: { id: 's1' } }]
    const registryList = vi.fn(() => [workspaceEntity('w1', members)])
    const persistenceList = vi.fn(async () => [...rows])
    liveRegistry = { list: registryList }
    livePersistence = { list: persistenceList }

    const first = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(first.statusCode).toBe(200)
    expect(snapshotOf(first).doc.orders['workspace:w1']).toEqual([{ kind: 'session', id: 's1' }])
    expect(persistenceList).toHaveBeenCalledTimes(1)
    expect(registryList).toHaveBeenCalledTimes(1)

    const cached = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(cached.statusCode).toBe(200)
    expect(snapshotOf(cached)).toEqual(snapshotOf(first))
    expect(persistenceList).toHaveBeenCalledTimes(1)
    expect(registryList).toHaveBeenCalledTimes(1)

    members = ['s1', 's2']
    rows.push({ header: { id: 's2' } })
    emitHostEvent('session/created', { id: 's2' })
    const refreshed = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(refreshed.statusCode).toBe(200)
    const snapshot = snapshotOf(refreshed)
    expect(snapshot.doc.revision).toBe(2)
    expect(snapshot.doc.orders['workspace:w1']).toEqual([
      { kind: 'session', id: 's2' },
      { kind: 'session', id: 's1' },
    ])
    expect(persistenceList).toHaveBeenCalledTimes(2)
    expect(registryList).toHaveBeenCalledTimes(2)
  })

  it('invalidates on a live blank session first turn but ignores non-structural events', async () => {
    let blank = true
    const liveBlank = { id: 'blank' }
    const persistenceList = vi.fn(async () => [
      { header: { id: 's1' } },
      { header: { id: 'blank' } },
    ])
    liveRegistry = { list: () => [workspaceEntity('w1', ['s1', 'blank'])] }
    livePersistence = { list: persistenceList }
    liveSessions = { get: id => id === 'blank' ? liveBlank : undefined }
    liveSessionQuery = { getListMetadata: session => ({ blank: session === liveBlank ? blank : false }) }

    const first = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(first.statusCode).toBe(200)
    expect(snapshotOf(first).doc.orders['workspace:w1']).toEqual([{ kind: 'session', id: 's1' }])
    expect(persistenceList).toHaveBeenCalledTimes(1)

    const cached = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(snapshotOf(cached).doc.orders['workspace:w1']).toEqual([{ kind: 'session', id: 's1' }])
    expect(persistenceList).toHaveBeenCalledTimes(1)

    emitHostEvent('session/event', liveBlank, { type: 'assistant/chunk' })
    const stillBlank = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(stillBlank.statusCode).toBe(200)
    expect(persistenceList).toHaveBeenCalledTimes(1)

    blank = false
    emitHostEvent('session/event', liveBlank, { type: 'turn/start' })
    const promoted = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(promoted.statusCode).toBe(200)
    const snapshot = snapshotOf(promoted)
    expect(snapshot.doc.revision).toBe(2)
    expect(snapshot.doc.orders['workspace:w1']).toEqual([
      { kind: 'session', id: 'blank' },
      { kind: 'session', id: 's1' },
    ])
    expect(persistenceList).toHaveBeenCalledTimes(2)

    // Later turns in an already non-blank session cannot change list facts.
    emitHostEvent('session/event', { id: 's1' }, { type: 'turn/start' })
    const laterTurn = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(laterTurn.statusCode).toBe(200)
    expect(snapshotOf(laterTurn).doc).toEqual(snapshot.doc)
    expect(persistenceList).toHaveBeenCalledTimes(2)
  })

  it('refreshes ownership after a workspace domain change without re-listing sessions', async () => {
    let w1Members = ['s1']
    let w2Members: string[] = []
    const rows = [{ header: { id: 's1' } }, { header: { id: 's2' } }]
    const persistenceList = vi.fn(async () => rows)
    const registryList = vi.fn(() => [
      workspaceEntity('w1', w1Members),
      workspaceEntity('w2', w2Members),
    ])
    liveRegistry = { list: registryList }
    livePersistence = { list: persistenceList }

    const first = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(first.statusCode).toBe(200)
    const firstSnapshot = snapshotOf(first)
    expect(firstSnapshot.doc.orders['workspace:w1']).toEqual([{ kind: 'session', id: 's1' }])
    expect(firstSnapshot.doc.orders['workspace:w2']).toBeUndefined()
    expect(persistenceList).toHaveBeenCalledTimes(1)
    expect(registryList).toHaveBeenCalledTimes(1)

    // w2 gains s1 in its durable membership below.
    w1Members = []
    w2Members = ['s1']
    emitHostEvent('domain/changed', { domain: 'session', table: 'sessions', key: 's1', operation: 'put', value: {} })
    const ignored = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(snapshotOf(ignored).ownership).toEqual(firstSnapshot.ownership)
    expect(persistenceList).toHaveBeenCalledTimes(1)
    expect(registryList).toHaveBeenCalledTimes(1)

    emitHostEvent('domain/changed', { domain: 'workspace', table: 'workspaces', key: 'w2', operation: 'put', value: {} })
    const refreshed = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(refreshed.statusCode).toBe(200)
    const snapshot = snapshotOf(refreshed)
    expect(snapshot.ownership).toEqual([
      { workspaceId: 'w1', sessionIds: [] },
      { workspaceId: 'w2', sessionIds: ['s1'] },
    ])
    expect(snapshot.doc.orders['workspace:w1']).toBeUndefined()
    expect(snapshot.doc.orders['workspace:w2']).toEqual([{ kind: 'session', id: 's1' }])
    // Only workspace metadata changed: the session catalog is reused.
    expect(persistenceList).toHaveBeenCalledTimes(1)
    expect(registryList).toHaveBeenCalledTimes(2)
  })

  it('does not cache a failed persistence scan', async () => {
    liveRegistry = { list: () => [workspaceEntity('w1', ['s1'])] }
    const persistenceList = vi.fn()
      .mockRejectedValueOnce(new Error('catalog unavailable'))
      .mockResolvedValue([{ header: { id: 's1' } }])
    livePersistence = { list: persistenceList }

    const degraded = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(degraded.statusCode).toBe(200)
    expect(snapshotOf(degraded).doc.orders['workspace:w1']).toBeUndefined()
    expect(persistenceList).toHaveBeenCalledTimes(1)

    const recovered = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(recovered.statusCode).toBe(200)
    expect(snapshotOf(recovered).doc.orders['workspace:w1']).toEqual([{ kind: 'session', id: 's1' }])
    expect(persistenceList).toHaveBeenCalledTimes(2)
  })

  it('fails closed without rewriting when durable workspace membership is malformed', async () => {
    await seedDocument({ ...sampleDocument(), revision: 4 })
    const before = await readFile(file, 'utf8')
    const persistenceList = vi.fn(async () => [{ header: { id: 's1' } }])
    liveRegistry = {
      list: () => [
        { id: 'w1', record: { sessionIds: 'not-an-array' } },
        workspaceEntity('w2', ['s1']),
      ],
    }
    livePersistence = { list: persistenceList }

    const response = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(response.statusCode).toBe(200)
    expect(snapshotOf(response)).toMatchObject({
      doc: { revision: 4 },
      ownership: [],
    })
    expect(await readFile(file, 'utf8')).toBe(before)
    expect(persistenceList).not.toHaveBeenCalled()
  })

  it('discards a scan overtaken by a session event instead of caching pre-event facts', async () => {
    let members = ['s1']
    let rows: Array<{ header: { id: string } }> = [{ header: { id: 's1' } }]
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    let first = true
    const persistenceList = vi.fn(async () => {
      const captured = [...rows]
      if (first) {
        first = false
        await gate
      }
      return captured
    })
    liveRegistry = { list: () => [workspaceEntity('w1', [...members])] }
    livePersistence = { list: persistenceList }

    const racing = call(routeOf(GROUP_ROUTE), request('GET'))
    await vi.waitFor(() => { expect(persistenceList).toHaveBeenCalledTimes(1) })
    members = ['s1', 's2']
    rows = [...rows, { header: { id: 's2' } }]
    emitHostEvent('session/created', { id: 's2' })
    release()
    const firstResponse = await racing
    expect(firstResponse.statusCode).toBe(200)
    // The in-flight result predates the event and is allowed to complete, but
    // it must not become the cached post-event snapshot.
    expect(JSON.stringify(snapshotOf(firstResponse).doc.orders)).not.toContain('"s2"')

    const after = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(after.statusCode).toBe(200)
    expect(persistenceList).toHaveBeenCalledTimes(2)
    const snapshot = snapshotOf(after)
    expect(snapshot.doc.orders['workspace:w1']).toEqual([
      { kind: 'session', id: 's2' },
      { kind: 'session', id: 's1' },
    ])
    expect(snapshot.ownership).toEqual([{ workspaceId: 'w1', sessionIds: ['s1', 's2'] }])
  })

  it('keeps the cached session catalog when an accepted POST refreshes ownership', async () => {
    let members = ['s1']
    // s2 is initially an unowned session known to the cached catalog.
    const rows: Array<{ header: { id: string } }> = [{ header: { id: 's1' } }, { header: { id: 's2' } }]
    const persistenceList = vi.fn(async () => [...rows])
    liveRegistry = { list: () => [workspaceEntity('w1', members)] }
    livePersistence = { list: persistenceList }

    const first = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(first.statusCode).toBe(200)
    expect(persistenceList).toHaveBeenCalledTimes(1)

    members = ['s1', 's2']
    const posted = await call(routeOf(GROUP_ROUTE), request('POST', {
      expectedRevision: snapshotOf(first).doc.revision,
      doc: snapshotOf(first).doc,
    }, { 'sec-fetch-site': 'same-origin' }))
    expect(posted.statusCode).toBe(200)
    expect(snapshotOf(posted).ownership).toEqual([{ workspaceId: 'w1', sessionIds: ['s1', 's2'] }])

    const after = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(after.statusCode).toBe(200)
    expect(persistenceList).toHaveBeenCalledTimes(1)
    expect(snapshotOf(after).doc.orders['workspace:w1']).toEqual([
      { kind: 'session', id: 's2' },
      { kind: 'session', id: 's1' },
    ])
  })

  it('saves a normalized unified document, bumps revision and persists atomically', async () => {
    const response = await call(routeOf(GROUP_ROUTE), request('POST', {
      expectedRevision: 0,
      doc: sampleDocument(),
    }, { 'sec-fetch-site': 'same-origin' }))
    expect(response.statusCode).toBe(200)
    const saved = snapshotOf(response).doc
    expect(saved.revision).toBe(1)
    expect(saved.groups).toEqual(sampleDocument().groups)
    expect(saved.orders).toEqual(sampleDocument().orders)
    expect((await storedDocument()).revision).toBe(1)

    const second = await call(routeOf(GROUP_ROUTE), request('POST', {
      expectedRevision: 1,
      doc: {
        ...saved,
        revision: 99,
        groups: [],
        orders: {},
      },
    }, { 'sec-fetch-site': 'same-origin' }))
    expect(second.statusCode).toBe(200)
    const persisted = snapshotOf(second).doc
    expect(persisted.revision).toBe(2)
    expect(persisted.groups).toEqual([])
    expect((await storedDocument()).revision).toBe(2)
  })

  it('refuses a stale revision and returns the current snapshot without writing', async () => {
    await seedDocument({ ...sampleDocument(), revision: 4 })
    const before = await readFile(file, 'utf8')
    liveRegistry = { list: () => [workspaceEntity('w1', ['s1'])] }
    const response = await call(routeOf(GROUP_ROUTE), request('POST', {
      expectedRevision: 3,
      doc: { ...sampleDocument(), revision: 3 },
    }, { 'sec-fetch-site': 'same-origin' }))
    expect(response.statusCode).toBe(409)
    const body = JSON.parse(response.body) as {
      error: { code: string }
      snapshot: { doc: GroupDocument; ownership: Array<{ workspaceId: string; sessionIds: string[] }> }
    }
    expect(body.error.code).toBe('revision-conflict')
    expect(body.snapshot.doc.revision).toBe(4)
    expect(body.snapshot.ownership).toEqual([{ workspaceId: 'w1', sessionIds: ['s1'] }])
    expect(await readFile(file, 'utf8')).toBe(before)
  })

  it('reconciles a stale placement against authoritative ownership before saving', async () => {
    liveRegistry = { list: () => [workspaceEntity('w1', ['s1'])] }
    const incoming: GroupDocument = {
      revision: 0,
      groups: [],
      orders: {
        '': [{ kind: 'workspace', id: 'w1' }, { kind: 'session', id: 's1' }],
      },
    }
    const response = await call(routeOf(GROUP_ROUTE), request('POST', {
      expectedRevision: 0,
      doc: incoming,
    }, { 'sec-fetch-site': 'same-origin' }))
    expect(response.statusCode).toBe(200)
    const snapshot = snapshotOf(response)
    expect(snapshot.doc.revision).toBe(1)
    expect(snapshot.doc.orders['']).toEqual([{ kind: 'workspace', id: 'w1' }])
    expect(snapshot.doc.orders['workspace:w1']).toBeUndefined()
    expect(snapshot.ownership).toEqual([{ workspaceId: 'w1', sessionIds: ['s1'] }])
  })

  it('refuses cross-origin writes, unsupported methods and structurally invalid documents without rewriting', async () => {
    await seedDocument(sampleDocument())
    const before = await readFile(file, 'utf8')
    const route = routeOf(GROUP_ROUTE)
    expect((await call(route, request('POST', { groups: [] }, { 'sec-fetch-site': 'cross-site' }))).statusCode).toBe(403)
    expect((await call(route, request('DELETE'))).statusCode).toBe(405)
    // Missing orders / illegal parent-child / duplicate refs all reject whole.
    const bad = await call(route, request('POST', {
      expectedRevision: 0,
      doc: {
        revision: 0,
        groups: [{ id: 'g', name: 'G' }],
        orders: { '': [{ kind: 'group', id: 'g' }], 'group:g': [{ kind: 'session', id: 's' }] },
      },
    }, { 'sec-fetch-site': 'same-origin' }))
    expect(bad.statusCode).toBe(400)
    expect(await readFile(file, 'utf8')).toBe(before)
    const malformed = await call(route, request('POST', {
      expectedRevision: -1,
      doc: emptyGroupDocument(),
    }, { 'sec-fetch-site': 'same-origin' }))
    expect(malformed.statusCode).toBe(400)
    expect(await readFile(file, 'utf8')).toBe(before)
  })

  it('rejects malformed stored JSON or invalid stored structure without rewriting it', async () => {
    await seedDocument('{not json')
    const malformed = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(malformed.statusCode).toBe(500)
    expect(await readFile(file, 'utf8')).toBe('{not json')

    const invalid = JSON.stringify({
      revision: 5,
      groups: [{ id: 'g', name: 'G' }],
      orders: { '': [{ kind: 'workspace', id: 'w1' }] },
    })
    await seedDocument(invalid)
    const response = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(response.statusCode).toBe(500)
    expect(await readFile(file, 'utf8')).toBe(invalid)
  })

  it('reconciles live workspaces/sessions, removes vanished subtrees and fills defaults', async () => {
    await seedDocument({
      revision: 5,
      groups: [
        { id: 'g-work', name: 'Work' },
        { id: 'sg', name: 'Old sessions' },
      ],
      orders: {
        '': [
          { kind: 'group', id: 'g-work' },
          { kind: 'workspace', id: 'w-old' },
          { kind: 'workspace', id: 'w-keep' },
          { kind: 'session', id: 'u-old' },
        ],
        'workspace:w-old': [
          { kind: 'group', id: 'sg' },
          { kind: 'session', id: 's-move' },
        ],
        'group:sg': [{ kind: 'session', id: 's-old' }],
        'workspace:w-keep': [{ kind: 'session', id: 's-keep' }],
      },
    })
    liveRegistry = {
      list: () => [
        workspaceEntity('w-keep', ['s-keep', 's-new']),
        workspaceEntity('w-new', []),
      ],
    }
    livePersistence = {
      list: async () => [
        { header: { id: 's-keep' } },
        { header: { id: 's-new' } },
        { header: { id: 's-old' } },
        { header: { id: 's-move' } },
        { header: { id: 'u-old' } },
        { header: { id: 'sub1', origin: 'subagent' } },
      ],
    }

    const response = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(response.statusCode).toBe(200)
    const snapshot = snapshotOf(response)
    const body = snapshot.doc
    expect(snapshot.ownership).toEqual([
      { workspaceId: 'w-keep', sessionIds: ['s-keep', 's-new'] },
      { workspaceId: 'w-new', sessionIds: [] },
    ])
    expect(body.revision).toBe(6)
    expect(body.groups.map(group => group.id)).toEqual(['g-work'])
    expect(body.orders['workspace:w-old']).toBeUndefined()
    expect(body.orders['group:sg']).toBeUndefined()
    // Missing workspace w-new inserted at root head; vanished w-old removed and
    // its sessions appended to root tail in previous depth-first order:
    // s-old (inside sg) before s-move (after sg).
    expect(body.orders['']).toEqual([
      { kind: 'workspace', id: 'w-new' },
      { kind: 'group', id: 'g-work' },
      { kind: 'workspace', id: 'w-keep' },
      { kind: 'session', id: 'u-old' },
      { kind: 'session', id: 's-old' },
      { kind: 'session', id: 's-move' },
    ])
    expect(body.orders['workspace:w-keep']).toEqual([
      { kind: 'session', id: 's-new' },
      { kind: 'session', id: 's-keep' },
    ])
    expect((await storedDocument()).revision).toBe(6)
    // Second GET is stable and does not bump revision.
    const again = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(snapshotOf(again).doc.revision).toBe(6)
  })
})

describe('session operation route', () => {
  function documentWithSessions(): GroupDocument {
    return {
      revision: 1,
      groups: [{ id: 'sg', name: 'Group' }],
      orders: {
        '': [{ kind: 'workspace', id: 'w1' }, { kind: 'workspace', id: 'w2' }],
        'workspace:w1': [{ kind: 'group', id: 'sg' }],
        'group:sg': [{ kind: 'session', id: 's1' }],
        'workspace:w2': [{ kind: 'session', id: 's2' }],
      },
    }
  }

  it('validates payloads, origin and preview token before touching session data', async () => {
    await seedDocument(documentWithSessions())
    const route = routeOf(SESSION_ROUTE)
    expect((await call(route, request('POST', {}, { 'sec-fetch-site': 'same-origin' }))).statusCode).toBe(400)
    expect((await call(route, request('POST', { action: 'nope', sessionId: 's1' }, { 'sec-fetch-site': 'same-origin' }))).statusCode).toBe(400)
    expect((await call(route, request('POST', { action: 'move', sessionId: 's1', targetWorkspaceId: 'w2' }, { 'sec-fetch-site': 'cross-site' }))).statusCode).toBe(403)
    expect(sessionCore.moveSession).not.toHaveBeenCalled()
    const missingToken = await call(route, request('POST', { action: 'delete', sessionId: 's1' }, { 'sec-fetch-site': 'same-origin' }))
    expect(missingToken.statusCode).toBe(409)
    expect(sessionCore.deleteSession).not.toHaveBeenCalled()
  })

  it('returns a delete preview with descendant count and token', async () => {
    await seedDocument(documentWithSessions())
    sessionCore.findDescendantSubagents.mockResolvedValue([{ id: 'sub1' }, { id: 'sub2' }])
    const response = await call(routeOf(SESSION_ROUTE), request('POST', {
      action: 'delete-preview',
      sessionId: 's1',
    }, { 'sec-fetch-site': 'same-origin' }))
    expect(response.statusCode).toBe(200)
    const body = JSON.parse(response.body)
    expect(body).toEqual({
      ok: true,
      result: {
        token: 'token:s1',
        sessionId: 's1',
        title: 'Session title',
        descendantIds: ['sub1', 'sub2'],
        descendantCount: 2,
      },
    })
    expect(sessionCore.findDescendantSubagents).toHaveBeenCalledWith(['s1'])
    expect(sessionCore.withSessionCatalog).toHaveBeenCalledTimes(1)
  })

  it('deletes sessions through the core and cleans their tree references', async () => {
    await seedDocument(documentWithSessions())
    sessionCore.findDescendantSubagents.mockResolvedValue([{ id: 'sub1' }])
    sessionCore.deleteSession.mockResolvedValue({ ok: true, deletedSubagents: ['sub1'] })
    const response = await call(routeOf(SESSION_ROUTE), request('POST', {
      action: 'delete',
      sessionId: 's1',
      token: 'token:s1',
    }, { 'sec-fetch-site': 'same-origin' }))
    expect(response.statusCode).toBe(200)
    const body = JSON.parse(response.body) as {
      ok: boolean
      snapshot: { doc: GroupDocument; ownership: Array<{ workspaceId: string; sessionIds: string[] }> }
    }
    expect(body).toMatchObject({ ok: true, result: { ok: true } })
    expect(body.snapshot.doc.revision).toBe(2)
    expect(JSON.stringify(body.snapshot.doc.orders)).not.toContain('"s1"')
    expect(sessionCore.consumeDeletePreview).toHaveBeenCalledWith('token:s1', ['s1'])
    expect(sessionCore.deleteSession).toHaveBeenCalledWith('s1', { allowed: expect.any(Set) })
    expect(sessionCore.withSessionCatalog).toHaveBeenCalledTimes(1)
    const doc = await storedDocument()
    expect(doc.revision).toBe(2)
    expect(JSON.stringify(doc.orders)).not.toContain('"s1"')
    expect(doc.groups.map(group => group.id)).toEqual(['sg'])
  })

  it('moves a session through the core and clears its old tree placement', async () => {
    await seedDocument(documentWithSessions())
    sessionCore.moveSession.mockResolvedValue({ ok: true, moved: true })
    const response = await call(routeOf(SESSION_ROUTE), request('POST', {
      action: 'move',
      sessionId: 's1',
      targetWorkspaceId: 'w2',
    }, { 'sec-fetch-site': 'same-origin' }))
    expect(response.statusCode).toBe(200)
    expect(JSON.parse(response.body)).toMatchObject({ ok: true, result: { ok: true, moved: true } })
    expect(sessionCore.moveSession).toHaveBeenCalledWith('s1', 'w2')
    expect(sessionCore.withSessionCatalog).not.toHaveBeenCalled()
    const doc = await storedDocument()
    expect(doc.revision).toBe(2)
    expect(JSON.stringify(doc.orders)).not.toContain('"s1"')
    expect(doc.orders['workspace:w2']).toEqual([{ kind: 'session', id: 's2' }])
  })

  it('commits the confirmed target placement together with the official move', async () => {
    await seedDocument(documentWithSessions())
    liveRegistry = { list: () => [
      workspaceEntity('w1', ['s2']),
      workspaceEntity('w2', ['s1', 's2']),
    ] }
    sessionCore.moveSession.mockResolvedValue({ ok: true, moved: true })
    const response = await call(routeOf(SESSION_ROUTE), request('POST', {
      action: 'move',
      sessionId: 's1',
      targetWorkspaceId: 'w2',
      targetPlacement: { parent: { kind: 'workspace', id: 'w2' }, index: 0 },
    }, { 'sec-fetch-site': 'same-origin' }))
    expect(response.statusCode).toBe(200)
    const body = JSON.parse(response.body) as {
      ok: boolean
      snapshot: { doc: GroupDocument; ownership: Array<{ workspaceId: string; sessionIds: string[] }> }
    }
    expect(body.ok).toBe(true)
    expect(body.snapshot.doc.revision).toBe(2)
    expect(body.snapshot.doc.orders['group:sg']).toBeUndefined()
    expect(body.snapshot.doc.orders['workspace:w2']).toEqual([
      { kind: 'session', id: 's1' },
      { kind: 'session', id: 's2' },
    ])
    expect(body.snapshot.ownership).toEqual([
      { workspaceId: 'w1', sessionIds: ['s2'] },
      { workspaceId: 'w2', sessionIds: ['s1', 's2'] },
    ])
    expect(await storedDocument()).toEqual(body.snapshot.doc)
    expect(JSON.parse(await readFile(
      join(home, 'storages', 'dsh-workspace-manager', 'move-intents.json'),
      'utf8',
    ))).toEqual({})
  })

  it('keeps the cached session catalog across a confirmed move so a follow-up GET stays cheap', async () => {
    await seedDocument({
      revision: 1,
      groups: [],
      orders: {
        '': [{ kind: 'workspace', id: 'w1' }, { kind: 'workspace', id: 'w2' }],
        'workspace:w1': [{ kind: 'session', id: 's1' }],
        'workspace:w2': [{ kind: 'session', id: 's2' }],
      },
    })
    let w1 = ['s1']
    let w2 = ['s2']
    const rows = [{ header: { id: 's1' } }, { header: { id: 's2' } }]
    const persistenceList = vi.fn(async () => rows)
    liveRegistry = {
      list: () => [
        workspaceEntity('w1', w1),
        workspaceEntity('w2', w2),
      ],
    }
    livePersistence = { list: persistenceList }
    const warm = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(warm.statusCode).toBe(200)
    expect(persistenceList).toHaveBeenCalledTimes(1)

    sessionCore.moveSession.mockImplementation(async () => {
      w1 = []
      w2 = ['s1', 's2']
      emitHostEvent('domain/changed', { domain: 'workspace', table: 'workspaces', key: 'w2', operation: 'put', value: {} })
      return { ok: true, moved: true }
    })
    const moved = await call(routeOf(SESSION_ROUTE), request('POST', {
      action: 'move',
      sessionId: 's1',
      targetWorkspaceId: 'w2',
      targetPlacement: { parent: { kind: 'workspace', id: 'w2' }, index: 0 },
    }, { 'sec-fetch-site': 'same-origin' }))
    expect(moved.statusCode).toBe(200)
    const movedBody = JSON.parse(moved.body) as {
      snapshot: { doc: GroupDocument; ownership: Array<{ workspaceId: string; sessionIds: string[] }> }
    }
    expect(movedBody.snapshot.doc.orders['workspace:w2']).toEqual([
      { kind: 'session', id: 's1' },
      { kind: 'session', id: 's2' },
    ])

    const after = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(after.statusCode).toBe(200)
    expect(snapshotOf(after)).toEqual(movedBody.snapshot)
    expect(persistenceList).toHaveBeenCalledTimes(1)
  })

  it('forgets a deleted session in the cached catalog so an ownership refresh cannot resurrect it', async () => {
    await seedDocument({
      revision: 1,
      groups: [],
      orders: {
        '': [{ kind: 'workspace', id: 'w1' }, { kind: 'workspace', id: 'w2' }],
        'workspace:w1': [{ kind: 'session', id: 's1' }],
        'workspace:w2': [{ kind: 'session', id: 's2' }],
      },
    })
    let w1 = ['s1']
    const w2 = ['s2']
    let rows = [{ header: { id: 's1' } }, { header: { id: 's2' } }]
    const persistenceList = vi.fn(async () => rows)
    liveRegistry = {
      list: () => [
        workspaceEntity('w1', w1),
        workspaceEntity('w2', w2),
      ],
    }
    livePersistence = { list: persistenceList }
    const warm = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(warm.statusCode).toBe(200)
    expect(persistenceList).toHaveBeenCalledTimes(1)

    sessionCore.deleteSession.mockImplementation(async () => {
      w1 = []
      rows = rows.filter(row => row.header.id !== 's1')
      return { ok: true, deletedSubagents: [] }
    })
    const deleted = await call(routeOf(SESSION_ROUTE), request('POST', {
      action: 'delete',
      sessionId: 's1',
      token: 'token:s1',
    }, { 'sec-fetch-site': 'same-origin' }))
    expect(deleted.statusCode).toBe(200)
    const deletedBody = JSON.parse(deleted.body) as {
      snapshot: { doc: GroupDocument; ownership: Array<{ workspaceId: string; sessionIds: string[] }> }
    }
    expect(JSON.stringify(deletedBody.snapshot.doc.orders)).not.toContain('"s1"')

    // Official ownership mutation alone must not need another catalog listing.
    emitHostEvent('domain/changed', { domain: 'workspace', table: 'workspaces', key: 'w1', operation: 'put', value: {} })
    const after = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(after.statusCode).toBe(200)
    const snapshot = snapshotOf(after)
    expect(JSON.stringify(snapshot.doc.orders)).not.toContain('"s1"')
    expect(snapshot.doc.orders['workspace:w2']).toEqual([{ kind: 'session', id: 's2' }])
    expect(snapshot.ownership).toEqual([
      { workspaceId: 'w1', sessionIds: [] },
      { workspaceId: 'w2', sessionIds: ['s2'] },
    ])
    expect(persistenceList).toHaveBeenCalledTimes(1)
  })

  it('recovers a pending move intent after a crash before the tree commit', async () => {
    const doc: GroupDocument = {
      revision: 3,
      groups: [{ id: 'g2', name: 'Group B' }],
      orders: {
        '': [
          { kind: 'workspace', id: 'w1' },
          { kind: 'workspace', id: 'w2' },
        ],
        'workspace:w1': [{ kind: 'session', id: 's1' }],
        'workspace:w2': [{ kind: 'group', id: 'g2' }],
      },
    }
    await seedDocument(doc)
    const intentFile = join(home, 'storages', 'dsh-workspace-manager', 'move-intents.json')
    await writeFile(intentFile, JSON.stringify({
      s1: {
        sessionId: 's1',
        targetWorkspaceId: 'w2',
        placement: { parent: { kind: 'group', id: 'g2' }, index: 0 },
        createdAt: 1,
      },
    }), 'utf8')
    liveRegistry = { list: () => [
      workspaceEntity('w1', []),
      workspaceEntity('w2', ['s1']),
    ] }
    livePersistence = { list: async () => [{ header: { id: 's1' } }] }
    const response = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(response.statusCode).toBe(200)
    const snapshot = snapshotOf(response)
    expect(snapshot.doc.revision).toBe(4)
    expect(snapshot.doc.orders['workspace:w1']).toBeUndefined()
    expect(snapshot.doc.orders['workspace:w2']).toEqual([{ kind: 'group', id: 'g2' }])
    expect(snapshot.doc.orders['group:g2']).toEqual([{ kind: 'session', id: 's1' }])
    expect(JSON.parse(await readFile(intentFile, 'utf8'))).toEqual({})
    expect(await storedDocument()).toEqual(snapshot.doc)
  })

  it('discards a stale move intent when the official ownership never reached the target', async () => {
    const doc: GroupDocument = {
      revision: 3,
      groups: [{ id: 'g2', name: 'Group B' }],
      orders: {
        '': [
          { kind: 'workspace', id: 'w1' },
          { kind: 'workspace', id: 'w2' },
        ],
        'workspace:w1': [{ kind: 'session', id: 's1' }],
        'workspace:w2': [{ kind: 'group', id: 'g2' }],
      },
    }
    await seedDocument(doc)
    const intentFile = join(home, 'storages', 'dsh-workspace-manager', 'move-intents.json')
    await writeFile(intentFile, JSON.stringify({
      s1: {
        sessionId: 's1',
        targetWorkspaceId: 'w2',
        placement: { parent: { kind: 'group', id: 'g2' }, index: 0 },
        createdAt: 1,
      },
    }), 'utf8')
    liveRegistry = { list: () => [workspaceEntity('w1', ['s1']), workspaceEntity('w2', [])] }
    livePersistence = { list: async () => [{ header: { id: 's1' } }] }
    const response = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(response.statusCode).toBe(200)
    const snapshot = snapshotOf(response)
    expect(snapshot.doc.revision).toBe(3)
    expect(snapshot.doc.orders['workspace:w1']).toEqual([{ kind: 'session', id: 's1' }])
    expect(JSON.parse(await readFile(intentFile, 'utf8'))).toEqual({})
  })

  it('keeps the intent when the tree commit fails after the official move and recovers it later', async () => {
    await seedDocument(documentWithSessions())
    const directory = join(home, 'storages', 'dsh-workspace-manager')
    sessionCore.moveSession.mockImplementation(async () => {
      await chmod(directory, 0o555)
      return { ok: true, moved: true }
    })
    try {
      const response = await call(routeOf(SESSION_ROUTE), request('POST', {
        action: 'move',
        sessionId: 's1',
        targetWorkspaceId: 'w2',
        targetPlacement: { parent: { kind: 'workspace', id: 'w2' }, index: 0 },
      }, { 'sec-fetch-site': 'same-origin' }))
      expect(response.statusCode).toBe(200)
      const body = JSON.parse(response.body) as {
        snapshot?: unknown
        result: { warnings?: string[] }
      }
      expect(body.snapshot).toBeUndefined()
      expect(body.result.warnings?.[0]).toContain('会话已迁移')
      expect(body.result.warnings?.[0]).toContain('未能保存侧栏中的位置')
      const intents = JSON.parse(await readFile(join(directory, 'move-intents.json'), 'utf8')) as Record<string, unknown>
      expect(intents.s1).toMatchObject({
        sessionId: 's1',
        targetWorkspaceId: 'w2',
        placement: { parent: { kind: 'workspace', id: 'w2' }, index: 0 },
      })
    } finally {
      await chmod(directory, 0o755)
    }
    liveRegistry = { list: () => [
      workspaceEntity('w1', []),
      workspaceEntity('w2', ['s1', 's2']),
    ] }
    livePersistence = { list: async () => [{ header: { id: 's1' } }, { header: { id: 's2' } }] }
    const read = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(read.statusCode).toBe(200)
    const snapshot = snapshotOf(read)
    expect(snapshot.doc.orders['workspace:w2']).toEqual([
      { kind: 'session', id: 's1' },
      { kind: 'session', id: 's2' },
    ])
    expect(snapshot.doc.orders['group:sg']).toBeUndefined()
    expect(JSON.parse(await readFile(join(directory, 'move-intents.json'), 'utf8'))).toEqual({})
  })

  it('does not discard an in-flight move intent when a GET races the official move', async () => {
    await seedDocument(documentWithSessions())
    const ownership = { w1: ['s1'], w2: ['s2'] }
    liveRegistry = { list: () => [
      workspaceEntity('w1', ownership.w1),
      workspaceEntity('w2', ownership.w2),
    ] }
    livePersistence = { list: async () => [{ header: { id: 's1' } }, { header: { id: 's2' } }] }
    let releaseOfficial: (value: { ok: boolean }) => void = () => undefined
    const gate = new Promise<{ ok: boolean }>((resolve) => { releaseOfficial = resolve })
    sessionCore.moveSession.mockImplementation(async () => {
      await gate
      ownership.w1 = []
      ownership.w2 = ['s1', 's2']
      return { ok: true, moved: true }
    })
    const movePromise = call(routeOf(SESSION_ROUTE), request('POST', {
      action: 'move',
      sessionId: 's1',
      targetWorkspaceId: 'w2',
      targetPlacement: { parent: { kind: 'workspace', id: 'w2' }, index: 0 },
    }, { 'sec-fetch-site': 'same-origin' }))
    const intentFile = join(home, 'storages', 'dsh-workspace-manager', 'move-intents.json')
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(intentFile, 'utf8'))).toHaveProperty('s1')
    })
    expect(sessionCore.moveSession).toHaveBeenCalledWith('s1', 'w2')

    const read = await call(routeOf(GROUP_ROUTE), request('GET'))
    expect(read.statusCode).toBe(200)
    expect(snapshotOf(read).doc.revision).toBe(1)
    expect(JSON.parse(await readFile(intentFile, 'utf8'))).toHaveProperty('s1')

    releaseOfficial({ ok: true })
    const moved = await movePromise
    expect(moved.statusCode).toBe(200)
    const snapshot = (JSON.parse(moved.body) as { snapshot: { doc: GroupDocument } }).snapshot
    expect(snapshot.doc.orders['workspace:w2']).toEqual([
      { kind: 'session', id: 's1' },
      { kind: 'session', id: 's2' },
    ])
    expect(JSON.parse(await readFile(intentFile, 'utf8'))).toEqual({})
  })

  it('falls back to the target workspace head when the confirmed parent is not in that workspace', async () => {
    await seedDocument(documentWithSessions())
    sessionCore.moveSession.mockResolvedValue({ ok: true })
    const response = await call(routeOf(SESSION_ROUTE), request('POST', {
      action: 'move',
      sessionId: 's1',
      targetWorkspaceId: 'w2',
      targetPlacement: { parent: { kind: 'group', id: 'sg' }, index: 0 },
    }, { 'sec-fetch-site': 'same-origin' }))
    expect(response.statusCode).toBe(200)
    const body = JSON.parse(response.body) as { result: { warnings?: string[] }; snapshot: { doc: GroupDocument } }
    expect(body.result.warnings?.[0]).toContain('原定位置不可用')
    expect(body.snapshot.doc.orders['workspace:w2']).toEqual([
      { kind: 'session', id: 's1' },
      { kind: 'session', id: 's2' },
    ])
    expect(body.snapshot.doc.orders['group:sg']).toBeUndefined()
  })

  it('rejects a malformed target placement before moving the official session', async () => {
    await seedDocument(documentWithSessions())
    const before = await readFile(file, 'utf8')
    const response = await call(routeOf(SESSION_ROUTE), request('POST', {
      action: 'move',
      sessionId: 's1',
      targetWorkspaceId: 'w2',
      targetPlacement: { parent: { kind: 'workspace', id: '' }, index: 0 },
    }, { 'sec-fetch-site': 'same-origin' }))
    expect(response.statusCode).toBe(400)
    expect(sessionCore.moveSession).not.toHaveBeenCalled()
    expect(await readFile(file, 'utf8')).toBe(before)
  })

  it('does not mutate the stored tree when the Host move fails', async () => {
    await seedDocument(documentWithSessions())
    const before = await readFile(file, 'utf8')
    sessionCore.moveSession.mockRejectedValue(new Error('move refused'))
    const response = await call(routeOf(SESSION_ROUTE), request('POST', {
      action: 'move',
      sessionId: 's1',
      targetWorkspaceId: 'w2',
      targetPlacement: { parent: { kind: 'workspace', id: 'w2' }, index: 0 },
    }, { 'sec-fetch-site': 'same-origin' }))
    expect(response.statusCode).toBe(500)
    expect(JSON.parse(response.body)).toMatchObject({ ok: false })
    expect(await readFile(file, 'utf8')).toBe(before)
    expect(JSON.parse(await readFile(
      join(home, 'storages', 'dsh-workspace-manager', 'move-intents.json'),
      'utf8',
    ))).toEqual({})
  })

  it('reports cleanup failure as a warning after the official move succeeded', async () => {
    await seedDocument(documentWithSessions())
    sessionCore.moveSession.mockResolvedValue({ ok: true })
    const directory = join(home, 'storages', 'dsh-workspace-manager')
    await chmod(directory, 0o555)
    try {
      const response = await call(routeOf(SESSION_ROUTE), request('POST', {
        action: 'move',
        sessionId: 's1',
        targetWorkspaceId: 'w2',
      }, { 'sec-fetch-site': 'same-origin' }))
      expect(response.statusCode).toBe(200)
      const body = JSON.parse(response.body)
      expect(body.ok).toBe(true)
      expect(body.result.warnings).toEqual([
        expect.stringContaining('未能保存侧栏中的位置'),
      ])
    } finally {
      await chmod(directory, 0o755)
    }
  })
})

describe('disclosure preference route', () => {
  const sameOrigin = { 'sec-fetch-site': 'same-origin' }

  it('reads a fresh version-zero empty map and answers matching conditional GET with 304', async () => {
    const first = await call(routeOf(EXPANSION_ROUTE), request('GET'))
    expect(first.statusCode).toBe(200)
    expect(JSON.parse(first.body)).toEqual({ version: 0, expansion: {} })
    const etag = first.headers.etag ?? ''
    expect(etag).toBe('"dsm-exp-0"')
    expect(first.headers['cache-control']).toBe('no-store')
    expect(await storedExpansion().catch(() => undefined)).toBeUndefined()

    const unchanged = await call(routeOf(EXPANSION_ROUTE), request('GET', undefined, {
      'if-none-match': etag,
    }))
    expect(unchanged.statusCode).toBe(304)
    expect(unchanged.body).toBe('')
    expect(unchanged.headers.etag).toBe(etag)
    expect(unchanged.headers['cache-control']).toBe('no-store')

    const head = await call(routeOf(EXPANSION_ROUTE), request('HEAD'))
    expect(head.statusCode).toBe(200)
    expect(head.body).toBe('')
    expect(head.headers.etag).toBe(etag)
  })

  it('replaces the whole map in last-write order and advances version and ETag', async () => {
    const first = await call(routeOf(EXPANSION_ROUTE), request('POST', {
      expansion: { 'ws:w1': false, 'g:work': true },
    }, sameOrigin))
    expect(first.statusCode).toBe(200)
    expect(JSON.parse(first.body)).toEqual({
      version: 1,
      expansion: { 'g:work': true, 'ws:w1': false },
    })
    const firstEtag = first.headers.etag ?? ''
    expect(firstEtag).toBe('"dsm-exp-1"')
    expect(await storedExpansion()).toEqual({
      version: 1,
      expansion: { 'g:work': true, 'ws:w1': false },
    })

    const second = await call(routeOf(EXPANSION_ROUTE), request('POST', {
      expansion: { 'g:only': false },
    }, sameOrigin))
    expect(second.statusCode).toBe(200)
    expect(JSON.parse(second.body)).toEqual({ version: 2, expansion: { 'g:only': false } })
    expect(second.headers.etag).toBe('"dsm-exp-2"')
    expect(await storedExpansion()).toEqual({ version: 2, expansion: { 'g:only': false } })

    const stale = await call(routeOf(EXPANSION_ROUTE), request('GET', undefined, {
      'if-none-match': firstEtag,
    }))
    expect(stale.statusCode).toBe(200)
    expect(stale.headers.etag).toBe('"dsm-exp-2"')
    expect(JSON.parse(stale.body)).toEqual({ version: 2, expansion: { 'g:only': false } })
  })

  it('refuses cross-origin, unsupported and malformed writes without advancing or overwriting', async () => {
    const valid = await call(routeOf(EXPANSION_ROUTE), request('POST', {
      expansion: { 'g:keep': true },
    }, sameOrigin))
    expect(valid.statusCode).toBe(200)
    const before = await readFile(expansionPath(), 'utf8')
    const route = routeOf(EXPANSION_ROUTE)

    const crossOrigin = await call(route, request('POST', {
      expansion: { 'g:keep': false },
    }, { origin: 'http://evil.invalid' }))
    expect(crossOrigin.statusCode).toBe(403)
    expect((await call(route, request('PUT'))).statusCode).toBe(405)
    expect((await call(route, request('DELETE'))).statusCode).toBe(405)
    const invalidBodies: unknown[] = [
      {},
      [],
      { expansion: [] },
      { expansion: { 'g:keep': false, 'ws:w1': 'false' } },
      { expansion: { 'other:key': true } },
      { expansion: Object.fromEntries(Array.from(
        { length: MAX_EXPANSION_ENTRIES + 1 },
        (_, index) => [`g:${String(index)}`, true],
      )) },
    ]
    for (const body of invalidBodies) {
      const response = await call(route, request('POST', body, sameOrigin))
      expect(response.statusCode).toBe(400)
    }
    const invalidJson = await call(route, request('POST', '{not json', sameOrigin))
    expect(invalidJson.statusCode).toBe(400)
    expect(await readFile(expansionPath(), 'utf8')).toBe(before)
    expect(JSON.parse((await call(route, request('GET'))).body)).toEqual({
      version: 1,
      expansion: { 'g:keep': true },
    })
  })

  it('loads an existing valid persisted snapshot from disk', async () => {
    await mkdir(join(home, 'storages', 'dsh-workspace-manager'), { recursive: true })
    await writeFile(expansionPath(), JSON.stringify({
      version: 4,
      expansion: { 'ws:w2': true, 'g:work': false },
    }), 'utf8')
    const response = await call(routeOf(EXPANSION_ROUTE), request('GET'))
    expect(response.statusCode).toBe(200)
    expect(response.headers.etag).toBe('"dsm-exp-4"')
    expect(JSON.parse(response.body)).toEqual({
      version: 4,
      expansion: { 'g:work': false, 'ws:w2': true },
    })
  })

  it('fails closed on malformed persisted preferences without overwriting them', async () => {
    await mkdir(join(home, 'storages', 'dsh-workspace-manager'), { recursive: true })
    const invalid = JSON.stringify({ version: 2, expansion: { 'ws:w1': 'yes' } })
    await writeFile(expansionPath(), invalid, 'utf8')
    const route = routeOf(EXPANSION_ROUTE)
    const get = await call(route, request('GET'))
    expect(get.statusCode).toBe(500)
    const post = await call(route, request('POST', {
      expansion: { 'ws:w1': true },
    }, sameOrigin))
    expect(post.statusCode).toBe(500)
    expect(await readFile(expansionPath(), 'utf8')).toBe(invalid)
  })

  it('serializes concurrent whole-map writes so both receive distinct accepted versions', async () => {
    const route = routeOf(EXPANSION_ROUTE)
    const [first, second] = await Promise.all([
      call(route, request('POST', { expansion: { 'g:a': true } }, sameOrigin)),
      call(route, request('POST', { expansion: { 'g:b': false } }, sameOrigin)),
    ])
    const bodies = [first, second].map(response => JSON.parse(response.body) as ExpansionSnapshot)
    expect(first.statusCode).toBe(200)
    expect(second.statusCode).toBe(200)
    expect(bodies.map(body => body.version).sort((a, b) => a - b)).toEqual([1, 2])
    const winner = bodies.find(body => body.version === 2)
    expect([{ 'g:a': true }, { 'g:b': false }]).toContainEqual(winner?.expansion)
    expect(await storedExpansion()).toEqual(winner)
  })
})
