import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { DirectoryFlowOwnerProps } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { GroupedBrowser } from '../src/client/Browser.tsx'
import type { OrganizeBrowserProps, Services } from '../src/client/contract.ts'
import { sessionDeleteBody } from '../src/client/dialogs.tsx'
import { withDetail } from '../src/client/feedback.ts'
import { EXPANSION_STORAGE_KEY } from '../src/client/groups.ts'
import { messagesFrom } from '../src/client/i18n.ts'
import type { SessionStatusSnapshot, SessionStatusView } from '../src/client/select.ts'
import { STYLES } from '../src/client/styles.ts'
import { messages, translate } from './i18n.ts'
import {
  EXPANSION_ROUTE,
  GROUP_ROUTE,
  emptyGroupDocument,
  type ExpansionSnapshot,
  type ExpansionState,
  type ExpansionWriteRequest,
  type GroupDocument,
  type GroupsSnapshot,
  type GroupsWriteRequest,
  type WorkspaceOwnership,
} from '../src/shared/contract.ts'

function sid(value: string): SessionId {
  return value as SessionId
}

const zhMessages = messagesFrom(translate('zh'))

function row(value: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: sid(value),
    title: value,
    displayTitle: value,
    running: false,
    blank: false,
    updatedAt: 0,
    retainedBy: {},
    ...overrides,
  } as SessionSummary
}

function workspace(id: string, title: string, sessionIds: string[]): WorkspaceView {
  return {
    workspaceId: id,
    path: `/tmp/${id}`,
    title,
    sessionIds: sessionIds.map(sid),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as unknown as WorkspaceView
}

interface MountInput {
  locale?: 'en' | 'zh'
  doc: GroupDocument
  workspaces: WorkspaceView[]
  rows: SessionSummary[]
  pinned?: string[]
  archived?: string[]
  openInApps?: string[]
  statuses?: SessionStatusSnapshot
  failGroupSaves?: boolean
  /** Return a structurally invalid tree document from the Host load. */
  invalidGroupDocument?: boolean
  /** Override Host-authoritative ownership; defaults to the workspace snapshot lists. */
  ownership?: WorkspaceOwnership[]
  /** Return one 409 conflict snapshot on the next POST instead of saving it. */
  conflictOnPost?: GroupsSnapshot
  /** Hold every POST until releasePost(), to queue later writes while one is in flight. */
  holdPosts?: boolean
  /** Initial Host-owned disclosure snapshot; omitted means a fresh version-zero Host. */
  hostExpansion?: ExpansionSnapshot
  services?: Partial<Services>
}

function mount(input: MountInput) {
  const posts: GroupDocument[] = []
  const expectedRevisions: number[] = []
  const openPosts: Array<{ app: string; path: string }> = []
  let expansionVersion = input.hostExpansion?.version ?? 0
  let expansionMap: ExpansionState = { ...(input.hostExpansion?.expansion ?? {}) }
  const expansionPosts: ExpansionState[] = []
  let currentDoc: GroupDocument = input.doc
  let currentRevision = input.doc.revision
  let conflictOnPost = input.conflictOnPost
  const postGates: Array<() => void> = []
  const explicitOwnership = input.ownership
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/open-in-app/apps') {
      return { ok: true, status: 200, text: async () => '', json: async () => ({ apps: input.openInApps ?? [] }) }
    }
    if (url === '/open-in-app/open') {
      openPosts.push(JSON.parse(String(init?.body)) as { app: string; path: string })
      return { ok: true, status: 200, text: async () => '', json: async () => ({}) }
    }
    if (url === EXPANSION_ROUTE) {
      const etag = `"exp-${String(expansionVersion)}"`
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as ExpansionWriteRequest
        expansionPosts.push(body.expansion)
        expansionMap = { ...body.expansion }
        expansionVersion += 1
        return {
          ok: true,
          status: 200,
          headers: new Headers({ etag: `"exp-${String(expansionVersion)}"` }),
          text: async () => '',
          json: async () => ({ version: expansionVersion, expansion: expansionMap }),
        }
      }
      const headers = (init?.headers ?? {}) as Record<string, string>
      if (headers['if-none-match'] === etag) {
        return { ok: false, status: 304, headers: new Headers({ etag }), text: async () => '', json: async () => undefined }
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ etag }),
        text: async () => '',
        json: async () => ({ version: expansionVersion, expansion: expansionMap }),
      }
    }
    if (url !== GROUP_ROUTE) throw new Error(`unexpected URL: ${url}`)
    if (input.invalidGroupDocument === true && init?.method !== 'POST') {
      return { ok: true, status: 200, text: async () => '', json: async () => ({ unexpected: true }) }
    }
    if (init?.method === 'POST') {
      if (input.failGroupSaves === true) {
        return { ok: false, status: 500, text: async () => 'save failed', json: async () => ({}) }
      }
      const body = JSON.parse(String(init.body)) as GroupsWriteRequest
      posts.push(body.doc)
      expectedRevisions.push(body.expectedRevision)
      if (input.holdPosts === true) {
        await new Promise<void>((resolve) => { postGates.push(resolve) })
      }
      if (conflictOnPost !== undefined) {
        const snapshot = conflictOnPost
        conflictOnPost = undefined
        return {
          ok: false,
          status: 409,
          text: async () => '',
          json: async () => ({
            error: { code: 'revision-conflict', message: 'group document revision conflict' },
            snapshot,
          }),
        }
      }
      if (body.expectedRevision !== currentRevision) {
        const snapshotOwnership = ownershipOf()
        return {
          ok: false,
          status: 409,
          text: async () => '',
          json: async () => ({
            error: { code: 'revision-conflict', message: 'group document revision conflict' },
            snapshot: { doc: currentDoc, ownership: snapshotOwnership },
          }),
        }
      }
      currentRevision += 1
      currentDoc = { ...body.doc, revision: currentRevision }
      const snapshotOwnership = ownershipOf()
      return {
        ok: true,
        status: 200,
        text: async () => '',
        json: async () => ({ doc: currentDoc, ownership: snapshotOwnership }),
      }
    }
    const snapshotOwnership = ownershipOf()
    return {
      ok: true,
      status: 200,
      text: async () => '',
      json: async () => ({ doc: currentDoc, ownership: snapshotOwnership }),
    }
  })
  vi.stubGlobal('fetch', fetchMock)

  let sessionList = {
    ids: input.rows.map(entry => entry.id),
    byId: Object.fromEntries(input.rows.map(entry => [entry.id, entry])),
    projectionsBySession: {},
    phase: 'ready',
  } as unknown as SessionListState
  const workspaceSnapshot = {
    items: input.workspaces,
    archivedSessionIds: (input.archived ?? []).map(sid),
    pinnedSessionIds: (input.pinned ?? []).map(sid),
    state: 'idle',
    phase: 'ready',
    error: null,
  }
  function ownershipOf(): WorkspaceOwnership[] {
    return explicitOwnership ?? workspaceSnapshot.items.map(workspace => ({
      workspaceId: String(workspace.workspaceId),
      sessionIds: workspace.sessionIds.map(String),
    }))
  }
  const noop = vi.fn(async () => undefined)
  const services = {
    openSession: vi.fn(),
    startSession: vi.fn(),
    renameWorkspace: noop,
    renameSession: noop,
    deleteWorkspace: noop,
    createWorkspace: vi.fn(async () => input.workspaces[0]!),
    directoryFlowAvailable: () => true,
    closeSessionMenu: vi.fn(),
    sessionMenuOn: () => null,
    subscribeSessionMenu: () => () => undefined,
    deletePreview: vi.fn(async () => ({
      token: 't',
      sessionId: 's',
      title: '',
      descendantIds: [],
      descendantCount: 0,
    })),
    deleteSession: vi.fn(async () => ({})),
    moveSession: vi.fn(async () => ({})),
    resolveSessionMenu: vi.fn(() => undefined),
    openInAppLabel: vi.fn((appId: string) => appId),
    ...input.services,
  } as unknown as Services
  const directoryFlow: { current: DirectoryFlowOwnerProps | undefined } = { current: undefined }
  const renderFactorySlot = vi.fn((name: string, flow: DirectoryFlowOwnerProps) => {
    if (name !== 'directory.browser') return null
    directoryFlow.current = flow
    if (!flow.open) return null
    return (
      <div data-directory-flow="">
        <button type="button" data-flow-pick="" onClick={() => flow.onPicked('/tmp/new-workspace')}>Pick</button>
        <button type="button" data-flow-cancel="" onClick={() => flow.onCancel()}>Cancel</button>
        <button type="button" data-flow-error="" onClick={() => flow.onError('listing failed')}>Error</button>
      </div>
    )
  })
  const bindScrollerRef = vi.fn()
  const props = {
    wide: true,
    expandSidebar: vi.fn(),
    services,
    renderFactorySlot: renderFactorySlot as unknown as OrganizeBrowserProps['renderFactorySlot'],
    t: translate(input.locale),
    useSectionScroller: () => ({ bindScrollerRef }),
    useWorkspaces: (selector: (value: unknown) => unknown) => selector(workspaceSnapshot),
    useSessions: (selector: (value: unknown) => unknown) => selector(sessionList),
    useSessionStatus: (selector: (value: unknown) => unknown) => selector(input.statuses ?? new Map()),
    usePanelInfo: (selector: (value: unknown) => unknown) => selector({ activePanelId: null }),
    useSessionAccess: () => true,
  } as unknown as OrganizeBrowserProps
  const view = render(<GroupedBrowser {...props} />)
  return {
    view,
    posts,
    expectedRevisions,
    fetchMock,
    expansionPosts,
    services,
    openPosts,
    bindScrollerRef,
    directoryFlow,
    workspaceSnapshot,
    setSessions: (rows: SessionSummary[]) => {
      sessionList = {
        ...sessionList,
        ids: rows.map(entry => entry.id),
        byId: Object.fromEntries(rows.map(entry => [entry.id, entry])),
      }
    },
    releasePost: () => { postGates.shift()?.() },
    setRemoteExpansion: (next: ExpansionState) => {
      expansionVersion += 1
      expansionMap = { ...next }
    },
    rerender: () => view.rerender(<GroupedBrowser {...props} />),
  }
}

function rowKeys(container: HTMLElement): string[] {
  return [...container.querySelectorAll('[data-row-key]')].map(element => element.getAttribute('data-row-key') ?? '')
}

function openSubmenuFor(item: HTMLElement): HTMLElement {
  const submenu = item.closest('.dsm-menu')?.querySelector(':scope > .dsm-submenu')
  if (!(submenu instanceof HTMLElement)) throw new Error('expected the menu item to own an open submenu')
  return submenu
}

function dialogFacts(dialog: HTMLElement): Record<string, { label: string; value: string }> {
  return Object.fromEntries([...dialog.querySelectorAll<HTMLElement>('[data-dialog-fact]')].map((fact) => {
    const id = fact.getAttribute('data-dialog-fact') ?? ''
    return [id, {
      label: fact.querySelector('dt')?.textContent ?? '',
      value: fact.querySelector('dd')?.textContent ?? '',
    }]
  }))
}

function dragData(): DataTransfer {
  return {
    effectAllowed: 'none',
    dropEffect: 'none',
    setData: () => undefined,
    getData: () => '',
    clearData: () => undefined,
    setDragImage: () => undefined,
    items: [] as unknown as DataTransferItemList,
    types: [] as string[],
    files: [] as unknown as FileList,
  } as DataTransfer
}

function rowHeight(element: Element, height = 32): void {
  Object.defineProperty(element, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 320,
      bottom: height,
      width: 320,
      height,
      toJSON: () => ({}),
    }),
  })
}

function dragEvent(type: string, dataTransfer: DataTransfer, clientY = 0): Event {
  const event = new window.Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer })
  Object.defineProperty(event, 'clientY', { value: clientY })
  return event
}

function resolveMenu(
  views: Array<{ id: string; label: string; icon?: { key: string; src?: string }; separatorBefore?: boolean; danger?: boolean; disabled?: boolean }>,
) {
  return {
    source: { getSnapshot: () => views, subscribe: () => () => undefined },
    ready: Promise.resolve(),
    select: vi.fn(),
    dispose: vi.fn(),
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
  localStorage.setItem(EXPANSION_STORAGE_KEY, JSON.stringify({ 'ws:w1': true, 'ws:w2': true }))
})

