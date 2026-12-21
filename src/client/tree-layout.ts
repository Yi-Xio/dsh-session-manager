/**
 * Flatten the visible unified tree into viewport rows.
 *
 * The sidebar renders one virtual list instead of recursively mounting every
 * group, workspace and session. This module owns the pure layout step:
 * expansion and visibility decide which rows exist, every direct child of a
 * parent gets one marker boundary at its final y position, and fixed row
 * heights keep the scroll window independent of measured DOM.
 */
import {
  orderKeyOfParent,
  type GroupDocument,
  type TreeNodeRef,
  type TreeParent,
} from '../shared/contract.ts'
import { childrenOfParent } from '../shared/ordering.ts'
import type { DropSlot } from './drag.ts'

/** One row's outer height, including the 2px vertical gap above its row. */
export const GROUP_ROW_HEIGHT = 36

/** One session row's outer height, including the same 2px gap. */
export const SESSION_ROW_HEIGHT = 34

/** One visible node rendered at an absolute offset in the virtual list. */
export interface FlatTreeRow {
  /** Stable DOM key, equal to the row's `data-row-key`. */
  key: string
  ref: TreeNodeRef
  parent: TreeParent
  depth: number
  /** Offset from the top of the list content in CSS pixels. */
  top: number
  /** Outer height consumed by this row. */
  height: number
  /** Official workspace scope for session rows. */
  workspaceId?: string
  /** Whether this row is the workspace's leading New Session placeholder. */
  blank?: boolean
}

/** One flattened list plus the insertion-line positions it can show. */
export interface TreeLayout {
  rows: readonly FlatTreeRow[]
  totalHeight: number
  /**
   * Insertion-line y positions keyed by parent order key, then child index.
   * A collapsed container only carries index zero; an expanded container
   * carries every persisted child index plus the end index.
   */
  boundaries: ReadonlyMap<string, ReadonlyMap<number, number>>
}

/** Input needed to lay out the single sidebar tree. */
export interface LayoutTreeInput {
  doc: GroupDocument
  /** Live official workspaces; stale references are skipped. */
  workspaceIds: ReadonlySet<string>
  /** Explicit disclosure overrides; missing groups and workspaces default open. */
  expansion: Readonly<Record<string, boolean>>
  blankSessionId?: string
  blankOwnerId?: string
  /** Whether one persisted or unowned session belongs in the tree. */
  isSessionVisible: (sessionId: string, workspaceId: string | undefined) => boolean
}

/** One search result rendered as a flat session row. */
export interface SearchResultRow {
  id: string
  workspaceId?: string
}

/**
 * Flatten the tree's expanded, visible portion.
 * @param input - document, expansion choices and live visibility facts.
 * @returns rows in display order plus marker boundary positions.
 */
export function layoutTree(input: LayoutTreeInput): TreeLayout {
  const { doc, workspaceIds, expansion, blankSessionId, blankOwnerId, isSessionVisible } = input
  const groupIds = new Set(doc.groups.map(group => group.id))
  const rows: FlatTreeRow[] = []
  const boundaryMaps = new Map<string, Map<number, number>>()
  let totalHeight = 0

  const addRow = (row: Omit<FlatTreeRow, 'top'>): void => {
    rows.push({ ...row, top: totalHeight })
    totalHeight += row.height
  }

  const recordBoundary = (parent: TreeParent, index: number): void => {
    const key = orderKeyOfParent(parent)
    let boundaries = boundaryMaps.get(key)
    if (boundaries === undefined) {
      boundaries = new Map()
      boundaryMaps.set(key, boundaries)
    }
    boundaries.set(index, totalHeight)
  }

  const processSession = (
    sessionId: string,
    parent: TreeParent,
    depth: number,
    workspaceId: string | undefined,
    blank: boolean,
  ): void => {
    if (!blank && !isSessionVisible(sessionId, workspaceId)) return
    addRow({
      key: `session:${sessionId}`,
      ref: { kind: 'session', id: sessionId },
      parent,
      depth,
      height: SESSION_ROW_HEIGHT,
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(blank ? { blank: true } : {}),
    })
  }

  const processChildren = (
    parent: TreeParent,
    refs: readonly TreeNodeRef[],
    depth: number,
    workspaceId: string | undefined,
    leadingBlank: boolean,
  ): void => {
    if (leadingBlank && blankSessionId !== undefined) {
      processSession(blankSessionId, parent, depth, workspaceId, true)
    }
    for (let index = 0; index < refs.length; index += 1) {
      recordBoundary(parent, index)
      const ref = refs[index]!
      if (ref.kind === 'group') {
        if (!groupIds.has(ref.id)) continue
        addRow({
          key: `group:${ref.id}`,
          ref,
          parent,
          depth,
          height: GROUP_ROW_HEIGHT,
        })
        const groupParent: TreeParent = { kind: 'group', id: ref.id }
        if (expansion[`g:${ref.id}`] ?? true) {
          processChildren(groupParent, childrenOfParent(doc, groupParent), depth + 1, workspaceId, false)
        } else {
          recordBoundary(groupParent, 0)
        }
        continue
      }
      if (ref.kind === 'workspace') {
        if (!workspaceIds.has(ref.id)) continue
        addRow({
          key: `workspace:${ref.id}`,
          ref,
          parent,
          depth,
          height: GROUP_ROW_HEIGHT,
        })
        const workspaceParent: TreeParent = { kind: 'workspace', id: ref.id }
        if (expansion[`ws:${ref.id}`] ?? true) {
          processChildren(
            workspaceParent,
            childrenOfParent(doc, workspaceParent),
            depth + 1,
            ref.id,
            blankOwnerId === ref.id,
          )
        } else {
          recordBoundary(workspaceParent, 0)
        }
        continue
      }
      processSession(ref.id, parent, depth, workspaceId, false)
    }
    recordBoundary(parent, refs.length)
  }

  processChildren({ kind: 'root' }, childrenOfParent(doc, { kind: 'root' }), 0, undefined, false)
  return { rows, totalHeight, boundaries: boundaryMaps }
}

