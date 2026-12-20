/**
 * Host-document persistence and authoritative facts for the unified browser.
 *
 * This hook owns the single mutable write chain, the last optimistic document,
 * the Host revision used for compare-and-swap, and the ownership facts returned
 * by the Host. The component renders projections; it never holds a second copy
 * of the document truth or queues writes itself.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  emptyGroupDocument,
  type GroupDocument,
  type GroupsSnapshot,
  type WorkspaceOwnership,
} from '../shared/contract.ts'
import { loadGroupDocument, pollGroupDocument, saveGroupDocument, type SaveOutcome } from './groups.ts'

/** Delay between conditional Host revision probes while the page is visible. */
export const SYNC_INTERVAL_MS = 2_000

/** Minimal session catalog surface needed to snapshot known session ids. */
export interface HostTreeSessionCatalog {
  readonly ids: readonly unknown[]
}

/** Minimal workspace snapshot surface needed to capture observed ownership. */
export interface HostTreeWorkspaceSnapshot {
  readonly workspaceId: unknown
  readonly sessionIds: readonly unknown[]
}

/** Options supplied by the browser for conflict copy and notice presentation. */
export interface HostTreeOptions {
  readonly saveConflictMessage: string
  readonly onNotice: (message: string) => void
  /** Interaction gate: remote snapshots wait while a drag, menu, dialog or flow is active. */
  readonly canAcceptRemote?: () => boolean
  /** Override probe cadence for tests; 0 disables automatic sync. */
  readonly syncIntervalMs?: number
}

/** State and operations owned by the Host-document hook. */
export interface HostTreeState {
  readonly doc: GroupDocument | undefined
  readonly hostOwnership: readonly WorkspaceOwnership[]
  readonly factsKnownSessionIds: ReadonlySet<string>
  readonly factsSnapshotOwners: ReadonlyMap<string, string>
  readonly loadError: string | undefined
  readonly hostSaved: boolean
  readonly saveFailed: boolean
  readonly saveError: string | undefined
  /** Clear the load error while keeping the tree read-only until a refresh. */
  readonly clearLoadError: () => void
  /** Latest optimistic document, including a just-queued change. */
  readonly latestDocument: () => GroupDocument | undefined
  /** Queue one full-document save with CAS revision tracking. */
  readonly persist: (next: GroupDocument) => Promise<SaveOutcome>
  /** Adopt a Host canonical snapshot (load, conflict, move, delete). */
  readonly adoptHostSnapshot: (snapshot: GroupsSnapshot, etag?: string) => void
  /** Replace the local optimistic document without saving (degraded fallback). */
  readonly setLocalDocument: (next: GroupDocument) => void
  /** Retry the last optimistic document after a failed save. */
  readonly retrySave: () => void
}

/**
 * Own the Host tree document, its serialized write chain and Host facts.
 * @param list - session catalog used only to snapshot the ids known at fact time.
 * @param workspaces - official workspace snapshot used as the observed owner baseline.
 * @param options - conflict message and notice callback.
 * @returns document state and operations for the browser component.
 */