afterEach(() => {
  cleanup()
  stored.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function richDocument(): GroupDocument {
  return {
    revision: 1,
    groups: [
      { id: 'g-work', name: 'Work' },
      { id: 'g-child', name: 'Client' },
      { id: 'sg', name: 'Session group' },
      { id: 'sg-child', name: 'Nested' },
    ],
    orders: {
      '': [
        { kind: 'group', id: 'g-work' },
        { kind: 'workspace', id: 'w1' },
        { kind: 'session', id: 'u1' },
      ],
      'group:g-work': [
        { kind: 'group', id: 'g-child' },
        { kind: 'workspace', id: 'w2' },
      ],
      'group:g-child': [{ kind: 'workspace', id: 'w3' }],
      'workspace:w1': [
        { kind: 'group', id: 'sg' },
        { kind: 'session', id: 's2' },
      ],
      'group:sg': [
        { kind: 'group', id: 'sg-child' },
        { kind: 'session', id: 's1' },
      ],
      'group:sg-child': [{ kind: 'session', id: 's3' }],
    },
  }
}

function richInput(overrides: Partial<MountInput> = {}): MountInput {
  const statuses: SessionStatusSnapshot = new Map<SessionId, SessionStatusView>([
    [sid('s2'), { running: true, pendingInteraction: undefined, completionUnread: false }],
  ])
  return {
    doc: richDocument(),
    workspaces: [
      workspace('w1', 'Alpha', ['blank', 's1', 's2', 's3']),
      workspace('w2', 'Beta', []),
      workspace('w3', 'Gamma', []),
    ],
    rows: [
      row('blank', { blank: true, title: '', retainedBy: { mainView: 1 } as SessionSummary['retainedBy'] }),
      row('s1', { title: 'Inside nested' }),
      row('s2', { title: 'Root session' }),
      row('s3', { title: 'Deep session' }),
      row('u1', { title: 'Loose session' }),
    ],
    pinned: ['s2'],
    archived: ['s1'],
    statuses,
    ...overrides,
  }
}

describe('group document load failure', () => {
  it('shows the load error and never overwrites an invalid Host document', async () => {
    const { fetchMock } = mount({
      ...richInput(),
      invalidGroupDocument: true,
    })
    await screen.findByText(new RegExp(messages.loadFailed))
    const posts = () => fetchMock.mock.calls.filter(([url, init]) => (
      url === GROUP_ROUTE && (init as RequestInit | undefined)?.method === 'POST'
    ))
    await waitFor(() => expect(posts()).toHaveLength(0))
  })
})

describe('Host-synchronized disclosure preferences', () => {
  it('keeps non-active workspaces open by default across a new-session switch and honors explicit collapse', async () => {
    localStorage.setItem(EXPANSION_STORAGE_KEY, '{}')
    const s1 = row('s1', { title: 'Alpha session', retainedBy: { mainView: 1 } as SessionSummary['retainedBy'] })
    const s2 = row('s2', { title: 'Beta session' })
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      orders: {
        '': [
          { kind: 'workspace', id: 'w1' },
          { kind: 'workspace', id: 'w2' },
          { kind: 'workspace', id: 'w3' },
        ],
        'workspace:w1': [{ kind: 'session', id: 's1' }],
        'workspace:w2': [{ kind: 'session', id: 's2' }],
      },
    }
    const { view, posts, rerender, setSessions, expansionPosts, services } = mount({
      doc,
      workspaces: [
        workspace('w1', 'Alpha', ['s1']),
        workspace('w2', 'Beta', ['s2']),
        workspace('w3', 'Gamma', []),
      ],
      rows: [s1, s2],
      hostExpansion: { version: 1, expansion: { 'ws:w3': false } },
    })
    const workspaceRow = (id: string): HTMLElement =>
      view.container.querySelector(`[data-row-key="workspace:${id}"]`) as HTMLElement
    await screen.findByText('Alpha session')
    await screen.findByText('Beta session')
    await waitFor(() => expect(workspaceRow('w3').getAttribute('aria-expanded')).toBe('false'))
    expect(workspaceRow('w1').getAttribute('aria-expanded')).toBe('true')
    expect(workspaceRow('w2').getAttribute('aria-expanded')).toBe('true')
    expect(view.container.querySelector('[data-row-key="session:s1"]')).toBeTruthy()
    expect(view.container.querySelector('[data-row-key="session:s2"]')).toBeTruthy()
    expect(JSON.parse(localStorage.getItem(EXPANSION_STORAGE_KEY) ?? '{}')).toEqual({ 'ws:w3': false })

    fireEvent.click(within(workspaceRow('w2')).getByLabelText(messages.newSession))
    expect(services.startSession).toHaveBeenCalledWith('w2')
    expect(workspaceRow('w1').getAttribute('aria-expanded')).toBe('true')
    expect(workspaceRow('w2').getAttribute('aria-expanded')).toBe('true')

    setSessions([
      { ...s1, retainedBy: {} },
      { ...s2, retainedBy: { mainView: 1 } as SessionSummary['retainedBy'] },
    ])
    rerender()
    await waitFor(() => expect(workspaceRow('w1').querySelector('[data-icon="folder-open"]')).toBeTruthy())
    expect(workspaceRow('w1').getAttribute('aria-expanded')).toBe('true')
    expect(workspaceRow('w1').querySelector('[data-node-icon="workspace"]')?.classList.contains('active')).toBe(false)
    expect(workspaceRow('w2').getAttribute('aria-expanded')).toBe('true')
    expect(workspaceRow('w2').querySelector('[data-node-icon="workspace"]')?.classList.contains('active')).toBe(true)
    expect(view.container.querySelector('[data-row-key="session:s1"]')).toBeTruthy()
    expect(view.container.querySelector('[data-row-key="session:s2"]')).toBeTruthy()
    expect(workspaceRow('w3').getAttribute('aria-expanded')).toBe('false')
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(expansionPosts).toEqual([])
    expect(posts).toEqual([])
    expect(JSON.parse(localStorage.getItem(EXPANSION_STORAGE_KEY) ?? '{}')).toEqual({ 'ws:w3': false })
  })

  it('applies a remote whole map without echoing it back and keeps preferences for nodes not seen yet', async () => {
    const { view, expansionPosts } = mount({
      ...richInput(),
      hostExpansion: {
        version: 4,
        expansion: { 'g:g-work': false, 'ws:w2': true, 'g:future': false },
      },
    })
    await screen.findByText('Work')
    await waitFor(() => expect(
      view.container.querySelector('[data-row-key="group:g-work"]')?.getAttribute('aria-expanded'),
    ).toBe('false'))
    expect(view.container.querySelector('[data-row-key="group:g-child"]')).toBeNull()
    expect(JSON.parse(localStorage.getItem(EXPANSION_STORAGE_KEY) ?? '{}')).toEqual({
      'g:future': false,
      'g:g-work': false,
      'ws:w2': true,
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(expansionPosts).toEqual([])
  })

  it('publishes an explicit local collapse as a whole-map update', async () => {
    const hostExpansion = { 'ws:w1': true, 'ws:w2': true }
    const { view, expansionPosts } = mount({
      ...richInput(),
      hostExpansion: { version: 1, expansion: hostExpansion },
    })
    await screen.findByText('Work')
    const workRow = view.container.querySelector('[data-row-key="group:g-work"]') as HTMLElement
    expect(workRow.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(workRow)
    expect(workRow.getAttribute('aria-expanded')).toBe('false')
    await waitFor(() => expect(expansionPosts).toHaveLength(1))
    expect(expansionPosts[0]).toEqual({
      ...hostExpansion,
      'g:g-work': false,
    })
    expect(JSON.parse(localStorage.getItem(EXPANSION_STORAGE_KEY) ?? '{}')).toEqual({
      ...hostExpansion,
      'g:g-work': false,
    })
  })

  it('keeps pruning a removed node preference if a stale copy arrives later from another client', async () => {
    const mounted = mount({
      ...richInput(),
      hostExpansion: { version: 1, expansion: { 'ws:w3': true } },
    })
    const { view, workspaceSnapshot, expansionPosts, rerender } = mounted
    await screen.findByText('Work')
    await waitFor(() => expect(JSON.parse(localStorage.getItem(EXPANSION_STORAGE_KEY) ?? '{}')).toEqual({
      'ws:w3': true,
    }))

    workspaceSnapshot.items = workspaceSnapshot.items.filter(workspace => String(workspace.workspaceId) !== 'w3')
    rerender()
    await waitFor(() => expect(expansionPosts).toEqual([{}]))
    expect(JSON.parse(localStorage.getItem(EXPANSION_STORAGE_KEY) ?? '{}')).toEqual({})
    expect(view.container.querySelector('[data-row-key="workspace:w3"]')).toBeNull()

    mounted.setRemoteExpansion({ 'ws:w3': true })
    document.dispatchEvent(new Event('visibilitychange'))
    await waitFor(() => expect(expansionPosts).toEqual([{}, {}]))
    expect(JSON.parse(localStorage.getItem(EXPANSION_STORAGE_KEY) ?? '{}')).toEqual({})
  })

  it('does not prune a still-live group preference when the optimistic tree delete fails', async () => {
    const { view, expansionPosts } = mount({
      ...richInput(),
      hostExpansion: { version: 1, expansion: { 'g:g-child': false } },
      failGroupSaves: true,
    })
    await screen.findByText('Client')
    await waitFor(() => expect(JSON.parse(localStorage.getItem(EXPANSION_STORAGE_KEY) ?? '{}')).toEqual({
      'g:g-child': false,
    }))
    const groupRow = view.container.querySelector('[data-row-key="group:g-child"]') as HTMLElement
    fireEvent.click(within(groupRow).getByLabelText(messages.groupMenu))
    fireEvent.click(await screen.findByRole('menuitem', { name: messages.deleteGroup }))
    const dialog = await screen.findByRole('dialog', { name: messages.deleteGroup })
    fireEvent.click(within(dialog).getByRole('button', { name: messages.deleteGroupAction }))
    await screen.findByLabelText(messages.retrySave)

    await new Promise(resolve => setTimeout(resolve, 30))
    expect(expansionPosts).toEqual([])
    expect(JSON.parse(localStorage.getItem(EXPANSION_STORAGE_KEY) ?? '{}')).toEqual({
      'g:g-child': false,
    })
  })
})

describe('Host-authoritative ownership and revision conflicts', () => {
  it('keeps a Host-owned session in its workspace when the filtered snapshot omits it', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      orders: {
        '': [{ kind: 'workspace', id: 'w1' }],
        'workspace:w1': [{ kind: 'session', id: 's1' }],
      },
    }
    const { view, posts } = mount({
      doc,
      // The runtime-filtered WorkspaceView can temporarily hide a durable member.
      workspaces: [workspace('w1', 'Alpha', [])],
      rows: [row('s1', { title: 'Durable member' })],
      ownership: [{ workspaceId: 'w1', sessionIds: ['s1'] }],
    })
    expect(await screen.findByText('Durable member')).toBeTruthy()
    await waitFor(() => expect(posts).toEqual([]))
    expect(rowKeys(view.container)).toEqual(['workspace:w1', 'session:s1'])
  })

  it('reloads the canonical Host snapshot and shows a notice on a revision conflict', async () => {
    const conflict: GroupsSnapshot = {
      doc: {
        revision: 7,
        groups: [{ id: 'remote', name: 'Remote change' }],
        orders: { '': [{ kind: 'group', id: 'remote' }] },
      },
      ownership: [],
    }
    const { view, posts, expectedRevisions } = mount({
      doc: { ...emptyGroupDocument(), revision: 3 },
      workspaces: [],
      rows: [],
      conflictOnPost: conflict,
    })
    await waitFor(() => expect(posts).toEqual([]))
    fireEvent.click(screen.getByLabelText(messages.viewOptions))
    fireEvent.click(await screen.findByRole('menuitem', { name: messages.newWorkspaceGroup }))
    const dialog = await screen.findByRole('dialog', { name: messages.newWorkspaceGroup })
    fireEvent.change(within(dialog).getByLabelText(messages.nameGroup), { target: { value: 'Local change' } })
    fireEvent.click(within(dialog).getByRole('button', { name: messages.ok }))
    await waitFor(() => expect(posts).toHaveLength(1))
    expect(expectedRevisions).toEqual([3])
    expect((await screen.findByRole('alert')).textContent).toContain(messages.saveConflict)
    expect(await screen.findByText('Remote change')).toBeTruthy()
    expect(screen.queryByText('Local change')).toBeNull()
    expect(view.container.querySelector('[role="dialog"]')).toBeNull()
    expect(posts).toHaveLength(1)
  })

  it('cancels later queued writes and reloads the snapshot when an earlier save conflicts', async () => {
    const conflict: GroupsSnapshot = {
      doc: {
        revision: 7,
        groups: [{ id: 'remote', name: 'Remote change' }],
        orders: { '': [{ kind: 'group', id: 'remote' }] },
      },
      ownership: [],
    }
    const { view, posts, expectedRevisions, releasePost } = mount({
      doc: { ...emptyGroupDocument(), revision: 3 },
      workspaces: [],
      rows: [],
      conflictOnPost: conflict,
      holdPosts: true,
    })
    await waitFor(() => expect(posts).toEqual([]))
    const createGroup = async (name: string): Promise<void> => {
      fireEvent.click(screen.getByLabelText(messages.viewOptions))
      fireEvent.click(await screen.findByRole('menuitem', { name: messages.newWorkspaceGroup }))
      fireEvent.change(await screen.findByLabelText(messages.nameGroup), { target: { value: name } })
      fireEvent.click(screen.getByRole('button', { name: messages.ok }))
    }
    await createGroup('First local')
    await waitFor(() => expect(posts).toHaveLength(1))
    await createGroup('Second local')
    expect(posts).toHaveLength(1)
    expect(expectedRevisions).toEqual([3])

    releasePost()
    expect((await screen.findByRole('alert')).textContent).toContain(messages.saveConflict)
    expect(await screen.findByText('Remote change')).toBeTruthy()
    expect(screen.queryByText('First local')).toBeNull()
    expect(screen.queryByText('Second local')).toBeNull()
    expect(posts).toHaveLength(1)
    expect(expectedRevisions).toEqual([3])
    expect(view.container.querySelector('[role="dialog"]')).toBeNull()
  })
})

describe('unified tree rendering', () => {
  it('renders generic groups in both roles, workspaces, sessions, blank placeholder and unowned leaf', async () => {
    const { view, posts } = mount(richInput())
    await screen.findByText('Work')
    expect(posts).toEqual([])
    expect(rowKeys(view.container)).toEqual([
      'group:g-work',
      'group:g-child',
      'workspace:w3',
      'workspace:w2',
      'workspace:w1',
      'session:blank',
      'group:sg',
      'group:sg-child',
      'session:s3',
      'session:s1',
      'session:s2',
      'session:u1',
    ])

    // Both group roles share the Lucide package / package-open pair and swap it on collapse.
    const workRow = view.container.querySelector('[data-row-key="group:g-work"]') as HTMLElement
    const workSlot = workRow.querySelector('[data-node-icon="group"]') as HTMLElement
    expect(workSlot.querySelector('.lucide-package-open')).toBeTruthy()
    const sessionGroupRow = view.container.querySelector('[data-row-key="group:sg"]') as HTMLElement
    expect(sessionGroupRow.querySelector('[data-node-icon="group"] .lucide-package-open')).toBeTruthy()
    fireEvent.click(workRow)
    expect(workRow.getAttribute('aria-expanded')).toBe('false')
    expect(workRow.querySelector('[data-node-icon="group"] .lucide-package')).toBeTruthy()
    expect(view.container.querySelector('[data-row-key="group:g-child"]')).toBeNull()
    fireEvent.click(workRow)
    expect(workRow.querySelector('[data-node-icon="group"] .lucide-package-open')).toBeTruthy()
    fireEvent.click(sessionGroupRow)
    expect(sessionGroupRow.querySelector('[data-node-icon="group"] .lucide-package')).toBeTruthy()
    fireEvent.click(sessionGroupRow)

    // Workspace default folder open/close pair, default expansion and active color.
    const workspaceRow = view.container.querySelector('[data-row-key="workspace:w1"]') as HTMLElement
    const workspaceSlot = workspaceRow.querySelector('[data-node-icon="workspace"]') as HTMLElement
    expect(workspaceSlot.classList.contains('active')).toBe(true)
    expect(workspaceSlot.querySelector('[data-icon="folder-open"]')).toBeTruthy()
    const gammaRow = view.container.querySelector('[data-row-key="workspace:w3"]') as HTMLElement
    expect(gammaRow.querySelector('[data-node-icon="workspace"] [data-icon="folder-open"]')).toBeTruthy()
    fireEvent.click(gammaRow)
    expect(gammaRow.querySelector('[data-node-icon="workspace"] [data-icon="folder-close"]')).toBeTruthy()

    // Blank placeholder is fixed first in its workspace, not draggable, no actions.
    const blankRow = view.container.querySelector('[data-row-key="session:blank"]') as HTMLElement
    expect(within(blankRow).getByText(messages.blankSession)).toBeTruthy()
    expect(blankRow.getAttribute('draggable')).toBe('false')
    expect(blankRow.querySelector('.dwo-actions')).toBeNull()
    expect(blankRow.querySelector('.dwo-time')).toBeNull()
    expect(blankRow.querySelector('.dwo-slot .lucide-message-square')).toBeTruthy()
    expect(blankRow.querySelector('[data-state-dot]')).toBeNull()

    // Session status uses default dot derivation; no category icon or archive/pin UI.
    const s2Row = view.container.querySelector('[data-row-key="session:s2"]') as HTMLElement
    expect(s2Row.querySelector('.dwo-slot [data-state-dot="ongoing"]')).toBeTruthy()
    expect(s2Row.querySelector('.dwo-slot .lucide-message-square')).toBeNull()
    expect(s2Row.classList.contains('archived')).toBe(false)
    expect(view.container.querySelector('.dwo-pin')).toBeNull()
    const s1Row = view.container.querySelector('[data-row-key="session:s1"]') as HTMLElement
    expect(s1Row.querySelector('[data-state-dot]')).toBeNull()
    expect(s1Row.querySelector('.dwo-slot .lucide-message-square')).toBeTruthy()
    expect(s1Row.classList.contains('archived')).toBe(false)

    // Unowned session carries a root-level identity marker; owned rows do not.
    const unownedRow = view.container.querySelector('[data-row-key="session:u1"]') as HTMLElement
    expect(unownedRow.querySelector('[data-unowned-tag]')?.textContent).toBe(messages.unassigned)
    expect(s2Row.querySelector('[data-unowned-tag]')).toBeNull()
    expect(screen.queryByText(/Ungrouped workspaces|未分组的工作区/)).toBeNull()
    expect(screen.queryByText(/Unassigned sessions|未归属会话/)).toBeNull()
    expect(view.container.querySelector('.dwo-count')).toBeNull()
    expect(view.container.querySelector('.dwo-chev')).toBeNull()
    expect(view.container.querySelector('.dwo-arrow')).toBeNull()
    expect(view.container.querySelector('.dwo-empty')).toBeNull()
  })

  it('shows the message-square session icon on idle and blank rows while keeping status dots on active rows', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      orders: {
        '': [{ kind: 'workspace', id: 'w1' }],
        'workspace:w1': [
          { kind: 'session', id: 'blank' },
          { kind: 'session', id: 'idle' },
          { kind: 'session', id: 'ongoing' },
          { kind: 'session', id: 'warning' },
          { kind: 'session', id: 'done' },
        ],
      },
    }
    const statuses: SessionStatusSnapshot = new Map<SessionId, SessionStatusView>([
      [sid('ongoing'), { running: true, pendingInteraction: undefined, completionUnread: false }],
      [sid('warning'), { running: false, pendingInteraction: { kind: 'approval' }, completionUnread: false }],
      [sid('done'), { running: false, pendingInteraction: undefined, completionUnread: true }],
    ])
    const { view } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', ['blank', 'idle', 'ongoing', 'warning', 'done'])],
      rows: [
        row('blank', { blank: true, title: '', retainedBy: { mainView: 1 } as SessionSummary['retainedBy'] }),
        row('idle', { title: 'Idle session' }),
        row('ongoing', { title: 'Ongoing session' }),
        row('warning', { title: 'Warning session' }),
        row('done', { title: 'Done session' }),
      ],
      statuses,
    })
    await screen.findByText('Idle session')
    const slot = (id: string): HTMLElement =>
      view.container.querySelector(`[data-row-key="session:${id}"] .dwo-slot`) as HTMLElement
    for (const id of ['blank', 'idle']) {
      const icon = slot(id).querySelector('svg.lucide-message-square') as SVGSVGElement | null
      expect(icon).toBeTruthy()
      expect(icon?.getAttribute('width')).toBe('14')
      expect(icon?.getAttribute('height')).toBe('14')
      expect(icon?.getAttribute('stroke-width')).toBe('1.5')
      expect(icon?.getAttribute('aria-hidden')).toBe('true')
      expect(icon?.classList.contains('dwo-session-icon')).toBe(true)
      expect(slot(id).querySelector('[data-state-dot]')).toBeNull()
    }
    expect(STYLES).toMatch(/\.dwo-session-icon\s*\{[^}]*transform:\s*translateY\(1px\)/)
    for (const [id, state] of [
      ['ongoing', 'ongoing'],
      ['warning', 'warning'],
      ['done', 'done'],
    ] as const) {
      expect(slot(id).querySelector(`[data-state-dot="${state}"]`)).toBeTruthy()
      expect(slot(id).querySelector('.lucide-message-square')).toBeNull()
    }
    const warningRow = view.container.querySelector('[data-row-key="session:warning"]') as HTMLElement
    const pendingLabel = warningRow.querySelector('.dwo-time') as HTMLElement
    expect(pendingLabel.textContent).toBe(messages.statusApproval)
    expect(pendingLabel.classList.contains('dwo-time-status')).toBe(true)
    const ongoingRow = view.container.querySelector('[data-row-key="session:ongoing"]') as HTMLElement
    expect(ongoingRow.querySelector('.dwo-time')?.classList.contains('dwo-time-status')).toBe(false)
    // Touch keeps the attention label visible while hiding only update timestamps.
    expect(STYLES).toMatch(/@media \(hover:none\)\s*\{[\s\S]*?\.dwo-row \.dwo-time:not\(\.dwo-time-status\)\s*\{\s*display:none;/)
  })

  it('ignores archived and pinned state in rows, open behavior and view options', async () => {
    const { view, services } = mount(richInput())
    await screen.findByText('Work')
    const s1Row = view.container.querySelector('[data-row-key="session:s1"]') as HTMLElement
    // Archived row still opens normally.
    fireEvent.click(s1Row)
    expect(services.openSession).toHaveBeenCalledWith(sid('s1'))
    const s2Row = view.container.querySelector('[data-row-key="session:s2"]') as HTMLElement
    expect(s2Row.getAttribute('draggable')).toBe('true')
    // The only row action button is the session menu trigger (no pin/archive).
    expect(s1Row.querySelectorAll('.dwo-act-btn').length).toBe(1)
    expect(s2Row.querySelectorAll('.dwo-act-btn').length).toBe(1)

    fireEvent.click(screen.getByLabelText(messages.viewOptions))
    const menu = await screen.findByRole('menu')
    const items = within(menu).getAllByRole('menuitem')
    const labels = items.map(item => item.textContent ?? '')
    expect(labels).toEqual(expect.arrayContaining([messages.newWorkspaceGroup, messages.expandAll, messages.collapseAll]))
    expect(labels.some(label => /archiv|归档/i.test(label))).toBe(false)
    for (const item of items) {
      expect(item.querySelector('svg,img')).toBeTruthy()
      expect(item.textContent ?? '').not.toContain('…')
      expect(item.textContent ?? '').not.toContain('...')
    }
  })
})