/**
 * Lay out the flat search results with the same row metric as the tree.
 * @param results - visible matching sessions in flat display order.
 * @returns rows without tree insertion boundaries.
 */
export function layoutSearchResults(results: readonly SearchResultRow[]): TreeLayout {
  let totalHeight = 0
  const rows = results.map((result): FlatTreeRow => {
    const row: FlatTreeRow = {
      key: `session:${result.id}`,
      ref: { kind: 'session', id: result.id },
      parent: { kind: 'root' },
      depth: 0,
      top: totalHeight,
      height: SESSION_ROW_HEIGHT,
      ...(result.workspaceId === undefined ? {} : { workspaceId: result.workspaceId }),
    }
    totalHeight += row.height
    return row
  })
  return { rows, totalHeight, boundaries: new Map() }
}

/**
 * Resolve the absolute marker y for one drop slot.
 * @param layout - layout for the currently rendered rows.
 * @param slot - resolved drop target.
 * @returns y position, or `undefined` when that parent/index is not visible.
 */
export function markerTopForSlot(
  layout: TreeLayout,
  slot: Pick<DropSlot, 'parent' | 'index'>,
): number | undefined {
  return layout.boundaries.get(orderKeyOfParent(slot.parent))?.get(slot.index)
}

/** Inclusive-exclusive index window of rows that can affect the viewport. */
export interface VisibleRowRange {
  start: number
  end: number
}

/**
 * Compute the rows intersecting the viewport, extended by overscan rows.
 * @param rows - rows ordered by their top offset.
 * @param scrollTop - scroll container's scrollTop.
 * @param viewportHeight - visible height of the scroll container.
 * @param overscan - extra rows rendered above and below the viewport.
 * @returns row slice bounds.
 */
export function visibleRowRange(
  rows: readonly FlatTreeRow[],
  scrollTop: number,
  viewportHeight: number,
  overscan = 6,
): VisibleRowRange {
  const count = rows.length
  if (count === 0) return { start: 0, end: 0 }
  const contentHeight = rows[count - 1]!.top + rows[count - 1]!.height
  const height = Number.isFinite(viewportHeight) ? Math.max(0, viewportHeight) : 0
  const maxTop = Math.max(0, contentHeight - height)
  const top = Math.min(Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0), maxTop)
  const bottom = top + height

  let lo = 0
  let hi = count
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    const row = rows[mid]!
    if (row.top + row.height <= top) lo = mid + 1
    else hi = mid
  }
  const first = lo

  lo = 0
  hi = count
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (rows[mid]!.top < bottom) lo = mid + 1
    else hi = mid
  }
  const last = lo
  const extra = Math.max(0, Math.floor(overscan))
  return {
    start: Math.max(0, first - extra),
    end: Math.min(count, last + extra),
  }
}
