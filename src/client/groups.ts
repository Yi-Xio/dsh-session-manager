/**
 * Client transport for the unified tree document plus disclosure preferences.
 *
 * The Host routes are the sole authorities for the tree document and explicit
 * folded/expanded choices; `localStorage` only caches those UI choices and
 * never stores ordering or ownership.
 * Shared tree helpers are imported directly from `src/shared/`; this module
 * stays focused on the two Host transports and their local disclosure cache.
 */
import {
  EXPANSION_ROUTE,
  GROUP_ROUTE,
  normalizeExpansionState,
  normalizeExpansionSnapshot,
  normalizeGroupsSnapshot,
  type ExpansionSnapshot,
  type ExpansionState,
  type ExpansionWriteRequest,
  type GroupDocument,
  type GroupsSnapshot,
  type GroupsWriteRequest,
} from '../shared/contract.ts'

/** Mirror key for explicit disclosure choices. */
export const EXPANSION_STORAGE_KEY = 'dshWorkspaceManager.expansion'

/** Result of loading the authoritative Host document. */
export type LoadOutcome =
  | { ok: true; snapshot: GroupsSnapshot; etag?: string }
  | { ok: false; detail: string; retryable?: boolean }

/** Outcome of one conditional sync probe. */
export type PollOutcome =
  | { kind: 'unchanged' }
  | { kind: 'changed'; result: LoadOutcome }

async function readLoadedSnapshot(response: Response): Promise<LoadOutcome> {
  if (!response.ok) {
    let detail = `HTTP ${String(response.status)}`
    try {
      const body = await response.text()
      if (body !== '') detail += `: ${body.slice(0, 300)}`
    } catch {
      // Keep the status as the detail.
    }
    const retryable = response.status === 429 || (response.status >= 502 && response.status <= 504)
    return { ok: false, detail, retryable }
  }
  const raw = await readJson(response)
  const snapshot = normalizeGroupsSnapshot(raw)
  if (snapshot === null) return { ok: false, detail: 'stored group snapshot is invalid' }
  const etag = readEtag(response)
  return { ok: true, snapshot, ...(etag === undefined ? {} : { etag }) }
}

function readEtag(response: Response): string | undefined {
  try {
    const value = response.headers?.get?.('etag')
    return typeof value === 'string' && value !== '' ? value : undefined
  } catch {
    return undefined
  }
}

/** Load the tree document from the Host route. */
export async function loadGroupDocument(): Promise<LoadOutcome> {
  try {
    return await readLoadedSnapshot(await fetch(GROUP_ROUTE, { cache: 'no-store' }))
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error), retryable: true }
  }
}

/**
 * Probe for a newer Host document revision with an HTTP validator. A 304 has
 * no body; only a changed canonical snapshot is returned for adoption.
 * @param etag - opaque validator from the currently adopted snapshot.
 * @returns unchanged or the changed load result.
 */
export async function pollGroupDocument(etag?: string): Promise<PollOutcome> {
  try {
    const response = await fetch(GROUP_ROUTE, {
      cache: 'no-store',
      ...(etag === undefined ? {} : { headers: { 'if-none-match': etag } }),
    })
    if (response.status === 304) return { kind: 'unchanged' }
    return { kind: 'changed', result: await readLoadedSnapshot(response) }
  } catch (error) {
    return {
      kind: 'changed',
      result: { ok: false, detail: error instanceof Error ? error.message : String(error), retryable: true },
    }
  }
}

/** Result of reading the Host-owned disclosure snapshot. */
export type ExpansionLoadOutcome =
  | { ok: true; snapshot: ExpansionSnapshot; etag?: string }
  | { ok: false; detail: string }

/** Outcome of one conditional disclosure probe. */
export type ExpansionPollOutcome =
  | { kind: 'unchanged' }
  | { kind: 'changed'; result: ExpansionLoadOutcome }

async function readLoadedExpansion(response: Response): Promise<ExpansionLoadOutcome> {
  if (!response.ok) {
    let detail = `HTTP ${String(response.status)}`
    try {
      const body = await response.text()
      if (body !== '') detail += `: ${body.slice(0, 300)}`
    } catch {
      // Keep the status as the detail.
    }
    return { ok: false, detail }
  }
  const raw = await readJson(response)
  const snapshot = normalizeExpansionSnapshot(raw)
  if (snapshot === null) return { ok: false, detail: 'stored expansion snapshot is invalid' }
  const etag = readEtag(response)
  return { ok: true, snapshot, ...(etag === undefined ? {} : { etag }) }
}