describe('menus and shared session actions', () => {
  it('filters open-in-app, pin and archive views from the shared session menu and keeps local actions', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      groups: [{ id: 'sg', name: 'Group' }],
      orders: {
        '': [{ kind: 'workspace', id: 'w1' }, { kind: 'workspace', id: 'w2' }],
        'workspace:w1': [{ kind: 'group', id: 'sg' }, { kind: 'session', id: 's1' }],
      },
    }
    const { view, services } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', ['s1']), workspace('w2', 'Beta', [])],
      rows: [row('s1', { title: 'Session' })],
    })
    vi.mocked(services.resolveSessionMenu).mockReturnValue(resolveMenu([
      { id: 'open-in-app.openWith/openWith', label: 'Open in app' },
      { id: 'session.pin/pin', label: 'Pin session', icon: { key: 'workspace.pin' } },
      { id: 'session.archive/archive', label: 'Archive session', icon: { key: 'workspace.archive' } },
      { id: 'session.rename/rename', label: 'Rename session', icon: { key: 'workspace.rename' } },
      { id: 'session.fork/fork', label: 'Fork session', icon: { key: 'workspace.fork' } },
    ]) as never)
    await screen.findByText('Session')
    const sessionRow = view.container.querySelector('[data-row-key="session:s1"]') as HTMLElement
    fireEvent.contextMenu(sessionRow, { clientX: 10, clientY: 10 })
    const menu = await screen.findByRole('menu')
    const items = within(menu).getAllByRole('menuitem')
    const labels = items.map(item => item.textContent ?? '')
    expect(labels).toEqual(expect.arrayContaining([
      'Rename session',
      'Fork session',
      messages.sessionGroupMove,
      messages.moveSessionWorkspaceMenu,
      messages.deleteSessionMenu,
    ]))
    expect(labels).not.toContain('Open in app')
    expect(labels).not.toContain('Pin session')
    expect(labels).not.toContain('Archive session')
    for (const item of items) {
      expect(item.querySelector('svg,img')).toBeTruthy()
      expect(item.textContent ?? '').not.toContain('…')
      expect(item.textContent ?? '').not.toContain('...')
    }
  })

  it('opens a top-level session group dialog with the same title as its menu entry', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      orders: {
        '': [{ kind: 'workspace', id: 'w1' }],
        'workspace:w1': [{ kind: 'session', id: 's1' }],
      },
    }
    const { view, services } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', ['s1'])],
      rows: [row('s1', { title: 'One' })],
    })
    vi.mocked(services.resolveSessionMenu).mockReturnValue(resolveMenu([]) as never)
    await screen.findByText('One')
    const sessionRow = view.container.querySelector('[data-row-key="session:s1"]') as HTMLElement
    fireEvent.contextMenu(sessionRow, { clientX: 10, clientY: 10 })
    const moveItem = await screen.findByRole('menuitem', { name: messages.sessionGroupMove })
    fireEvent.pointerEnter(moveItem.closest('.dsm-menu-row-wrap')!)
    fireEvent.click(await screen.findByRole('menuitem', { name: messages.newSessionGroup }))
    const dialog = await screen.findByRole('dialog', { name: messages.newSessionGroup })
    expect(within(dialog).getByLabelText(messages.nameGroup)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: messages.cancel }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('opens workspace applications from the Open submenu and keeps menu icons complete', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      orders: { '': [{ kind: 'workspace', id: 'w1' }] },
    }
    const { view, openPosts, fetchMock } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', [])],
      rows: [],
      openInApps: ['finder', 'vscode'],
    })
    await screen.findByText('Alpha')
    const workspaceRow = view.container.querySelector('[data-row-key="workspace:w1"]') as HTMLElement
    // Mounting alone must not query installed applications.
    expect(fetchMock).not.toHaveBeenCalledWith('/open-in-app/apps', expect.anything())
    fireEvent.click(within(workspaceRow).getByLabelText(messages.workspaceMenu))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/open-in-app/apps', expect.objectContaining({ headers: { accept: 'application/json' } })))
    const openItem = await screen.findByRole('menuitem', { name: messages.open })
    expect(openItem.querySelector('[data-icon="right-up"]')).toBeTruthy()
    const items = await screen.findAllByRole('menuitem')
    for (const item of items) {
      expect(item.querySelector('svg,img')).toBeTruthy()
      expect(item.textContent ?? '').not.toContain('…')
    }
    fireEvent.pointerEnter(openItem.closest('.dsm-menu-row-wrap')!)
    const finder = await screen.findByRole('menuitem', { name: 'finder' })
    expect(finder.querySelector('img')?.getAttribute('src')).toBe('/open-in-app/icon/finder')
    fireEvent.click(finder)
    await waitFor(() => expect(openPosts).toEqual([{ app: 'finder', path: '/tmp/w1' }]))
    expect(fetchMock.mock.calls.filter(([url]) => url === '/open-in-app/apps')).toHaveLength(1)
  })

  it('creates a child workspace group from the workspace move submenu and moves the workspace into it', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      groups: [{ id: 'work', name: 'Work' }],
      orders: {
        '': [{ kind: 'group', id: 'work' }, { kind: 'workspace', id: 'w1' }],
      },
    }
    const { view, posts } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', [])],
      rows: [],
    })
    await screen.findByText('Alpha')
    const workspaceRow = view.container.querySelector('[data-row-key="workspace:w1"]') as HTMLElement
    fireEvent.click(within(workspaceRow).getByLabelText(messages.workspaceMenu))
    const moveItem = await screen.findByRole('menuitem', { name: messages.workspaceGroupMove })
    expect(moveItem.querySelector('[data-icon="layers-outline"]')).toBeTruthy()
    fireEvent.pointerEnter(moveItem.closest('.dsm-menu-row-wrap')!)
    const groupItem = await screen.findByRole('menuitem', { name: 'Work' })
    expect(groupItem.querySelector('[data-icon="layers-outline"]')).toBeTruthy()
    fireEvent.pointerEnter(groupItem.closest('.dsm-menu-row-wrap')!)
    const childItem = await screen.findByRole('menuitem', { name: messages.newChildWorkspaceGroup })
    expect(childItem.querySelector('[data-icon="project-add"]')).toBeTruthy()
    fireEvent.click(childItem)
    const dialog = await screen.findByRole('dialog', { name: messages.newChildWorkspaceGroup })
    fireEvent.change(within(dialog).getByLabelText(messages.nameGroup), { target: { value: 'Child' } })
    fireEvent.click(within(dialog).getByRole('button', { name: messages.ok }))
    await waitFor(() => expect(posts.length).toBeGreaterThan(0))
    const saved = posts.at(-1)!
    const child = saved.groups.find(group => group.name === 'Child')!
    expect(child).toBeDefined()
    expect(saved.orders['group:work']).toEqual([{ kind: 'group', id: child.id }])
    // Workspace moved into the new child group at its first movable position.
    expect(saved.orders[`group:${child.id}`]).toEqual([{ kind: 'workspace', id: 'w1' }])
    expect(saved.orders['']).toEqual([{ kind: 'group', id: 'work' }])
  })

  it('creates a child session group from the shared session move submenu and adopts the session', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      groups: [{ id: 'sg', name: 'Group' }],
      orders: {
        '': [{ kind: 'workspace', id: 'w1' }],
        'workspace:w1': [{ kind: 'group', id: 'sg' }, { kind: 'session', id: 's1' }],
        'group:sg': [{ kind: 'session', id: 's2' }],
      },
    }
    const { view, services, posts } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', ['s1', 's2'])],
      rows: [row('s1', { title: 'One' }), row('s2', { title: 'Two' })],
    })
    vi.mocked(services.resolveSessionMenu).mockReturnValue(resolveMenu([]) as never)
    await screen.findByText('One')
    const sessionRow = view.container.querySelector('[data-row-key="session:s1"]') as HTMLElement
    fireEvent.contextMenu(sessionRow, { clientX: 10, clientY: 10 })
    const moveItem = await screen.findByRole('menuitem', { name: messages.sessionGroupMove })
    fireEvent.pointerEnter(moveItem.closest('.dsm-menu-row-wrap')!)
    const groupItem = await screen.findByRole('menuitem', { name: 'Group' })
    fireEvent.pointerEnter(groupItem.closest('.dsm-menu-row-wrap')!)
    const childItem = await screen.findByRole('menuitem', { name: messages.newChildSessionGroup })
    fireEvent.click(childItem)
    const dialog = await screen.findByRole('dialog', { name: messages.newChildSessionGroup })
    fireEvent.change(within(dialog).getByLabelText(messages.nameGroup), { target: { value: 'Child' } })
    fireEvent.click(within(dialog).getByRole('button', { name: messages.ok }))
    await waitFor(() => expect(posts.length).toBeGreaterThan(0))
    const saved = posts.at(-1)!
    const child = saved.groups.find(group => group.name === 'Child')!
    expect(saved.orders[`group:${child.id}`]).toEqual([{ kind: 'session', id: 's1' }])
    expect(saved.orders['group:sg']).toEqual([
      { kind: 'group', id: child.id },
      { kind: 'session', id: 's2' },
    ])
    expect(saved.orders['workspace:w1']).toEqual([{ kind: 'group', id: 'sg' }])
  })

  it('creates an empty root workspace group and persists it across a remount', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      groups: [{ id: 'wg', name: 'Projects' }],
      orders: { '': [{ kind: 'group', id: 'wg' }] },
    }
    const first = mount({ doc, workspaces: [], rows: [] })
    await screen.findByText('Projects')
    const groupRow = first.view.container.querySelector('[data-row-key="group:wg"]') as HTMLElement
    fireEvent.click(within(groupRow).getByLabelText(messages.groupMenu))
    fireEvent.click(await screen.findByRole('menuitem', { name: messages.newChildWorkspaceGroup }))
    fireEvent.change(await screen.findByLabelText(messages.nameGroup), { target: { value: 'Empty child' } })
    fireEvent.click(screen.getByRole('button', { name: messages.ok }))
    await waitFor(() => expect(first.posts.length).toBeGreaterThan(0))
    const saved = first.posts.at(-1)!
    const child = saved.groups.find(group => group.name === 'Empty child')!
    expect(saved.orders['group:wg']).toEqual([{ kind: 'group', id: child.id }])
    expect(saved.orders[`group:${child.id}`]).toBeUndefined()

    cleanup()
    const reloaded = mount({ doc: saved, workspaces: [], rows: [] })
    expect(await screen.findByText('Empty child')).toBeTruthy()
    expect(reloaded.posts).toEqual([])
  })

  it('deletes a group through its confirmation dialog and promotes its child in place', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      groups: [{ id: 'g', name: 'Group' }],
      orders: {
        '': [{ kind: 'group', id: 'g' }, { kind: 'workspace', id: 'w1' }],
        'group:g': [{ kind: 'workspace', id: 'w2' }],
      },
    }
    const { view, posts } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', []), workspace('w2', 'Beta', [])],
      rows: [],
    })
    await screen.findByText('Group')
    const groupRow = view.container.querySelector('[data-row-key="group:g"]') as HTMLElement
    fireEvent.click(within(groupRow).getByLabelText(messages.groupMenu))
    fireEvent.click(await screen.findByRole('menuitem', { name: messages.deleteGroup }))
    const dialog = await screen.findByRole('dialog', { name: messages.deleteGroup })
    expect(dialog.className).toContain('dwo-dialog')
    expect(dialog.firstElementChild?.className).toContain('dwo-dialog-content')
    expect(STYLES).toMatch(/\.dwo-dialog\s*\{[^}]*max-height:100%;[^}]*overflow-wrap:anywhere;/)
    expect(STYLES).toMatch(/\.dwo-dialog-content\s*\{[^}]*min-height:0;[^}]*overflow-y:auto;[^}]*overscroll-behavior:contain;/)
    expect(STYLES).toMatch(/\.dwo-notice > span\s*\{[^}]*min-width:0;[^}]*overflow-wrap:anywhere;/)
    expect(STYLES).toMatch(/\.dwo-notice-link\s*\{[^}]*min-height:24px;/)
    expect(within(dialog).getByText(messages.deleteGroupBody('Group'))).toBeTruthy()
    const deleteButton = within(dialog).getByRole('button', { name: messages.deleteGroupAction })
    expect(deleteButton.className).toContain('dwo-dialog-danger-action')
    fireEvent.click(deleteButton)
    await waitFor(() => expect(posts.length).toBeGreaterThan(0))
    const saved = posts.at(-1)!
    expect(saved.groups).toEqual([])
    expect(saved.orders['']).toEqual([
      { kind: 'workspace', id: 'w2' },
      { kind: 'workspace', id: 'w1' },
    ])
  })

  it('deletes a session after preview confirmation and clears its tree reference', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      orders: {
        '': [{ kind: 'workspace', id: 'w1' }],
        'workspace:w1': [{ kind: 'session', id: 's1' }, { kind: 'session', id: 's2' }],
      },
    }
    const deletePreview = vi.fn(async () => ({
      token: 'tok',
      sessionId: 's1',
      title: 'Preview title',
      descendantIds: ['sub1'],
      descendantCount: 2,
    }))
    const deleteSession = vi.fn(async () => ({ ok: true, deletedSubagents: ['sub1'] }))
    const { view, services, posts } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', ['s1', 's2'])],
      rows: [row('s1', { title: 'One' }), row('s2', { title: 'Two' })],
      services: { deletePreview, deleteSession },
    })
    vi.mocked(services.resolveSessionMenu).mockReturnValue(resolveMenu([]) as never)
    await screen.findByText('One')
    const sessionRow = view.container.querySelector('[data-row-key="session:s1"]') as HTMLElement
    fireEvent.contextMenu(sessionRow, { clientX: 10, clientY: 10 })
    fireEvent.click(await screen.findByRole('menuitem', { name: messages.deleteSessionMenu }))
    const dialog = await screen.findByRole('dialog', { name: messages.deleteSessionTitle })
    expect(deletePreview).toHaveBeenCalledWith(sid('s1'))
    expect(within(dialog).getByText(
      `${messages.deleteSessionTarget('Preview title')} ${sessionDeleteBody(2, messages)}`,
    )).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: messages.deleteSessionAction }))
    await waitFor(() => expect(deleteSession).toHaveBeenCalledWith(sid('s1'), 'tok'))
    await waitFor(() => expect(posts.length).toBeGreaterThan(0))
    expect(posts.at(-1)?.orders['workspace:w1']).toEqual([{ kind: 'session', id: 's2' }])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('renders the Chinese delete confirmation with localized punctuation and descendant count', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      orders: {
        '': [{ kind: 'workspace', id: 'w1' }],
        'workspace:w1': [{ kind: 'session', id: 's1' }, { kind: 'session', id: 's2' }],
      },
    }
    const deletePreview = vi.fn(async () => ({
      token: 'zh-token',
      sessionId: 's1',
      title: '周报',
      descendantIds: ['sub1', 'side1'],
      descendantCount: 2,
    }))
    const { view, services } = mount({
      locale: 'zh',
      doc,
      workspaces: [workspace('w1', 'Alpha', ['s1', 's2'])],
      rows: [row('s1', { title: '周报' }), row('s2', { title: '其它' })],
      services: { deletePreview },
    })
    vi.mocked(services.resolveSessionMenu).mockReturnValue(resolveMenu([]) as never)
    await screen.findByText('周报')
    const sessionRow = view.container.querySelector('[data-row-key="session:s1"]') as HTMLElement
    fireEvent.contextMenu(sessionRow, { clientX: 10, clientY: 10 })
    fireEvent.click(await screen.findByRole('menuitem', { name: zhMessages.deleteSessionMenu }))
    const dialog = await screen.findByRole('dialog', { name: zhMessages.deleteSessionTitle })
    const description = `${zhMessages.deleteSessionTarget('周报')} ${sessionDeleteBody(2, zhMessages)}`
    expect(within(dialog).getByText(description)).toBeTruthy()
    expect(description).toContain('2 个附属会话（子智能体或侧边会话）')
    expect(within(dialog).getByRole('button', { name: zhMessages.deleteSessionAction })).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: zhMessages.cancel }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(services.deleteSession).not.toHaveBeenCalled()
  })

  it('adopts the Host canonical snapshot returned by delete without another POST', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      orders: {
        '': [{ kind: 'workspace', id: 'w1' }],
        'workspace:w1': [{ kind: 'session', id: 's1' }, { kind: 'session', id: 's2' }],
      },
    }
    const afterDelete: GroupDocument = {
      ...emptyGroupDocument(),
      revision: 6,
      orders: {
        '': [{ kind: 'workspace', id: 'w1' }],
        'workspace:w1': [{ kind: 'session', id: 's2' }],
      },
    }
    const deletePreview = vi.fn(async () => ({
      token: 'tok',
      sessionId: 's1',
      title: 'One',
      descendantIds: [],
      descendantCount: 0,
    }))
    const deleteSession = vi.fn(async () => ({
      ok: true,
      deletedSubagents: [],
      snapshot: { doc: afterDelete, ownership: [{ workspaceId: 'w1', sessionIds: ['s2'] }] },
    }))
    const { view, services, posts } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', ['s1', 's2'])],
      rows: [row('s1', { title: 'One' }), row('s2', { title: 'Two' })],
      services: { deletePreview, deleteSession },
    })
    vi.mocked(services.resolveSessionMenu).mockReturnValue(resolveMenu([]) as never)
    await screen.findByText('One')
    const sessionRow = view.container.querySelector('[data-row-key="session:s1"]') as HTMLElement
    fireEvent.contextMenu(sessionRow, { clientX: 10, clientY: 10 })
    fireEvent.click(await screen.findByRole('menuitem', { name: messages.deleteSessionMenu }))
    const dialog = await screen.findByRole('dialog', { name: messages.deleteSessionTitle })
    fireEvent.click(within(dialog).getByRole('button', { name: messages.deleteSessionAction }))
    await waitFor(() => expect(deleteSession).toHaveBeenCalledWith(sid('s1'), 'tok'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(rowKeys(view.container)).toEqual(['workspace:w1', 'session:s2']))
    expect(posts).toEqual([])
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('names the workspace and its path before deleting it', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      orders: { '': [{ kind: 'workspace', id: 'w1' }] },
    }
    const deleteWorkspace = vi.fn(async () => undefined)
    const { view } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', [])],
      rows: [],
      services: { deleteWorkspace },
    })
    await screen.findByText('Alpha')
    const workspaceRow = view.container.querySelector('[data-row-key="workspace:w1"]') as HTMLElement
    fireEvent.click(within(workspaceRow).getByLabelText(messages.workspaceMenu))
    fireEvent.click(await screen.findByRole('menuitem', { name: messages.deleteWorkspace }))
    const dialog = await screen.findByRole('dialog', { name: messages.deleteWorkspace })
    expect(within(dialog).getByText(
      `${messages.deleteWorkspaceTarget('Alpha')} ${messages.deleteWorkspacePath('/tmp/w1')} ${messages.deleteWorkspaceBody}`,
    )).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: messages.deleteWorkspace }))
    await waitFor(() => expect(deleteWorkspace).toHaveBeenCalledWith('w1'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})