export function useHostTree(
  list: HostTreeSessionCatalog,
  workspaces: readonly HostTreeWorkspaceSnapshot[],
  options: HostTreeOptions,
): HostTreeState {
  const [doc, setDoc] = useState<GroupDocument | undefined>(undefined)
  const [hostOwnership, setHostOwnership] = useState<readonly WorkspaceOwnership[]>([])
  const [factsKnownSessionIds, setFactsKnownSessionIds] = useState<ReadonlySet<string>>(new Set())
  const [factsSnapshotOwners, setFactsSnapshotOwners] = useState<ReadonlyMap<string, string>>(new Map())
  const [loadError, setLoadError] = useState<string | undefined>(undefined)
  const [hostSaved, setHostSaved] = useState(true)
  const [saveFailed, setSaveFailed] = useState(false)
  const [saveError, setSaveError] = useState<string | undefined>(undefined)

  const writeTail = useRef<Promise<SaveOutcome>>(Promise.resolve({
    ok: true,
    snapshot: { doc: emptyGroupDocument(), ownership: [] },
  }))
  const lastDocument = useRef<GroupDocument | undefined>(undefined)
  const loadedRef = useRef(false)
  const serverRevisionRef = useRef(0)
  const syncEtagRef = useRef<string | undefined>(undefined)
  const queuedSeqRef = useRef(0)
  const cancelledThroughRef = useRef(0)
  const writesInFlightRef = useRef(0)
  const hostSavedRef = useRef(hostSaved)
  hostSavedRef.current = hostSaved
  const listRef = useRef(list)
  listRef.current = list
  const workspacesRef = useRef(workspaces)
  workspacesRef.current = workspaces
  const { saveConflictMessage, onNotice } = options
  const canAcceptRemoteRef = useRef(options.canAcceptRemote)
  canAcceptRemoteRef.current = options.canAcceptRemote
  const syncIntervalMs = options.syncIntervalMs ?? SYNC_INTERVAL_MS

  const applyHostFacts = useCallback((snapshot: GroupsSnapshot, etag?: string, allowRollback = false): boolean => {
    // Out-of-order write/session responses may carry an older accepted
    // revision than one already adopted. Only an authoritative poll or the
    // initial load may deliberately roll back to a reset Host timeline.
    if (!allowRollback && snapshot.doc.revision < serverRevisionRef.current) return false
    serverRevisionRef.current = snapshot.doc.revision
    if (etag !== undefined) syncEtagRef.current = etag
    setHostOwnership(snapshot.ownership)
    const known = new Set(listRef.current.ids.map(id => String(id)))
    for (const workspace of snapshot.ownership) {
      for (const id of workspace.sessionIds) known.add(String(id))
    }
    for (const refs of Object.values(snapshot.doc.orders)) {
      for (const ref of refs) {
        if (ref.kind === 'session') known.add(ref.id)
      }
    }
    setFactsKnownSessionIds(known)
    const observed = new Map<string, string>()
    for (const workspace of workspacesRef.current) {
      const workspaceId = String(workspace.workspaceId)
      for (const raw of workspace.sessionIds) {
        const id = String(raw)
        if (!observed.has(id)) observed.set(id, workspaceId)
      }
    }
    setFactsSnapshotOwners(observed)
    return true
  }, [])

  const adoptSnapshot = useCallback((
    snapshot: GroupsSnapshot,
    etag?: string,
    allowRollback = false,
  ): boolean => {
    if (!applyHostFacts(snapshot, etag, allowRollback)) return false
    lastDocument.current = snapshot.doc
    setDoc(snapshot.doc)
    return true
  }, [applyHostFacts])

  const adoptHostSnapshot = useCallback((snapshot: GroupsSnapshot, etag?: string): void => {
    adoptSnapshot(snapshot, etag)
  }, [adoptSnapshot])

  const setLocalDocument = useCallback((next: GroupDocument): void => {
    lastDocument.current = next
    setDoc(next)
  }, [])

  // Load the authoritative document from the Host; localStorage holds only
  // disclosure preferences and is never a fallback for tree ordering.
  useEffect(() => {
    let live = true
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let warned = false
    const load = async (): Promise<void> => {
      const outcome = await loadGroupDocument()
      if (!live) return
      if (outcome.ok) {
        loadedRef.current = true
        setLoadError(undefined)
        adoptSnapshot(outcome.snapshot, outcome.etag, true)
        return
      }
      // Keep the tree unloaded so reconciliation and later edits cannot POST
      // a fresh document over the Host file that just failed validation.
      const empty = emptyGroupDocument()
      lastDocument.current = empty
      setDoc(empty)
      setLoadError(outcome.detail)
      if (!warned) {
        warned = true
        console.warn('dsh-workspace-manager: loading the group tree failed:', outcome.detail)
      }
      // Transport failures, restarts and transient gateway errors are worth
      // retrying; malformed stored documents stay fail-closed without a loop.
      if (outcome.retryable === true) {
        retryTimer = setTimeout(() => { void load() }, syncIntervalMs > 0 ? syncIntervalMs : SYNC_INTERVAL_MS)
      }
    }
    void load()
    return () => {
      live = false
      if (retryTimer !== undefined) clearTimeout(retryTimer)
    }
  }, [adoptSnapshot, syncIntervalMs])

  // Conditional snapshot probes keep another device's accepted tree visible
  // without downloading the full document on every tick. The Host ETag covers
  // both the tree revision and authoritative ownership; unchanged snapshots
  // answer 304, while either kind of change yields one full canonical snapshot.
  // Checks before and after the request prevent stale responses from replacing
  // optimistic writes or interrupting an active drag/menu/dialog interaction.
  useEffect(() => {
    if (syncIntervalMs <= 0) return
    let disposed = false
    let inFlight = false
    const blockedByInteraction = (): boolean => {
      const allowed = canAcceptRemoteRef.current
      return allowed !== undefined && !allowed()
    }
    const poll = async (): Promise<void> => {
      if (disposed || inFlight || !loadedRef.current) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (writesInFlightRef.current > 0 || !hostSavedRef.current || blockedByInteraction()) return
      const revision = serverRevisionRef.current
      const etag = syncEtagRef.current
      inFlight = true
      try {
        const outcome = await pollGroupDocument(etag)
        if (disposed || outcome.kind === 'unchanged' || !outcome.result.ok) return
        if (!loadedRef.current || writesInFlightRef.current > 0 || !hostSavedRef.current) return
        if (blockedByInteraction() || serverRevisionRef.current !== revision) return
        const next = outcome.result.snapshot
        if (next.doc.revision === revision && outcome.result.etag === etag) return
        // A 200 with a new ETag is the authoritative Host snapshot. Adopt even
        // a lower revision, which means the Host data was deliberately reset
        // or restored; otherwise this tab would reject every future probe.
        adoptSnapshot(next, outcome.result.etag, true)
      } finally {
        inFlight = false
      }
    }
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') void poll()
    }
    const timer = setInterval(() => { void poll() }, syncIntervalMs)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    return () => {
      disposed = true
      clearInterval(timer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [adoptSnapshot, syncIntervalMs])

  const persist = useCallback((next: GroupDocument): Promise<SaveOutcome> => {
    if (!loadedRef.current) {
      return Promise.resolve({
        ok: true,
        snapshot: { doc: next, ownership: [] },
      })
    }
    lastDocument.current = next
    setDoc(next)
    setHostSaved(false)
    setSaveFailed(false)
    setSaveError(undefined)
    queuedSeqRef.current += 1
    const seq = queuedSeqRef.current
    writesInFlightRef.current += 1
    const run = writeTail.current.then(async (): Promise<SaveOutcome> => {
      if (seq <= cancelledThroughRef.current) {
        return {
          ok: false,
          detail: 'queued save cancelled after an earlier revision conflict',
          code: 'revision-conflict',
        }
      }
      const result = await saveGroupDocument(next, serverRevisionRef.current)
      if (result.ok) {
        // A newer snapshot may already have arrived out of band (for example a
        // session move response). Never let this delayed success regress it.
        const staleSuccess = result.snapshot.doc.revision < serverRevisionRef.current
        if (!staleSuccess) applyHostFacts(result.snapshot, result.etag)
        if (writeTail.current === run) {
          if (!staleSuccess) {
            lastDocument.current = result.snapshot.doc
            setDoc(result.snapshot.doc)
          }
          setHostSaved(true)
          setSaveFailed(false)
          setSaveError(undefined)
        }
        return result
      }
      if (result.code === 'revision-conflict' && result.snapshot !== undefined) {
        // All writes already queued behind this stale revision are based on
        // the same overwritten view. Stop them from silently replacing the
        // other tab's changes; load the canonical snapshot and ask to retry.
        cancelledThroughRef.current = Math.max(cancelledThroughRef.current, queuedSeqRef.current)
        if (result.snapshot.doc.revision >= serverRevisionRef.current) {
          applyHostFacts(result.snapshot, result.etag)
          lastDocument.current = result.snapshot.doc
          setDoc(result.snapshot.doc)
        }
        setHostSaved(true)
        setSaveFailed(false)
        setSaveError(undefined)
        onNotice(saveConflictMessage)
        return result
      }
      if (writeTail.current === run) {
        setHostSaved(false)
        setSaveFailed(true)
        setSaveError(result.detail)
      }
      return result
    })
    writeTail.current = run
    const settle = (): void => {
      writesInFlightRef.current = Math.max(0, writesInFlightRef.current - 1)
    }
    void run.then(settle, settle)
    return run
  }, [applyHostFacts, onNotice, saveConflictMessage])

  const retrySave = useCallback(() => {
    const next = lastDocument.current
    if (next !== undefined) void persist(next)
  }, [persist])

  const clearLoadError = useCallback(() => { setLoadError(undefined) }, [])
  const latestDocument = useCallback(() => lastDocument.current, [])

  return {
    doc,
    hostOwnership,
    factsKnownSessionIds,
    factsSnapshotOwners,
    loadError,
    hostSaved,
    saveFailed,
    saveError,
    clearLoadError,
    latestDocument,
    persist,
    adoptHostSnapshot,
    setLocalDocument,
    retrySave,
  }
}