/**
 * Read or conditionally probe the Host-owned disclosure map. A 304 means the
 * version is unchanged; a 200 carries the full whole-map snapshot.
 * @param etag - opaque validator from the currently adopted preference snapshot.
 * @returns unchanged or the changed load result.
 */
export async function pollExpansionDocument(etag?: string): Promise<ExpansionPollOutcome> {
  try {
    const response = await fetch(EXPANSION_ROUTE, {
      cache: 'no-store',
      ...(etag === undefined ? {} : { headers: { 'if-none-match': etag } }),
    })
    if (response.status === 304) return { kind: 'unchanged' }
    return { kind: 'changed', result: await readLoadedExpansion(response) }
  } catch (error) {
    return {
      kind: 'changed',
      result: { ok: false, detail: error instanceof Error ? error.message : String(error) },
    }
  }
}

/** Unconditionally publish the whole disclosure map; the latest accepted write wins. */
export async function saveExpansionDocument(expansion: ExpansionState): Promise<ExpansionLoadOutcome> {
  try {
    const response = await fetch(EXPANSION_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expansion } satisfies ExpansionWriteRequest),
    })
    return await readLoadedExpansion(response)
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) }
  }
}

/** The Host's answer to one full-document write. */
export type SaveOutcome =
  | { ok: true; snapshot: GroupsSnapshot; etag?: string }
  | { ok: false; detail: string; code?: string; snapshot?: GroupsSnapshot; etag?: string }

/** Read a JSON body without letting a missing/empty test double mask the status. */
async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return undefined
  }
}

/** Persist the tree document through the Host route. */
export async function saveGroupDocument(doc: GroupDocument, expectedRevision: number): Promise<SaveOutcome> {
  try {
    const response = await fetch(GROUP_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision, doc } satisfies GroupsWriteRequest),
    })
    const parsed = await readJson(response)
    if (response.ok) {
      const snapshot = normalizeGroupsSnapshot(parsed)
      if (snapshot === null) return { ok: false, detail: 'Host returned an invalid group snapshot' }
      const etag = readEtag(response)
      return { ok: true, snapshot, ...(etag === undefined ? {} : { etag }) }
    }
    if (parsed !== null && typeof parsed === 'object') {
      const body = parsed as { error?: { code?: unknown; message?: unknown }; snapshot?: unknown }
      if (response.status === 409 && body.error?.code === 'revision-conflict') {
        const snapshot = normalizeGroupsSnapshot(body.snapshot)
        const detail = typeof body.error.message === 'string' && body.error.message !== ''
          ? body.error.message
          : 'HTTP 409: revision-conflict'
        const etag = readEtag(response)
        return {
          ok: false,
          code: 'revision-conflict',
          detail,
          ...(snapshot === null ? {} : { snapshot }),
          ...(etag === undefined ? {} : { etag }),
        }
      }
    }
    let detail = `HTTP ${String(response.status)}`
    if (parsed !== null && typeof parsed === 'object') {
      const message = (parsed as { error?: { message?: unknown } }).error?.message
      if (typeof message === 'string' && message !== '') detail += `: ${message.slice(0, 300)}`
    } else {
      try {
        const body = await response.text()
        if (body !== '') detail += `: ${body.slice(0, 300)}`
      } catch {
        // Keep the status as the detail.
      }
    }
    console.warn('dsh-workspace-manager: the Host refused the group document:', detail)
    return { ok: false, detail }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    console.warn('dsh-workspace-manager: the Host save failed:', detail)
    return { ok: false, detail }
  }
}

/** Read the disclosure choices from localStorage. */
export function loadExpansion(): ExpansionState {
  try {
    const raw = localStorage.getItem(EXPANSION_STORAGE_KEY)
    if (raw === null) return {}
    return normalizeExpansionState(JSON.parse(raw)) ?? {}
  } catch {
    return {}
  }
}

/** Keep only disclosure choices whose node still exists. */
export function pruneExpansion(state: ExpansionState, liveKeys: ReadonlySet<string>): ExpansionState {
  const stale = Object.keys(state).filter(key => !liveKeys.has(key))
  if (stale.length === 0) return state
  const next: Record<string, boolean> = {}
  for (const [key, value] of Object.entries(state)) if (liveKeys.has(key)) next[key] = value
  return next
}

/** Mirror the disclosure choices for the next reload. */
export function saveExpansion(next: ExpansionState): void {
  try {
    localStorage.setItem(EXPANSION_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // Private mode: choices do not survive the reload.
  }
}