describe('toolbar actions', () => {
  it('keeps blank naming submissions open with a validation alert until a name is entered', async () => {
    const { view, posts } = mount({
      doc: { ...emptyGroupDocument(), revision: 1 },
      workspaces: [],
      rows: [],
    })
    await waitFor(() => expect(view.container.querySelector('[role="dialog"]')).toBeNull())
    fireEvent.click(screen.getByLabelText(messages.viewOptions))
    fireEvent.click(await screen.findByRole('menuitem', { name: messages.newWorkspaceGroup }))
    const dialog = await screen.findByRole('dialog', { name: messages.newWorkspaceGroup })
    const confirm = within(dialog).getByRole('button', { name: messages.ok })
    expect(confirm.className).not.toContain('dwo-dialog-danger-action')
    fireEvent.click(confirm)
    expect((await within(dialog).findByRole('alert')).textContent).toBe(messages.nameGroupRequired)
    expect(screen.getByRole('dialog', { name: messages.newWorkspaceGroup })).toBeTruthy()

    const input = within(dialog).getByLabelText(messages.nameGroup)
    fireEvent.change(input, { target: { value: '   ' } })
    fireEvent.click(confirm)
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe(messages.nameGroupRequired))
    expect(posts).toEqual([])

    fireEvent.change(input, { target: { value: '  Saved  ' } })
    fireEvent.click(confirm)
    await waitFor(() => expect(posts.length).toBeGreaterThan(0))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(posts.at(-1)?.groups.map(group => group.name)).toEqual(['Saved'])
  })

  it('omits the path sentence from a workspace deletion when no local path exists', async () => {
    const remote = { ...workspace('w1', 'Remote', []), path: '' } as unknown as WorkspaceView
    const { view } = mount({
      doc: { ...emptyGroupDocument(), orders: { '': [{ kind: 'workspace', id: 'w1' }] } },
      workspaces: [remote],
      rows: [],
    })
    await screen.findByText('Remote')
    const workspaceRow = view.container.querySelector('[data-row-key="workspace:w1"]') as HTMLElement
    fireEvent.click(within(workspaceRow).getByLabelText(messages.workspaceMenu))
    fireEvent.click(await screen.findByRole('menuitem', { name: messages.deleteWorkspace }))
    const dialog = await screen.findByRole('dialog', { name: messages.deleteWorkspace })
    expect(within(dialog).getByText(
      `${messages.deleteWorkspaceTarget('Remote')} ${messages.deleteWorkspaceBody}`,
    )).toBeTruthy()
    expect(dialog.textContent).not.toContain('Path:')
  })

  it('closes the view options menu when its trigger is clicked again and closes on an outside press', async () => {
    const { view } = mount(richInput())
    await screen.findByText('Work')
    const trigger = screen.getByLabelText(messages.viewOptions)
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(trigger)
    expect(await screen.findByRole('menu')).toBeTruthy()
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    // A real press fires pointerdown before click; pressing the trigger must
    // leave closing to its click handler instead of closing and reopening.
    fireEvent.pointerDown(trigger)
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.click(trigger)
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(trigger)
    expect(await screen.findByRole('menu')).toBeTruthy()
    fireEvent.pointerDown(document.body)
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(view.container.querySelector('[role="menu"]')).toBeNull()
  })

  it('toggles a row menu from its own trigger button', async () => {
    const { view } = mount(richInput())
    await screen.findByText('Work')
    const row = view.container.querySelector('[data-row-key="workspace:w1"]') as HTMLElement
    const trigger = within(row).getByLabelText(messages.workspaceMenu)
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(trigger)
    expect(await screen.findByRole('menu')).toBeTruthy()
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    fireEvent.pointerDown(trigger)
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.click(trigger)
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })

  it('runs the official directory browser flow, adopts a picked directory and opens its session', async () => {
    let resolveWorkspace: (value: WorkspaceView) => void = () => undefined
    const createWorkspace = vi.fn(() => new Promise<WorkspaceView>((resolve) => {
      resolveWorkspace = resolve
    }))
    const startSession = vi.fn()
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      orders: { '': [{ kind: 'workspace', id: 'w1' }] },
    }
    const { view, directoryFlow } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', [])],
      rows: [],
      services: { createWorkspace, startSession },
    })
    await screen.findByText('Alpha')
    expect(directoryFlow.current?.open).toBe(false)
    fireEvent.click(screen.getByLabelText(messages.addWorkspace))
    expect(directoryFlow.current?.open).toBe(true)
    expect(directoryFlow.current?.busy).toBe(false)
    fireEvent.click(view.container.querySelector('[data-flow-pick]')!)
    expect(createWorkspace).toHaveBeenCalledWith({ path: '/tmp/new-workspace' })
    expect(directoryFlow.current?.open).toBe(true)
    expect(directoryFlow.current?.busy).toBe(true)
    resolveWorkspace(workspace('w2', 'Picked', []))
    await waitFor(() => expect(startSession).toHaveBeenCalledWith('w2'))
    await waitFor(() => expect(directoryFlow.current?.open).toBe(false))
    expect(directoryFlow.current?.busy).toBe(false)
  })

  it('closes the add workspace flow without creating a workspace when cancelled', async () => {
    const createWorkspace = vi.fn(async () => workspace('w2', 'Picked', []))
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      orders: { '': [{ kind: 'workspace', id: 'w1' }] },
    }
    const { view, directoryFlow } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', [])],
      rows: [],
      services: { createWorkspace },
    })
    await screen.findByText('Alpha')
    fireEvent.click(screen.getByLabelText(messages.addWorkspace))
    expect(directoryFlow.current?.open).toBe(true)
    fireEvent.click(view.container.querySelector('[data-flow-cancel]')!)
    expect(directoryFlow.current?.open).toBe(false)
    expect(createWorkspace).not.toHaveBeenCalled()
  })

  it('shows a notice and closes the flow when adopting a directory fails', async () => {
    const createWorkspace = vi.fn(async () => {
      throw new Error('disk full')
    })
    const startSession = vi.fn()
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      orders: { '': [{ kind: 'workspace', id: 'w1' }] },
    }
    const { view, directoryFlow } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', [])],
      rows: [],
      services: { createWorkspace, startSession },
    })
    await screen.findByText('Alpha')
    fireEvent.click(screen.getByLabelText(messages.addWorkspace))
    fireEvent.click(view.container.querySelector('[data-flow-pick]')!)
    expect(await screen.findByText(withDetail(messages.addWorkspaceFailed, 'disk full', messages))).toBeTruthy()
    expect(directoryFlow.current?.open).toBe(false)
    expect(startSession).not.toHaveBeenCalled()
  })

  it('reports directory flow errors and unavailable pickers instead of doing nothing', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      orders: { '': [{ kind: 'workspace', id: 'w1' }] },
    }
    const first = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', [])],
      rows: [],
    })
    await screen.findByText('Alpha')
    fireEvent.click(screen.getByLabelText(messages.addWorkspace))
    fireEvent.click(first.view.container.querySelector('[data-flow-error]')!)
    expect(await screen.findByText(withDetail(messages.addWorkspaceFailed, 'listing failed', messages))).toBeTruthy()
    expect(first.directoryFlow.current?.open).toBe(false)

    cleanup()
    const second = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', [])],
      rows: [],
      services: { directoryFlowAvailable: () => false },
    })
    await screen.findByText('Alpha')
    fireEvent.click(screen.getByLabelText(messages.addWorkspace))
    expect(await screen.findByText(messages.directoryPickerUnavailable)).toBeTruthy()
    expect(second.directoryFlow.current?.open).toBe(false)
  })
})

