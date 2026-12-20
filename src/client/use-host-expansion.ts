/**
 * Host-synchronized disclosure preferences for the sidebar tree.
 *
 * The whole explicit map is a last-write-wins value independent from the group
 * document revision. localStorage remains an immediate local cache; a fresh
 * Host or another device is authoritative once the protocol snapshot arrives.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ExpansionState } from '../shared/contract.ts'
import {
  loadExpansion,
  pollExpansionDocument,
  saveExpansion,
  saveExpansionDocument,
} from './groups.ts'

/** Delay between conditional disclosure probes while the page is visible. */
export const EXPANSION_SYNC_INTERVAL_MS = 2_000

/** Dependencies that can pause remote preference adoption during interaction. */
export interface HostExpansionOptions {
  /** Same interaction gate as tree snapshots: defer remote changes while a drag/menu/dialog owns the UI. */
  readonly canAcceptRemote?: () => boolean
  /** Override probe cadence for tests; 0 disables automatic polling. */
  readonly syncIntervalMs?: number
}

/** Current disclosure map plus the explicit local replacement operation. */
export interface HostExpansionState {
  readonly expansion: ExpansionState
  /** Immediately persist a local explicit choice and publish it to the Host. */
  readonly updateExpansion: (next: ExpansionState) => void
}

function sameExpansion(left: ExpansionState, right: ExpansionState): boolean {
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every(key => Object.prototype.hasOwnProperty.call(right, key) && left[key] === right[key])
}

function isEmptyExpansion(expansion: ExpansionState): boolean {
  return Object.keys(expansion).length === 0
}

/**
 * Own disclosure state with optimistic local persistence and Host convergence.
 * Local explicit actions serialize as whole-map POSTs. A failed publish stays
 * dirty and retries on the next visible tick instead of letting an older Host
 * snapshot overwrite the user's local choice. Remote snapshots are adopted only
 * while idle; they are cached locally but never posted back.
 */
export function useHostExpansion(options: HostExpansionOptions = {}): HostExpansionState {
  const [expansion, setExpansionState] = useState<ExpansionState>(() => loadExpansion())
  const expansionRef = useRef(expansion)
  const hostVersionRef = useRef<number | undefined>(undefined)
  const etagRef = useRef<string | undefined>(undefined)
  const localSeqRef = useRef(0)
  const writesInFlightRef = useRef(0)
  const dirtyRef = useRef(false)
  const mountedRef = useRef(true)
  const writeTailRef = useRef<Promise<void>>(Promise.resolve())
  const canAcceptRemoteRef = useRef(options.canAcceptRemote)
  canAcceptRemoteRef.current = options.canAcceptRemote
  const syncIntervalMs = options.syncIntervalMs ?? EXPANSION_SYNC_INTERVAL_MS

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const pushExpansion = useCallback((map: ExpansionState, seq: number): void => {
    writesInFlightRef.current += 1
    const run = writeTailRef.current.then(async (): Promise<void> => {
      const result = await saveExpansionDocument(map)
      if (result.ok) {
        const snapshot = result.snapshot
        if (hostVersionRef.current === undefined || snapshot.version >= hostVersionRef.current) {
          hostVersionRef.current = snapshot.version
          etagRef.current = result.etag
        }
        if (seq === localSeqRef.current) {
          // The Host accepted this exact latest local action. It echoes the
          // canonical map; older responses must not replace newer local intent.
          dirtyRef.current = false
          const canonical = snapshot.expansion
          const changed = !sameExpansion(expansionRef.current, canonical)
          expansionRef.current = canonical
          if (changed && mountedRef.current) {
            setExpansionState(canonical)
          }
          saveExpansion(canonical)
        }
      }
    }).catch(() => {
      // Transport helpers already map failures to values. Keep the chain alive
      // defensively; dirtyRef still retries the latest local map.
    }).finally(() => {
      writesInFlightRef.current = Math.max(0, writesInFlightRef.current - 1)
    })
    writeTailRef.current = run
  }, [])

  const updateExpansion = useCallback((next: ExpansionState): void => {
    if (sameExpansion(expansionRef.current, next)) return
    expansionRef.current = next
    if (mountedRef.current) setExpansionState(next)
    saveExpansion(next)
    localSeqRef.current += 1
    dirtyRef.current = true
    pushExpansion(next, localSeqRef.current)
  }, [pushExpansion])

  useEffect(() => {
    if (syncIntervalMs <= 0) return
    let disposed = false
    let inFlight = false
    const blockedByInteraction = (): boolean => {
      const allowed = canAcceptRemoteRef.current
      return allowed !== undefined && !allowed()
    }
    const poll = async (): Promise<void> => {
      if (disposed || inFlight || !mountedRef.current) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (writesInFlightRef.current > 0) return
      if (dirtyRef.current) {
        // Previous publish failed or was interrupted: retry the latest local
        // whole map before considering any remote snapshot.
        void pushExpansion(expansionRef.current, localSeqRef.current)
        return
      }
      if (blockedByInteraction()) return
      const seq = localSeqRef.current
      const hadVersion = hostVersionRef.current
      const etag = etagRef.current
      inFlight = true
      try {
        const outcome = await pollExpansionDocument(etag)
        if (disposed || !mountedRef.current || outcome.kind === 'unchanged' || !outcome.result.ok) return
        if (writesInFlightRef.current > 0 || dirtyRef.current || localSeqRef.current !== seq || blockedByInteraction()) return
        const snapshot = outcome.result.snapshot
        // First contact with a fresh Host (version zero, empty map): seed it
        // from this browser's pre-sync local cache instead of dropping the
        // user's existing disclosure choices. An existing Host map always wins.
        if (
          hadVersion === undefined
          && snapshot.version === 0
          && isEmptyExpansion(snapshot.expansion)
          && !isEmptyExpansion(expansionRef.current)
        ) {
          hostVersionRef.current = snapshot.version
          etagRef.current = outcome.result.etag
          localSeqRef.current += 1
          dirtyRef.current = true
          void pushExpansion(expansionRef.current, localSeqRef.current)
          return
        }
        if (hadVersion === snapshot.version && outcome.result.etag === etag) return
        hostVersionRef.current = snapshot.version
        etagRef.current = outcome.result.etag
        const next = snapshot.expansion
        const changed = !sameExpansion(expansionRef.current, next)
        expansionRef.current = next
        if (changed) setExpansionState(next)
        saveExpansion(next)
      } finally {
        inFlight = false
      }
    }
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') void poll()
    }
    const timer = setInterval(() => { void poll() }, syncIntervalMs)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    void poll()
    return () => {
      disposed = true
      clearInterval(timer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [pushExpansion, syncIntervalMs])

  return { expansion, updateExpansion }
}