describe('group add workspace', () => {
  it('puts one Add workspace entry at the top of workspace-group menus only', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      groups: [{ id: 'wg', name: 'Work' }, { id: 'sg', name: 'Session group' }],
      orders: {
        '': [{ kind: 'group', id: 'wg' }, { kind: 'workspace', id: 'w1' }],
        'workspace:w1': [{ kind: 'group', id: 'sg' }],
      },
    }
    const { view } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', [])],
      rows: [],
    })
    await screen.findByText('Work')
    const workspaceGroupRow = view.container.querySelector('[data-row-key="group:wg"]') as HTMLElement
    const groupTrigger = within(workspaceGroupRow).getByLabelText(messages.groupMenu)
    expect(groupTrigger.getAttribute('aria-haspopup')).toBe('menu')
    expect(groupTrigger.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(groupTrigger)
    const workspaceMenu = await screen.findByRole('menu')
    expect(groupTrigger.getAttribute('aria-expanded')).toBe('true')
    const sequence = [...workspaceMenu.querySelectorAll('[role="menuitem"], [role="separator"]')].map(element =>
      element.getAttribute('role') === 'separator' ? '---' : element.textContent ?? '',
    )
    expect(sequence).toEqual([
      messages.addWorkspace,
      '---',
      messages.renameGroup,
      messages.newChildWorkspaceGroup,
      messages.workspaceGroupMove,
      messages.deleteGroup,
    ])
    for (const item of within(workspaceMenu).getAllByRole('menuitem')) {
      expect(item.querySelector('svg')).toBeTruthy()
      expect(item.textContent ?? '').not.toContain('…')
      expect(item.textContent ?? '').not.toContain('...')
    }

    const sessionGroupRow = view.container.querySelector('[data-row-key="group:sg"]') as HTMLElement
    fireEvent.click(within(sessionGroupRow).getByLabelText(messages.groupMenu))
    const sessionMenu = await screen.findByRole('menu')
    expect(within(sessionMenu).getAllByRole('menuitem').map(item => item.textContent ?? '')).toEqual([
      messages.renameGroup,
      messages.newChildSessionGroup,
      messages.sessionGroupMove,
      messages.deleteGroup,
    ])
  })

  it('adds a picked workspace into the group at the head, expands the group and opens its session', async () => {
    localStorage.setItem(EXPANSION_STORAGE_KEY, JSON.stringify({ 'g:wg': false, 'ws:w1': true }))
    const createWorkspace = vi.fn(async () => workspace('w3', 'Picked', []))
    const startSession = vi.fn()
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      groups: [{ id: 'wg', name: 'Work' }],
      orders: {
        '': [{ kind: 'group', id: 'wg' }, { kind: 'workspace', id: 'w1' }],
        'group:wg': [{ kind: 'workspace', id: 'w2' }],
      },
    }
    const { view, posts, directoryFlow } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', []), workspace('w2', 'Beta', [])],
      rows: [],
      services: { createWorkspace, startSession },
    })
    await screen.findByText('Work')
    const groupRow = view.container.querySelector('[data-row-key="group:wg"]') as HTMLElement
    expect(groupRow.getAttribute('aria-expanded')).toBe('false')
    expect(view.container.querySelector('[data-row-key="workspace:w2"]')).toBeNull()
    fireEvent.click(within(groupRow).getByLabelText(messages.groupMenu))
    fireEvent.click(await screen.findByRole('menuitem', { name: messages.addWorkspace }))
    expect(directoryFlow.current?.open).toBe(true)
    fireEvent.click(view.container.querySelector('[data-flow-pick]')!)
    expect(createWorkspace).toHaveBeenCalledWith({ path: '/tmp/new-workspace' })
    await waitFor(() => expect(startSession).toHaveBeenCalledWith('w3'))
    await waitFor(() => expect(posts.length).toBeGreaterThan(0))
    const saved = posts.at(-1)!
    expect(saved.orders['group:wg']).toEqual([
      { kind: 'workspace', id: 'w3' },
      { kind: 'workspace', id: 'w2' },
    ])
    expect(saved.orders['']).toEqual([
      { kind: 'group', id: 'wg' },
      { kind: 'workspace', id: 'w1' },
    ])
    expect(directoryFlow.current?.open).toBe(false)
    await waitFor(() => expect(
      view.container.querySelector('[data-row-key="group:wg"]')?.getAttribute('aria-expanded'),
    ).toBe('true'))
    expect(view.container.querySelector('[data-row-key="workspace:w2"]')).toBeTruthy()
    expect(JSON.parse(localStorage.getItem(EXPANSION_STORAGE_KEY) ?? '{}')).toMatchObject({ 'g:wg': true })
  })

  it('resets a cancelled group flow so the toolbar action is not placed into the group', async () => {
    const createWorkspace = vi.fn(async () => workspace('w3', 'Picked', []))
    const startSession = vi.fn()
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      groups: [{ id: 'wg', name: 'Work' }],
      orders: {
        '': [{ kind: 'group', id: 'wg' }, { kind: 'workspace', id: 'w1' }],
        'group:wg': [{ kind: 'workspace', id: 'w2' }],
      },
    }
    const { view, posts, directoryFlow } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', []), workspace('w2', 'Beta', [])],
      rows: [],
      services: { createWorkspace, startSession },
    })
    await screen.findByText('Work')
    const groupRow = view.container.querySelector('[data-row-key="group:wg"]') as HTMLElement
    fireEvent.click(within(groupRow).getByLabelText(messages.groupMenu))
    fireEvent.click(await screen.findByRole('menuitem', { name: messages.addWorkspace }))
    expect(directoryFlow.current?.open).toBe(true)
    fireEvent.click(view.container.querySelector('[data-flow-cancel]')!)
    expect(directoryFlow.current?.open).toBe(false)

    fireEvent.click(screen.getByLabelText(messages.addWorkspace))
    expect(directoryFlow.current?.open).toBe(true)
    fireEvent.click(view.container.querySelector('[data-flow-pick]')!)
    await waitFor(() => expect(startSession).toHaveBeenCalledWith('w3'))
    await waitFor(() => expect(directoryFlow.current?.open).toBe(false))
    expect(posts).toEqual([])
  })
})

describe('group move menu', () => {
  it('moves a workspace-level group under another group and back to the root', async () => {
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
    const { view, posts } = mount({ doc, workspaces: [], rows: [] })
    await screen.findByText('Parent')
    const nestedRow = view.container.querySelector('[data-row-key="group:nested"]') as HTMLElement
    fireEvent.click(within(nestedRow).getByLabelText(messages.groupMenu))
    const move = await screen.findByRole('menuitem', { name: messages.workspaceGroupMove })
    expect(move.querySelector('[data-icon="layers-outline"]')).toBeTruthy()
    fireEvent.pointerEnter(move.closest('.dsm-menu-row-wrap')!)
    const parentTarget = await screen.findByRole('menuitem', { name: 'Parent' })
    fireEvent.pointerEnter(parentTarget.closest('.dsm-menu-row-wrap')!)
    const childCreator = within(openSubmenuFor(parentTarget)).getByRole('menuitem', {
      name: messages.newChildWorkspaceGroup,
    })
    expect(childCreator.querySelector('[data-icon="project-add"]')).toBeTruthy()
    expect(screen.getAllByRole('menuitem', { name: 'Parent' })).toHaveLength(1)
    expect(screen.queryByRole('menuitem', { name: 'Nested' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Leaf' })).toBeNull()
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Sibling' }))
    await waitFor(() => expect(posts.length).toBeGreaterThan(0))
    let saved = posts.at(-1)!
    expect(saved.orders['group:nested']).toEqual([{ kind: 'group', id: 'leaf' }])
    expect(saved.orders['group:parent']).toBeUndefined()
    expect(saved.orders['group:sibling']).toEqual([{ kind: 'group', id: 'nested' }])
    expect(saved.orders['']).toEqual([{ kind: 'group', id: 'parent' }, { kind: 'group', id: 'sibling' }])
    expect(rowKeys(view.container)).toEqual([
      'group:parent',
      'group:sibling',
      'group:nested',
      'group:leaf',
    ])

    const movedRow = view.container.querySelector('[data-row-key="group:nested"]') as HTMLElement
    fireEvent.click(within(movedRow).getByLabelText(messages.groupMenu))
    const moveAgain = await screen.findByRole('menuitem', { name: messages.workspaceGroupMove })
    fireEvent.pointerEnter(moveAgain.closest('.dsm-menu-row-wrap')!)
    fireEvent.click(await screen.findByRole('menuitem', { name: messages.workspaceGroupRemove }))
    await waitFor(() => expect(posts).toHaveLength(2))
    saved = posts.at(-1)!
    expect(saved.orders['group:sibling']).toBeUndefined()
    expect(saved.orders['group:nested']).toEqual([{ kind: 'group', id: 'leaf' }])
    expect(saved.orders['']).toEqual([
      { kind: 'group', id: 'nested' },
      { kind: 'group', id: 'parent' },
      { kind: 'group', id: 'sibling' },
    ])
  })

  it('moves a session-level group under a group in the same workspace only', async () => {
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
    const { view, posts } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', []), workspace('w2', 'Beta', [])],
      rows: [],
    })
    await screen.findByText('Session A')
    const sourceRow = view.container.querySelector('[data-row-key="group:sgA"]') as HTMLElement
    fireEvent.click(within(sourceRow).getByLabelText(messages.groupMenu))
    const move = await screen.findByRole('menuitem', { name: messages.sessionGroupMove })
    expect(move.querySelector('[data-icon="layers-outline"]')).toBeTruthy()
    fireEvent.pointerEnter(move.closest('.dsm-menu-row-wrap')!)
    const sessionTarget = await screen.findByRole('menuitem', { name: 'Session B' })
    fireEvent.pointerEnter(sessionTarget.closest('.dsm-menu-row-wrap')!)
    const childCreator = within(openSubmenuFor(sessionTarget)).getByRole('menuitem', {
      name: messages.newChildSessionGroup,
    })
    expect(childCreator.querySelector('[data-icon="project-add"]')).toBeTruthy()
    expect(screen.getAllByRole('menuitem', { name: 'Session B' })).toHaveLength(1)
    expect(screen.queryByRole('menuitem', { name: 'Session A' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Session child' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Session leaf' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Other workspace session' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Workspace group' })).toBeNull()
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Session B' }))
    await waitFor(() => expect(posts.length).toBeGreaterThan(0))
    const saved = posts.at(-1)!
    expect(saved.orders['workspace:w1']).toEqual([{ kind: 'group', id: 'sgB' }])
    expect(saved.orders['group:sgB']).toEqual([{ kind: 'group', id: 'sgA' }])
    expect(saved.orders['group:sgA']).toEqual([{ kind: 'group', id: 'sgChild' }])
    expect(saved.orders['group:sgChild']).toEqual([{ kind: 'group', id: 'sgLeaf' }])
    expect(saved.orders['group:wgroup']).toEqual([{ kind: 'workspace', id: 'w1' }])
    expect(saved.orders['workspace:w2']).toEqual([{ kind: 'group', id: 'otherSg' }])
  })

  it('creates a child group from a target submenu and moves the source group into it', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      groups: [
        { id: 'src', name: 'Source' },
        { id: 'target', name: 'Personal' },
        { id: 'child', name: 'DSH' },
      ],
      orders: {
        '': [{ kind: 'group', id: 'src' }, { kind: 'group', id: 'target' }],
        'group:target': [{ kind: 'group', id: 'child' }],
      },
    }
    const { view, posts } = mount({ doc, workspaces: [], rows: [] })
    await screen.findByText('Source')
    const sourceRow = view.container.querySelector('[data-row-key="group:src"]') as HTMLElement
    fireEvent.click(within(sourceRow).getByLabelText(messages.groupMenu))
    const move = await screen.findByRole('menuitem', { name: messages.workspaceGroupMove })
    fireEvent.pointerEnter(move.closest('.dsm-menu-row-wrap')!)
    const targetItem = await screen.findByRole('menuitem', { name: 'Personal' })
    fireEvent.pointerEnter(targetItem.closest('.dsm-menu-row-wrap')!)
    const targetSubmenu = openSubmenuFor(targetItem)
    expect(within(targetSubmenu).getByRole('menuitem', { name: 'DSH' })).toBeTruthy()
    const newChild = within(targetSubmenu).getByRole('menuitem', { name: messages.newChildWorkspaceGroup })
    expect(newChild.querySelector('[data-icon="project-add"]')).toBeTruthy()
    expect(screen.getAllByRole('menuitem', { name: 'Personal' })).toHaveLength(1)
    fireEvent.click(newChild)
    const dialog = await screen.findByRole('dialog', { name: messages.newChildWorkspaceGroup })
    fireEvent.change(within(dialog).getByLabelText(messages.nameGroup), { target: { value: 'New home' } })
    fireEvent.click(within(dialog).getByRole('button', { name: messages.ok }))
    await waitFor(() => expect(posts.length).toBeGreaterThan(0))
    const saved = posts.at(-1)!
    const created = saved.groups.find(group => group.name === 'New home')!
    expect(created).toBeDefined()
    expect(saved.orders['group:target']).toEqual([
      { kind: 'group', id: created.id },
      { kind: 'group', id: 'child' },
    ])
    expect(saved.orders[`group:${created.id}`]).toEqual([{ kind: 'group', id: 'src' }])
    expect(saved.orders['']).toEqual([{ kind: 'group', id: 'target' }])
  })

  it('creates a top-level group from the move submenu and moves the source group into it', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      groups: [
        { id: 'src', name: 'Source' },
        { id: 'other', name: 'Other' },
      ],
      orders: {
        '': [{ kind: 'group', id: 'src' }, { kind: 'group', id: 'other' }],
      },
    }
    const { view, posts } = mount({ doc, workspaces: [], rows: [] })
    await screen.findByText('Source')
    const sourceRow = view.container.querySelector('[data-row-key="group:src"]') as HTMLElement
    fireEvent.click(within(sourceRow).getByLabelText(messages.groupMenu))
    const move = await screen.findByRole('menuitem', { name: messages.workspaceGroupMove })
    fireEvent.pointerEnter(move.closest('.dsm-menu-row-wrap')!)
    const newGroup = await screen.findByRole('menuitem', { name: messages.newWorkspaceGroup })
    expect(newGroup.querySelector('[data-icon="project-add"]')).toBeTruthy()
    fireEvent.click(newGroup)
    const dialog = await screen.findByRole('dialog', { name: messages.newWorkspaceGroup })
    fireEvent.change(within(dialog).getByLabelText(messages.nameGroup), { target: { value: 'New root' } })
    fireEvent.click(within(dialog).getByRole('button', { name: messages.ok }))
    await waitFor(() => expect(posts.length).toBeGreaterThan(0))
    const saved = posts.at(-1)!
    const created = saved.groups.find(group => group.name === 'New root')!
    expect(created).toBeDefined()
    expect(saved.orders['']).toEqual([
      { kind: 'group', id: created.id },
      { kind: 'group', id: 'other' },
    ])
    expect(saved.orders[`group:${created.id}`]).toEqual([{ kind: 'group', id: 'src' }])
  })

  it('moves the source group directly into a deeply nested existing target', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      groups: [
        { id: 'src', name: 'Source' },
        { id: 'target', name: 'Personal' },
        { id: 'child', name: 'DSH' },
        { id: 'grandchild', name: 'Scriptable' },
      ],
      orders: {
        '': [{ kind: 'group', id: 'src' }, { kind: 'group', id: 'target' }],
        'group:target': [{ kind: 'group', id: 'child' }],
        'group:child': [{ kind: 'group', id: 'grandchild' }],
      },
    }
    const { view, posts } = mount({ doc, workspaces: [], rows: [] })
    await screen.findByText('Source')
    const sourceRow = view.container.querySelector('[data-row-key="group:src"]') as HTMLElement
    fireEvent.click(within(sourceRow).getByLabelText(messages.groupMenu))
    const move = await screen.findByRole('menuitem', { name: messages.workspaceGroupMove })
    fireEvent.pointerEnter(move.closest('.dsm-menu-row-wrap')!)
    const personal = await screen.findByRole('menuitem', { name: 'Personal' })
    fireEvent.pointerEnter(personal.closest('.dsm-menu-row-wrap')!)
    const dsh = within(openSubmenuFor(personal)).getByRole('menuitem', { name: 'DSH' })
    fireEvent.pointerEnter(dsh.closest('.dsm-menu-row-wrap')!)
    const scriptable = within(openSubmenuFor(dsh)).getByRole('menuitem', { name: 'Scriptable' })
    fireEvent.click(scriptable)
    await waitFor(() => expect(posts.length).toBeGreaterThan(0))
    const saved = posts.at(-1)!
    expect(saved.orders['']).toEqual([{ kind: 'group', id: 'target' }])
    expect(saved.orders['group:target']).toEqual([{ kind: 'group', id: 'child' }])
    expect(saved.orders['group:child']).toEqual([{ kind: 'group', id: 'grandchild' }])
    expect(saved.orders['group:grandchild']).toEqual([{ kind: 'group', id: 'src' }])
  })
})

describe('unified drag, indicators and workspace moves', () => {
  it('reorders sessions across old pin/archive states with a depth-indented insertion line', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      groups: [{ id: 'sg', name: 'Group' }],
      orders: {
        '': [{ kind: 'workspace', id: 'w1' }],
        'workspace:w1': [
          { kind: 'group', id: 'sg' },
          { kind: 'session', id: 's1' },
          { kind: 'session', id: 's2' },
        ],
      },
    }
    const { view, posts } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', ['s1', 's2'])],
      rows: [row('s1', { title: 'Pinned' }), row('s2', { title: 'Archived' })],
      pinned: ['s1'],
      archived: ['s2'],
    })
    await screen.findByText('Pinned')
    const source = view.container.querySelector('[data-row-key="session:s2"]') as HTMLElement
    const target = view.container.querySelector('[data-row-key="session:s1"]') as HTMLElement
    rowHeight(target, 32)
    const dataTransfer = dragData()
    fireEvent(source, dragEvent('dragstart', dataTransfer))
    expect(source.getAttribute('data-dragging')).toBe('true')
    fireEvent(target, dragEvent('dragover', dataTransfer, 4))
    const marker = view.container.querySelector('.dwo-drop-marker') as HTMLElement
    expect(marker).toBeTruthy()
    expect(marker.getAttribute('data-drop-depth')).toBe('1')
    expect(marker.style.getPropertyValue('--dsh-workspace-indent')).toBe('16px')
    expect(marker.getAttribute('data-drop-cross-workspace')).toBeNull()
    expect(marker.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // Rows no longer use a whole-row drop highlight.
    expect(target.getAttribute('data-drop')).toBeNull()
    fireEvent(target, dragEvent('drop', dataTransfer, 4))
    await waitFor(() => expect(posts.length).toBeGreaterThan(0))
    expect(posts.at(-1)?.orders['workspace:w1']).toEqual([
      { kind: 'group', id: 'sg' },
      { kind: 'session', id: 's2' },
      { kind: 'session', id: 's1' },
    ])
    await waitFor(() => expect(view.container.querySelector('.dwo-drop-marker')).toBeNull())
    expect(view.container.querySelector('[data-row-key="session:s2"]')?.getAttribute('data-dragging')).toBeNull()
  })

  it('shows the insertion line after a later sibling when its final index already accounts for the dragged source', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      orders: {
        '': [{ kind: 'workspace', id: 'w1' }],
        'workspace:w1': [
          { kind: 'session', id: 's1' },
          { kind: 'session', id: 's2' },
          { kind: 'session', id: 's3' },
        ],
      },
    }
    const { view, posts } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', ['s1', 's2', 's3'])],
      rows: [row('s1', { title: 'Deploy' }), row('s2', { title: 'Subscription' }), row('s3', { title: 'Other' })],
    })
    await screen.findByText('Deploy')
    const source = view.container.querySelector('[data-row-key="session:s1"]') as HTMLElement
    const target = view.container.querySelector('[data-row-key="session:s2"]') as HTMLElement
    const next = view.container.querySelector('[data-row-key="session:s3"]') as HTMLElement
    rowHeight(target, 34)
    const dataTransfer = dragData()
    fireEvent(source, dragEvent('dragstart', dataTransfer))
    fireEvent(target, dragEvent('dragover', dataTransfer, 30))
    const marker = view.container.querySelector('.dwo-drop-marker') as HTMLElement
    expect(marker.style.top).toBe('104px')
    expect(target.compareDocumentPosition(marker) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(marker.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent(target, dragEvent('drop', dataTransfer, 30))
    await waitFor(() => expect(posts.length).toBeGreaterThan(0))
    expect(posts.at(-1)?.orders['workspace:w1']).toEqual([
      { kind: 'session', id: 's2' },
      { kind: 'session', id: 's1' },
      { kind: 'session', id: 's3' },
    ])
    await waitFor(() => expect(view.container.querySelector('.dwo-drop-marker')).toBeNull())
  })

  it('clears an active drag and drop marker when entering search mode', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      orders: {
        '': [{ kind: 'workspace', id: 'w1' }],
        'workspace:w1': [{ kind: 'session', id: 's1' }, { kind: 'session', id: 's2' }],
      },
    }
    const { view, posts } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', ['s1', 's2'])],
      rows: [row('s1', { title: 'Alpha note' }), row('s2', { title: 'Beta note' })],
    })
    await screen.findByText('Alpha note')
    const source = view.container.querySelector('[data-row-key="session:s2"]') as HTMLElement
    const target = view.container.querySelector('[data-row-key="session:s1"]') as HTMLElement
    rowHeight(target, 32)
    const dataTransfer = dragData()
    fireEvent(source, dragEvent('dragstart', dataTransfer))
    fireEvent(target, dragEvent('dragover', dataTransfer, 4))
    expect(view.container.querySelector('.dwo-drop-marker')).toBeTruthy()

    const searchInput = screen.getByPlaceholderText(messages.search)
    fireEvent.change(searchInput, { target: { value: 'alpha' } })
    await waitFor(() => expect(view.container.querySelector('.dwo-drop-marker')).toBeNull())
    expect(view.container.querySelector('[data-row-key="session:s2"]')).toBeNull()

    fireEvent.change(searchInput, { target: { value: '' } })
    await waitFor(() => expect(view.container.querySelector('[data-row-key="session:s2"]')).toBeTruthy())
    const restored = view.container.querySelector('[data-row-key="session:s2"]') as HTMLElement
    const restoredTarget = view.container.querySelector('[data-row-key="session:s1"]') as HTMLElement
    rowHeight(restoredTarget, 32)
    expect(restored.getAttribute('data-dragging')).toBeNull()
    fireEvent(restored, dragEvent('dragover', dataTransfer, 4))
    expect(view.container.querySelector('.dwo-drop-marker')).toBeNull()
    expect(posts).toEqual([])
  })

  it('places a marker inside an expanded session group and after its whole subtree', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      groups: [{ id: 'sg', name: 'Group' }],
      orders: {
        '': [{ kind: 'workspace', id: 'w1' }],
        'workspace:w1': [
          { kind: 'group', id: 'sg' },
          { kind: 'session', id: 's1' },
          { kind: 'session', id: 's2' },
        ],
        'group:sg': [{ kind: 'session', id: 's3' }],
      },
    }
    const input: MountInput = {
      doc,
      workspaces: [workspace('w1', 'Alpha', ['s1', 's2', 's3'])],
      rows: [row('s1', { title: 'One' }), row('s2', { title: 'Two' }), row('s3', { title: 'Three' })],
    }
    const first = mount(input)
    await screen.findByText('One')
    const source = first.view.container.querySelector('[data-row-key="session:s2"]') as HTMLElement
    let target = first.view.container.querySelector('[data-row-key="group:sg"]') as HTMLElement
    rowHeight(target, 34)
    let dataTransfer = dragData()
    fireEvent(source, dragEvent('dragstart', dataTransfer))
    fireEvent(target, dragEvent('dragover', dataTransfer, 17))
    let marker = first.view.container.querySelector('.dwo-drop-marker') as HTMLElement
    expect(marker.getAttribute('data-drop-depth')).toBe('2')
    const s3 = first.view.container.querySelector('[data-row-key="session:s3"]') as HTMLElement
    expect(marker.compareDocumentPosition(s3) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent(target, dragEvent('drop', dataTransfer, 17))
    await waitFor(() => expect(first.posts.length).toBeGreaterThan(0))
    expect(first.posts.at(-1)?.orders['group:sg']).toEqual([
      { kind: 'session', id: 's2' },
      { kind: 'session', id: 's3' },
    ])
    expect(first.posts.at(-1)?.orders['workspace:w1']).toEqual([
      { kind: 'group', id: 'sg' },
      { kind: 'session', id: 's1' },
    ])

    cleanup()
    const second = mount(input)
    await screen.findByText('One')
    target = second.view.container.querySelector('[data-row-key="group:sg"]') as HTMLElement
    const source2 = second.view.container.querySelector('[data-row-key="session:s2"]') as HTMLElement
    rowHeight(target, 34)
    dataTransfer = dragData()
    fireEvent(source2, dragEvent('dragstart', dataTransfer))
    fireEvent(target, dragEvent('dragover', dataTransfer, 33))
    marker = second.view.container.querySelector('.dwo-drop-marker') as HTMLElement
    expect(marker.getAttribute('data-drop-depth')).toBe('1')
    const s3Again = second.view.container.querySelector('[data-row-key="session:s3"]') as HTMLElement
    const s1Row = second.view.container.querySelector('[data-row-key="session:s1"]') as HTMLElement
    // Marker is after the whole expanded group subtree, before the next sibling.
    expect(marker.compareDocumentPosition(s3Again) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy()
    expect(marker.compareDocumentPosition(s1Row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent(target, dragEvent('drop', dataTransfer, 33))
    await waitFor(() => expect(second.posts.length).toBeGreaterThan(0))
    expect(second.posts.at(-1)?.orders['workspace:w1']).toEqual([
      { kind: 'group', id: 'sg' },
      { kind: 'session', id: 's2' },
      { kind: 'session', id: 's1' },
    ])
  })

  it('uses blank-aware workspace container slots and collapsed first-child defaults', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      groups: [{ id: 'sg', name: 'Group' }],
      orders: {
        '': [{ kind: 'workspace', id: 'w1' }],
        'workspace:w1': [
          { kind: 'group', id: 'sg' },
          { kind: 'session', id: 's1' },
          { kind: 'session', id: 's2' },
        ],
        'group:sg': [{ kind: 'session', id: 's3' }],
      },
    }
    const input: MountInput = {
      doc: {
        ...doc,
        orders: {
          ...doc.orders,
          '': [{ kind: 'workspace', id: 'w1' }, { kind: 'workspace', id: 'w2' }],
          'workspace:w2': [{ kind: 'session', id: 's4' }],
        },
      },
      workspaces: [
        workspace('w1', 'Alpha', ['blank', 's1', 's2', 's3']),
        workspace('w2', 'Beta', ['s4']),
      ],
      rows: [
        row('blank', { blank: true, title: '', retainedBy: { mainView: 1 } as SessionSummary['retainedBy'] }),
        row('s1', { title: 'One' }),
        row('s2', { title: 'Two' }),
        row('s3', { title: 'Three' }),
        row('s4', { title: 'Four' }),
      ],
    }
    const { view, posts } = mount(input)
    await screen.findByText('One')
    const workspaceRow = view.container.querySelector('[data-row-key="workspace:w1"]') as HTMLElement
    const source = view.container.querySelector('[data-row-key="session:s2"]') as HTMLElement
    const blank = view.container.querySelector('[data-row-key="session:blank"]') as HTMLElement
    rowHeight(workspaceRow, 34)

    // Upper half of the workspace row -> first movable position, after blank.
    let dataTransfer = dragData()
    fireEvent(source, dragEvent('dragstart', dataTransfer))
    fireEvent(workspaceRow, dragEvent('dragover', dataTransfer, 4))
    let marker = view.container.querySelector('.dwo-drop-marker') as HTMLElement
    expect(marker.getAttribute('data-drop-depth')).toBe('1')
    expect(blank.compareDocumentPosition(marker) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const sgRow = view.container.querySelector('[data-row-key="group:sg"]') as HTMLElement
    expect(marker.compareDocumentPosition(sgRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent(workspaceRow, dragEvent('drop', dataTransfer, 4))
    await waitFor(() => expect(posts.length).toBeGreaterThan(0))
    expect(posts.at(-1)?.orders['workspace:w1']).toEqual([
      { kind: 'session', id: 's2' },
      { kind: 'group', id: 'sg' },
      { kind: 'session', id: 's1' },
    ])

    // Collapse the workspace; lower half still defaults to the first child slot.
    fireEvent.click(workspaceRow)
    expect(workspaceRow.getAttribute('aria-expanded')).toBe('false')
    const sourceOther = view.container.querySelector('[data-row-key="session:s4"]') as HTMLElement
    dataTransfer = dragData()
    fireEvent(sourceOther, dragEvent('dragstart', dataTransfer))
    fireEvent(workspaceRow, dragEvent('dragover', dataTransfer, 30))
    marker = view.container.querySelector('.dwo-drop-marker') as HTMLElement
    expect(marker.getAttribute('data-drop-depth')).toBe('1')
    fireEvent(workspaceRow, dragEvent('drop', dataTransfer, 30))
    const dialog = await screen.findByRole('dialog', { name: messages.moveSessionWorkspaceTitle })
    expect(dialogFacts(dialog).position).toEqual({
      label: messages.moveSessionPositionLabel,
      value: messages.moveSessionWorkspacePositionValue(1),
    })
    fireEvent.click(within(dialog).getByRole('button', { name: messages.cancel }))
    expect(posts.length).toBe(1)
  })

  it('rejects invalid targets and blank drop targets without any insertion marker', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      groups: [{ id: 'work', name: 'Work' }],
      orders: {
        '': [
          { kind: 'group', id: 'work' },
          { kind: 'workspace', id: 'w1' },
        ],
        'workspace:w1': [
          { kind: 'session', id: 's1' },
          { kind: 'session', id: 's2' },
        ],
      },
    }
    const { view, posts } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', ['blank', 's1', 's2'])],
      rows: [
        row('blank', { blank: true, title: '', retainedBy: { mainView: 1 } as SessionSummary['retainedBy'] }),
        row('s1', { title: 'One' }),
        row('s2', { title: 'Two' }),
      ],
    })
    await screen.findByText('One')
    const source = view.container.querySelector('[data-row-key="session:s2"]') as HTMLElement
    const groupRow = view.container.querySelector('[data-row-key="group:work"]') as HTMLElement
    const blankRow = view.container.querySelector('[data-row-key="session:blank"]') as HTMLElement
    rowHeight(groupRow, 34)
    rowHeight(blankRow, 32)
    let dataTransfer = dragData()
    fireEvent(source, dragEvent('dragstart', dataTransfer))
    fireEvent(groupRow, dragEvent('dragover', dataTransfer, 17))
    expect(view.container.querySelector('.dwo-drop-marker')).toBeNull()
    fireEvent(groupRow, dragEvent('drop', dataTransfer, 17))
    // Blank placeholder cannot receive drops either.
    fireEvent(source, dragEvent('dragstart', dataTransfer))
    fireEvent(blankRow, dragEvent('dragover', dataTransfer, 16))
    expect(view.container.querySelector('.dwo-drop-marker')).toBeNull()
    fireEvent(blankRow, dragEvent('drop', dataTransfer, 16))
    // Blank placeholder itself cannot start a drag.
    const blankTransfer = dragData()
    fireEvent(blankRow, dragEvent('dragstart', blankTransfer))
    expect(blankRow.getAttribute('data-dragging')).toBeNull()
    expect(posts).toEqual([])
  })

  it('drops a workspace or group directly within the workspace hierarchy and supports root end', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      groups: [
        { id: 'work', name: 'Work' },
        { id: 'sg', name: 'Sessions' },
      ],
      orders: {
        '': [
          { kind: 'group', id: 'work' },
          { kind: 'workspace', id: 'w1' },
          { kind: 'workspace', id: 'w2' },
        ],
        'group:work': [{ kind: 'workspace', id: 'w3' }],
        'workspace:w1': [
          { kind: 'group', id: 'sg' },
          { kind: 'session', id: 's1' },
        ],
        'group:sg': [{ kind: 'session', id: 's2' }],
        'workspace:w2': [{ kind: 'session', id: 's3' }],
      },
    }
    const { view, posts, services } = mount({
      doc,
      workspaces: [
        workspace('w1', 'Alpha', ['s1', 's2']),
        workspace('w2', 'Beta', ['s3']),
        workspace('w3', 'Gamma', []),
      ],
      rows: [row('s1', { title: 'One' }), row('s2', { title: 'Two' }), row('s3', { title: 'Three' })],
    })
    await screen.findByText('Work')
    const w2Row = view.container.querySelector('[data-row-key="workspace:w2"]') as HTMLElement
    const workRow = view.container.querySelector('[data-row-key="group:work"]') as HTMLElement
    rowHeight(workRow, 34)
    // Workspace w2 into workspace-level group Work.
    let dataTransfer = dragData()
    fireEvent(w2Row, dragEvent('dragstart', dataTransfer))
    fireEvent(workRow, dragEvent('dragover', dataTransfer, 17))
    const marker = view.container.querySelector('.dwo-drop-marker') as HTMLElement
    expect(marker.getAttribute('data-drop-depth')).toBe('1')
    expect(marker.getAttribute('data-drop-cross-workspace')).toBeNull()
    fireEvent(workRow, dragEvent('drop', dataTransfer, 17))
    await waitFor(() => expect(posts.length).toBeGreaterThan(0))
    expect(services.moveSession).not.toHaveBeenCalled()
    expect(posts.at(-1)?.orders['group:work']).toEqual([
      { kind: 'workspace', id: 'w2' },
      { kind: 'workspace', id: 'w3' },
    ])

    // Session-level group can reorder within its own workspace directly.
    const sgRow = view.container.querySelector('[data-row-key="group:sg"]') as HTMLElement
    const w1Row = view.container.querySelector('[data-row-key="workspace:w1"]') as HTMLElement
    rowHeight(w1Row, 34)
    dataTransfer = dragData()
    fireEvent(sgRow, dragEvent('dragstart', dataTransfer))
    fireEvent(w1Row, dragEvent('dragover', dataTransfer, 30))
    fireEvent(w1Row, dragEvent('drop', dataTransfer, 30))
    await waitFor(() => expect(posts.length).toBeGreaterThan(1))
    expect(posts.at(-1)?.orders['workspace:w1']).toEqual([
      { kind: 'session', id: 's1' },
      { kind: 'group', id: 'sg' },
    ])

    // Root tail drop from the list blank area.
    const workAgain = view.container.querySelector('[data-row-key="group:work"]') as HTMLElement
    const list = view.container.querySelector('.dwo-list') as HTMLElement
    dataTransfer = dragData()
    fireEvent(workAgain, dragEvent('dragstart', dataTransfer))
    fireEvent(list, dragEvent('dragover', dataTransfer, 4))
    const rootMarker = view.container.querySelector('.dwo-drop-marker') as HTMLElement
    expect(rootMarker.getAttribute('data-drop-depth')).toBe('0')
    fireEvent(list, dragEvent('drop', dataTransfer, 4))
    await waitFor(() => expect(posts.length).toBeGreaterThan(2))
    expect(posts.at(-1)?.orders['']).toEqual([
      { kind: 'workspace', id: 'w1' },
      { kind: 'group', id: 'work' },
    ])
  })

  it('confirms cross-workspace moves with target group and position, then writes the target tree', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      groups: [{ id: 'g2', name: 'Group B' }],
      orders: {
        '': [
          { kind: 'workspace', id: 'w1' },
          { kind: 'workspace', id: 'w2' },
        ],
        'workspace:w1': [{ kind: 'session', id: 's1' }],
        'workspace:w2': [
          { kind: 'group', id: 'g2' },
          { kind: 'session', id: 's2' },
        ],
        'group:g2': [{ kind: 'session', id: 's3' }],
      },
    }
    const input: MountInput = {
      doc,
      workspaces: [workspace('w1', 'Alpha', ['s1']), workspace('w2', 'Beta', ['s2', 's3'])],
      rows: [
        row('s1', { title: 'Source title' }),
        row('s2', { title: 'Target flat' }),
        row('s3', { title: 'Target grouped' }),
      ],
    }
    const { view, posts, services } = mount(input)
    await screen.findByText('Source title')
    const source = view.container.querySelector('[data-row-key="session:s1"]') as HTMLElement
    const target = view.container.querySelector('[data-row-key="group:g2"]') as HTMLElement
    rowHeight(target, 34)
    let dataTransfer = dragData()
    fireEvent(source, dragEvent('dragstart', dataTransfer))
    fireEvent(target, dragEvent('dragover', dataTransfer, 17))
    const marker = view.container.querySelector('.dwo-drop-marker') as HTMLElement
    expect(marker.getAttribute('data-drop-cross-workspace')).toBe('true')
    expect(marker.getAttribute('data-drop-depth')).toBe('2')
    fireEvent(target, dragEvent('drop', dataTransfer, 17))

    const dialog = await screen.findByRole('dialog', { name: messages.moveSessionWorkspaceTitle })
    expect(dialogFacts(dialog)).toEqual({
      source: { label: messages.moveSessionSourceLabel, value: 'Source title' },
      from: { label: messages.moveSessionFromLabel, value: 'Alpha' },
      to: { label: messages.moveSessionToLabel, value: 'Beta' },
      group: { label: messages.moveSessionGroupLabel, value: 'Group B' },
      position: {
        label: messages.moveSessionPositionLabel,
        value: messages.moveSessionWorkspacePositionValue(1),
      },
    })
    expect(dialog.querySelector('.dwo-dialog-note')).toBeNull()
    expect(within(dialog).queryByText(/原工作区中的会话分组归属将被清除/)).toBeNull()
    expect(dialog.querySelector('[data-dialog-description]')).toBeNull()
    expect(services.moveSession).not.toHaveBeenCalled()
    expect(posts).toEqual([])

    // Cancel writes nothing.
    fireEvent.click(within(dialog).getByRole('button', { name: messages.cancel }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(services.moveSession).not.toHaveBeenCalled()
    expect(posts).toEqual([])

    // Dropping at the end of an expanded target workspace also uses a numbered position.
    const targetWorkspace = view.container.querySelector('[data-row-key="workspace:w2"]') as HTMLElement
    if (targetWorkspace.getAttribute('aria-expanded') !== 'true') fireEvent.click(targetWorkspace)
    expect(targetWorkspace.getAttribute('aria-expanded')).toBe('true')
    rowHeight(targetWorkspace, 34)
    const sourceForEnd = view.container.querySelector('[data-row-key="session:s1"]') as HTMLElement
    dataTransfer = dragData()
    fireEvent(sourceForEnd, dragEvent('dragstart', dataTransfer))
    fireEvent(targetWorkspace, dragEvent('dragover', dataTransfer, 30))
    fireEvent(targetWorkspace, dragEvent('drop', dataTransfer, 30))
    const endDialog = await screen.findByRole('dialog', { name: messages.moveSessionWorkspaceTitle })
    expect(dialogFacts(endDialog).group).toEqual({
      label: messages.moveSessionGroupLabel,
      value: messages.ungroupedTarget,
    })
    expect(dialogFacts(endDialog).position).toEqual({
      label: messages.moveSessionPositionLabel,
      value: messages.moveSessionWorkspacePositionValue(3),
    })
    fireEvent.click(within(endDialog).getByRole('button', { name: messages.cancel }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(services.moveSession).not.toHaveBeenCalled()
    expect(posts).toEqual([])

    // Drag again and confirm: Host move first, then target tree write.
    const sourceAgain = view.container.querySelector('[data-row-key="session:s1"]') as HTMLElement
    const targetAgain = view.container.querySelector('[data-row-key="group:g2"]') as HTMLElement
    dataTransfer = dragData()
    fireEvent(sourceAgain, dragEvent('dragstart', dataTransfer))
    fireEvent(targetAgain, dragEvent('dragover', dataTransfer, 17))
    fireEvent(targetAgain, dragEvent('drop', dataTransfer, 17))
    const dialog2 = await screen.findByRole('dialog', { name: messages.moveSessionWorkspaceTitle })
    fireEvent.click(within(dialog2).getByRole('button', { name: messages.moveSessionAction }))
    await waitFor(() => expect(services.moveSession).toHaveBeenCalledWith(
      sid('s1'),
      'w2',
      { parent: { kind: 'group', id: 'g2' }, index: 0 },
    ))
    await waitFor(() => expect(posts.length).toBe(1))
    const saved = posts[0]!
    expect(saved.orders['workspace:w1']).toBeUndefined()
    expect(saved.orders['group:g2']).toEqual([
      { kind: 'session', id: 's1' },
      { kind: 'session', id: 's3' },
    ])
    expect(saved.orders['workspace:w2']).toEqual([
      { kind: 'group', id: 'g2' },
      { kind: 'session', id: 's2' },
    ])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps the dialog open with raw or localized failure copy and writes nothing when Host move fails', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      orders: {
        '': [
          { kind: 'workspace', id: 'w1' },
          { kind: 'workspace', id: 'w2' },
        ],
        'workspace:w1': [{ kind: 'session', id: 's1' }],
        'workspace:w2': [{ kind: 'session', id: 's2' }],
      },
    }
    const moveSession = vi.fn()
      .mockRejectedValueOnce(new Error('Host refused move.'))
      .mockRejectedValueOnce(Object.assign(new Error('raw workspace detail'), { code: 'workspace-not-found' }))
    const { view, posts } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', ['s1']), workspace('w2', 'Beta', ['s2'])],
      rows: [row('s1', { title: 'Source' }), row('s2', { title: 'Target' })],
      services: { moveSession },
    })
    await screen.findByText('Source')
    const source = view.container.querySelector('[data-row-key="session:s1"]') as HTMLElement
    const target = view.container.querySelector('[data-row-key="workspace:w2"]') as HTMLElement
    rowHeight(target, 34)
    const dataTransfer = dragData()
    fireEvent(source, dragEvent('dragstart', dataTransfer))
    fireEvent(target, dragEvent('dragover', dataTransfer, 17))
    fireEvent(target, dragEvent('drop', dataTransfer, 17))
    const dialog = await screen.findByRole('dialog', { name: messages.moveSessionWorkspaceTitle })
    fireEvent.click(within(dialog).getByRole('button', { name: messages.moveSessionAction }))
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe('Host refused move'))
    expect(screen.getByRole('dialog', { name: messages.moveSessionWorkspaceTitle })).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: messages.moveSessionAction }))
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe(messages.errorWorkspaceMissing))
    expect(screen.getByRole('dialog', { name: messages.moveSessionWorkspaceTitle })).toBeTruthy()
    expect(moveSession).toHaveBeenCalledTimes(2)
    expect(posts).toEqual([])
  })

  it('falls back to ungrouped target workspace display and notice when tree save fails after move', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      groups: [{ id: 'g2', name: 'Group B' }],
      orders: {
        '': [
          { kind: 'workspace', id: 'w1' },
          { kind: 'workspace', id: 'w2' },
        ],
        'workspace:w1': [{ kind: 'session', id: 's1' }],
        'workspace:w2': [
          { kind: 'group', id: 'g2' },
          { kind: 'session', id: 's2' },
        ],
        'group:g2': [{ kind: 'session', id: 's3' }],
      },
    }
    const { view, services, posts } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', ['s1']), workspace('w2', 'Beta', ['s2', 's3'])],
      rows: [
        row('s1', { title: 'Source' }),
        row('s2', { title: 'Target flat' }),
        row('s3', { title: 'Target grouped' }),
      ],
      failGroupSaves: true,
    })
    await screen.findByText('Source')
    const source = view.container.querySelector('[data-row-key="session:s1"]') as HTMLElement
    const target = view.container.querySelector('[data-row-key="group:g2"]') as HTMLElement
    rowHeight(target, 34)
    const dataTransfer = dragData()
    fireEvent(source, dragEvent('dragstart', dataTransfer))
    fireEvent(target, dragEvent('dragover', dataTransfer, 17))
    fireEvent(target, dragEvent('drop', dataTransfer, 17))
    const dialog = await screen.findByRole('dialog', { name: messages.moveSessionWorkspaceTitle })
    fireEvent.click(within(dialog).getByRole('button', { name: messages.moveSessionAction }))
    await waitFor(() => expect(services.moveSession).toHaveBeenCalledWith(
      sid('s1'),
      'w2',
      { parent: { kind: 'group', id: 'g2' }, index: 0 },
    ))
    const notice = await screen.findByRole('alert')
    expect(notice.textContent).toContain(messages.moveTreeWriteFailed)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(posts).toEqual([])
    // Local fallback places the moved session ungrouped at the target workspace head.
    expect(rowKeys(view.container)).toEqual([
      'workspace:w1',
      'workspace:w2',
      'session:s1',
      'group:g2',
      'session:s3',
      'session:s2',
    ])
    expect(screen.getByLabelText(messages.retrySave)).toBeTruthy()
  })

  it('supports right-click moving a session to a workspace with ungrouped default placement', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      groups: [{ id: 'sg', name: 'Original group' }],
      orders: {
        '': [
          { kind: 'workspace', id: 'w1' },
          { kind: 'workspace', id: 'w2' },
        ],
        'workspace:w1': [{ kind: 'group', id: 'sg' }],
        'group:sg': [{ kind: 'session', id: 's1' }],
        'workspace:w2': [{ kind: 'session', id: 's2' }],
      },
    }
    const { view, services, posts } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', ['s1']), workspace('w2', 'Beta', ['s2'])],
      rows: [row('s1', { title: 'Source' }), row('s2', { title: 'Target' })],
    })
    vi.mocked(services.resolveSessionMenu).mockReturnValue(resolveMenu([]) as never)
    await screen.findByText('Source')
    const source = view.container.querySelector('[data-row-key="session:s1"]') as HTMLElement
    fireEvent.contextMenu(source, { clientX: 10, clientY: 10 })
    const moveMenu = await screen.findByRole('menuitem', { name: messages.moveSessionWorkspaceMenu })
    fireEvent.pointerEnter(moveMenu.closest('.dsm-menu-row-wrap')!)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Beta' }))
    const dialog = await screen.findByRole('dialog', { name: messages.moveSessionWorkspaceTitle })
    const facts = dialogFacts(dialog)
    expect(facts.group).toEqual({ label: messages.moveSessionGroupLabel, value: messages.ungroupedTarget })
    expect(facts.from).toEqual({ label: messages.moveSessionFromLabel, value: 'Alpha' })
    expect(facts.to).toEqual({ label: messages.moveSessionToLabel, value: 'Beta' })
    expect(facts.position).toEqual({
      label: messages.moveSessionPositionLabel,
      value: messages.moveSessionWorkspacePositionValue(1),
    })
    expect(dialog.querySelector('.dwo-dialog-note')).toBeNull()
    expect(within(dialog).queryByText(/原工作区中的会话分组归属将被清除/)).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: messages.moveSessionAction }))
    await waitFor(() => expect(services.moveSession).toHaveBeenCalledWith(
      sid('s1'),
      'w2',
      { parent: { kind: 'workspace', id: 'w2' }, index: 0 },
    ))
    await waitFor(() => expect(posts.length).toBe(1))
    expect(posts[0]?.orders['workspace:w2']).toEqual([
      { kind: 'session', id: 's1' },
      { kind: 'session', id: 's2' },
    ])
    expect(posts[0]?.orders['group:sg']).toBeUndefined()
    expect(posts[0]?.orders['workspace:w1']).toEqual([{ kind: 'group', id: 'sg' }])
  })

  it('treats a moved session already placed by reconciliation as success without a target-missing notice', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      orders: {
        '': [
          { kind: 'workspace', id: 'w1' },
          { kind: 'workspace', id: 'w2' },
        ],
        'workspace:w1': [{ kind: 'session', id: 's1' }],
        'workspace:w2': [{ kind: 'session', id: 's2' }],
      },
    }
    const { view, services, posts, workspaceSnapshot, rerender } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', ['s1']), workspace('w2', 'Beta', ['s2'])],
      rows: [row('s1', { title: 'Source' }), row('s2', { title: 'Target' })],
    })
    vi.mocked(services.resolveSessionMenu).mockReturnValue(resolveMenu([]) as never)
    await screen.findByText('Source')
    const source = view.container.querySelector('[data-row-key="session:s1"]') as HTMLElement
    fireEvent.contextMenu(source, { clientX: 10, clientY: 10 })
    const moveMenu = await screen.findByRole('menuitem', { name: messages.moveSessionWorkspaceMenu })
    fireEvent.pointerEnter(moveMenu.closest('.dsm-menu-row-wrap')!)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Beta' }))
    await screen.findByRole('dialog', { name: messages.moveSessionWorkspaceTitle })

    // The official workspace snapshot catches up while the move confirmation
    // is open; reconciliation has already placed s1 at Beta's first slot.
    workspaceSnapshot.items = [workspace('w1', 'Alpha', []), workspace('w2', 'Beta', ['s1', 's2'])]
    rerender()
    await waitFor(() => expect(posts.length).toBe(1))
    expect(posts[0]?.orders['workspace:w2']).toEqual([
      { kind: 'session', id: 's1' },
      { kind: 'session', id: 's2' },
    ])
    expect(posts[0]?.orders['workspace:w1']).toBeUndefined()
    expect(screen.queryByRole('alert')).toBeNull()

    const dialog = screen.getByRole('dialog', { name: messages.moveSessionWorkspaceTitle })
    fireEvent.click(within(dialog).getByRole('button', { name: messages.moveSessionAction }))
    await waitFor(() => expect(services.moveSession).toHaveBeenCalledWith(
      sid('s1'),
      'w2',
      { parent: { kind: 'workspace', id: 'w2' }, index: 0 },
    ))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(posts.length).toBe(1)
    expect(rowKeys(view.container)).toEqual([
      'workspace:w1',
      'workspace:w2',
      'session:s1',
      'session:s2',
    ])
  })

  it('adopts the Host canonical snapshot from a single-phase move without a second POST', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      revision: 1,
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
    const moved: GroupDocument = {
      ...emptyGroupDocument(),
      revision: 4,
      groups: [{ id: 'g2', name: 'Group B' }],
      orders: {
        '': [
          { kind: 'workspace', id: 'w1' },
          { kind: 'workspace', id: 'w2' },
        ],
        'workspace:w2': [
          { kind: 'session', id: 's1' },
          { kind: 'group', id: 'g2' },
        ],
      },
    }
    const moveSession = vi.fn(async () => ({
      result: { ok: true, moved: true },
      snapshot: {
        doc: moved,
        ownership: [
          { workspaceId: 'w1', sessionIds: [] },
          { workspaceId: 'w2', sessionIds: ['s1'] },
        ],
      },
    }))
    const { view, posts, services } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', ['s1']), workspace('w2', 'Beta', [])],
      rows: [row('s1', { title: 'Source' })],
      services: { moveSession },
    })
    vi.mocked(services.resolveSessionMenu).mockReturnValue(resolveMenu([]) as never)
    await screen.findByText('Source')
    const source = view.container.querySelector('[data-row-key="session:s1"]') as HTMLElement
    fireEvent.contextMenu(source, { clientX: 10, clientY: 10 })
    const moveMenu = await screen.findByRole('menuitem', { name: messages.moveSessionWorkspaceMenu })
    fireEvent.pointerEnter(moveMenu.closest('.dsm-menu-row-wrap')!)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Beta' }))
    const dialog = await screen.findByRole('dialog', { name: messages.moveSessionWorkspaceTitle })
    fireEvent.click(within(dialog).getByRole('button', { name: messages.moveSessionAction }))
    await waitFor(() => expect(moveSession).toHaveBeenCalledWith(
      sid('s1'),
      'w2',
      { parent: { kind: 'workspace', id: 'w2' }, index: 0 },
    ))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(posts).toEqual([])
    expect(screen.queryByRole('alert')).toBeNull()
    expect(rowKeys(view.container)).toEqual([
      'workspace:w1',
      'workspace:w2',
      'session:s1',
      'group:g2',
    ])
  })

  it('defers reconciliation writes while a session move is in flight', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      revision: 1,
      orders: {
        '': [
          { kind: 'workspace', id: 'w1' },
          { kind: 'workspace', id: 'w2' },
        ],
        'workspace:w1': [{ kind: 'session', id: 's1' }],
        'workspace:w2': [],
      },
    }
    const moved: GroupDocument = {
      ...emptyGroupDocument(),
      revision: 4,
      orders: {
        '': [
          { kind: 'workspace', id: 'w1' },
          { kind: 'workspace', id: 'w2' },
        ],
        'workspace:w1': [],
        'workspace:w2': [{ kind: 'session', id: 's1' }],
      },
    }
    let resolveMove!: (value: {
      result: { ok: boolean }
      snapshot: GroupsSnapshot
    }) => void
    const moveSession = vi.fn(() => new Promise<{
      result: { ok: boolean }
      snapshot: GroupsSnapshot
    }>((resolve) => { resolveMove = resolve }))
    const mounted = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', ['s1']), workspace('w2', 'Beta', [])],
      rows: [row('s1', { title: 'Moving' })],
      services: { moveSession },
    })
    await screen.findByText('Moving')
    vi.mocked(mounted.services.resolveSessionMenu).mockReturnValue(resolveMenu([]) as never)
    const source = mounted.view.container.querySelector('[data-row-key="session:s1"]') as HTMLElement
    fireEvent.contextMenu(source, { clientX: 10, clientY: 10 })
    const moveMenu = await screen.findByRole('menuitem', { name: messages.moveSessionWorkspaceMenu })
    fireEvent.pointerEnter(moveMenu.closest('.dsm-menu-row-wrap')!)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Beta' }))
    const dialog = await screen.findByRole('dialog', { name: messages.moveSessionWorkspaceTitle })
    fireEvent.click(within(dialog).getByRole('button', { name: messages.moveSessionAction }))
    await waitFor(() => expect(moveSession).toHaveBeenCalledTimes(1))

    // The official workspace snapshot catches up while the Host move request
    // is still pending. Reconciliation must wait for the canonical snapshot.
    mounted.workspaceSnapshot.items = [
      workspace('w1', 'Alpha', []),
      workspace('w2', 'Beta', ['s1']),
    ]
    mounted.rerender()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(mounted.posts).toEqual([])
    expect(screen.getByRole('dialog', { name: messages.moveSessionWorkspaceTitle })).toBeTruthy()

    resolveMove({
      result: { ok: true },
      snapshot: {
        doc: moved,
        ownership: [
          { workspaceId: 'w1', sessionIds: [] },
          { workspaceId: 'w2', sessionIds: ['s1'] },
        ],
      },
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(mounted.posts).toEqual([])
    expect(rowKeys(mounted.view.container)).toEqual([
      'workspace:w1',
      'workspace:w2',
      'session:s1',
    ])
  })
})

describe('search mode', () => {
  it('shows flat matching sessions only, disables drag sorting and renders no empty placeholder', async () => {
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      groups: [{ id: 'sg', name: 'Group' }],
      orders: {
        '': [{ kind: 'workspace', id: 'w1' }, { kind: 'session', id: 'u1' }],
        'workspace:w1': [
          { kind: 'group', id: 'sg' },
          { kind: 'session', id: 's1' },
          { kind: 'session', id: 's2' },
        ],
        'group:sg': [{ kind: 'session', id: 's3' }],
      },
    }
    const { view, posts } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', ['s1', 's2', 's3'])],
      rows: [
        row('s1', { title: 'Alpha note' }),
        row('s2', { title: 'Beta note' }),
        row('s3', { title: 'Alpha nested' }),
        row('u1', { title: 'Alpha unowned' }),
      ],
    })
    await screen.findByText('Alpha note')
    const searchInput = screen.getByPlaceholderText(messages.search)
    fireEvent.change(searchInput, { target: { value: 'alpha' } })
    await waitFor(() => expect(rowKeys(view.container)).toEqual([
      'session:s3',
      'session:s1',
      'session:u1',
    ]))
    expect(view.container.querySelector('[data-row-key="workspace:w1"]')).toBeNull()
    expect(view.container.querySelector('[data-row-key="group:sg"]')).toBeNull()
    // Search rows cannot start drags or receive markers.
    const source = view.container.querySelector('[data-row-key="session:s1"]') as HTMLElement
    expect(source.getAttribute('draggable')).toBe('false')
    const dataTransfer = dragData()
    fireEvent(source, dragEvent('dragstart', dataTransfer))
    fireEvent(source, dragEvent('dragover', dataTransfer, 4))
    expect(view.container.querySelector('.dwo-drop-marker')).toBeNull()
    expect(posts).toEqual([])

    fireEvent.change(searchInput, { target: { value: 'zzzz' } })
    await waitFor(() => expect(rowKeys(view.container)).toEqual([]))
    expect(view.container.querySelector('.dwo-empty')).toBeNull()
    expect(screen.queryByText(messages.loading)).toBeNull()
    fireEvent.change(searchInput, { target: { value: '' } })
    await waitFor(() => expect(view.container.querySelector('[data-row-key="workspace:w1"]')).toBeTruthy())
    expect(posts).toEqual([])
  })
})

describe('sidebar section scroller contract', () => {
  it('binds the wide list to the shell section scroller and keeps the viewport-height CSS contract', async () => {
    const { view, bindScrollerRef } = mount(richInput())
    await screen.findByText('Inside nested')
    const list = view.container.querySelector('.dwo-list')
    expect(list).not.toBeNull()
    expect(bindScrollerRef).toHaveBeenCalledWith(list)
    expect(STYLES).toMatch(/\.dwo-browse:not\(\.rail\)\s*\{[^}]*max-height:\s*100cqh/)
    expect(STYLES).toMatch(/\.dwo-browse:not\(\.rail\):has\(\.dwo-search\.open\)\s*\{[^}]*height:\s*100cqh/)
    view.unmount()
    expect(bindScrollerRef).toHaveBeenLastCalledWith(null)
  })
})

describe('virtualized rendering', () => {
  it('mounts only the visible tree window, pins the drag source and virtualizes flat search results', async () => {
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(170)
    const total = 200
    const ids = Array.from({ length: total }, (_, index) => `s${index}`)
    const doc: GroupDocument = {
      ...emptyGroupDocument(),
      orders: {
        '': [{ kind: 'workspace', id: 'w1' }],
        'workspace:w1': ids.map(id => ({ kind: 'session' as const, id })),
      },
    }
    const { view } = mount({
      doc,
      workspaces: [workspace('w1', 'Alpha', ids)],
      rows: ids.map(id => row(id, { title: `Session ${id}` })),
    })
    await screen.findByText('Session s0')
    expect(view.container.querySelector('[data-row-key="session:s0"]')).toBeTruthy()
    expect(view.container.querySelector(`[data-row-key="session:s${total - 1}"]`)).toBeNull()
    expect(view.container.querySelectorAll('.dwo-session-row').length).toBeLessThan(total)

    const list = view.container.querySelector('.dwo-list') as HTMLElement
    const source = view.container.querySelector('[data-row-key="session:s0"]') as HTMLElement
    const dataTransfer = dragData()
    fireEvent(source, dragEvent('dragstart', dataTransfer))
    list.scrollTop = 3000
    fireEvent.scroll(list)
    await waitFor(() => expect(view.container.querySelector('[data-row-key="session:s90"]')).toBeTruthy())
    expect(view.container.querySelector('[data-row-key="session:s0"]')).toBeTruthy()
    expect(source.getAttribute('data-dragging')).toBe('true')

    fireEvent(source, dragEvent('dragend', dataTransfer))
    await waitFor(() => expect(view.container.querySelector('[data-row-key="session:s0"]')).toBeNull())

    list.scrollTop = 0
    fireEvent.scroll(list)
    await waitFor(() => expect(view.container.querySelector('[data-row-key="session:s0"]')).toBeTruthy())
    fireEvent.change(screen.getByPlaceholderText(messages.search), { target: { value: 'Session' } })
    await waitFor(() => {
      expect(view.container.querySelector('[data-row-key="session:s0"]')).toBeTruthy()
      expect(view.container.querySelector(`[data-row-key="session:s${total - 1}"]`)).toBeNull()
    })
    expect(view.container.querySelectorAll('.dwo-session-row').length).toBeLessThan(total)
    expect(view.container.querySelector('[data-row-key="workspace:w1"]')).toBeNull()
  })
})
