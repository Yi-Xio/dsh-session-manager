/**
 * Virtualized scroll container for the unified tree and flat search results.
 *
 * Rows are absolutely positioned on a fixed-height layout supplied by
 * `tree-layout.ts`, so scrolling only mounts the rows near the viewport. The
 * dragged source row is pinned while a drag is active so native drag does not
 * end when that row scrolls out of the window.
 */
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type DragEventHandler,
  type RefCallback,
  type ReactNode,
  type UIEvent,
} from 'react'
import { visibleRowRange, type FlatTreeRow } from './tree-layout.ts'

/** Viewport fallback used before the scroll container has a layout height. */
function initialViewportHeight(): number {
  if (typeof window === 'undefined') return 600
  return Math.max(1, window.innerHeight || 600)
}

/** Props of the shared virtual list. */
export interface VirtualTreeListProps {
  rows: readonly FlatTreeRow[]
  renderRow: (row: FlatTreeRow) => ReactNode
  marker?: ReactNode
  /** Y position at which the marker node belongs in DOM order. */
  markerTop?: number
  /** Keys kept mounted regardless of the viewport (the active drag source). */
  pinnedKeys?: readonly string[]
  /** Auto-scroll the list while a row drag is near a vertical edge. */
  autoScroll?: boolean
  /** Sidebar section scroller binding for this list element. */
  scrollerRef?: RefCallback<HTMLDivElement>
  ariaLabel: string
  onDragOver?: DragEventHandler<HTMLDivElement>
  onDrop?: DragEventHandler<HTMLDivElement>
  onDragLeave?: DragEventHandler<HTMLDivElement>
}

/** Render the visible slice of rows inside the sidebar's scroll container. */
export function VirtualTreeList({
  rows,
  renderRow,
  marker,
  markerTop,
  pinnedKeys,
  autoScroll = false,
  scrollerRef,
  ariaLabel,
  onDragOver,
  onDrop,
  onDragLeave,
}: VirtualTreeListProps) {
  const listRef = useRef<HTMLDivElement | null>(null)
  const pointerYRef = useRef<number | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(initialViewportHeight)
  const setListElement = useCallback((element: HTMLDivElement | null): void => {
    listRef.current = element
    scrollerRef?.(element)
  }, [scrollerRef])

  useLayoutEffect(() => {
    const element = listRef.current
    if (element === null) return
    const measure = (): void => {
      const measured = element.clientHeight
      const next = measured > 0 ? measured : initialViewportHeight()
      setViewportHeight(current => (Math.abs(current - next) < 0.5 ? current : next))
    }
    measure()
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(measure)
      observer.observe(element)
      return () => { observer.disconnect() }
    }
    window.addEventListener('resize', measure)
    return () => { window.removeEventListener('resize', measure) }
  }, [])

  useEffect(() => {
    if (!autoScroll) {
      pointerYRef.current = null
      return
    }
    let frame = 0
    const tick = (): void => {
      const element = listRef.current
      const pointerY = pointerYRef.current
      if (element !== null && pointerY !== null) {
        const rect = element.getBoundingClientRect()
        if (rect.height > 0) {
          const edge = Math.min(48, Math.max(24, rect.height / 4))
          const maxScroll = Math.max(0, element.scrollHeight - element.clientHeight)
          if (pointerY < rect.top + edge) element.scrollTop = Math.max(0, element.scrollTop - 16)
          else if (pointerY > rect.bottom - edge) element.scrollTop = Math.min(maxScroll, element.scrollTop + 16)
        }
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => { cancelAnimationFrame(frame) }
  }, [autoScroll])

  const totalHeight = rows.length === 0 ? 0 : rows[rows.length - 1]!.top + rows[rows.length - 1]!.height
  const range = visibleRowRange(rows, scrollTop, viewportHeight)
  const pinnedIndexes = useMemo(() => {
    if (pinnedKeys === undefined || pinnedKeys.length === 0) return []
    const indexByKey = new Map(rows.map((row, index) => [row.key, index]))
    const indexes = new Set<number>()
    for (const key of pinnedKeys) {
      const index = indexByKey.get(key)
      if (index !== undefined) indexes.add(index)
    }
    return [...indexes]
  }, [rows, pinnedKeys])

  let indexes: number[] | undefined
  if (pinnedIndexes.length > 0) {
    const selected = new Set<number>()
    for (let index = range.start; index < range.end; index += 1) selected.add(index)
    for (const index of pinnedIndexes) selected.add(index)
    indexes = [...selected].sort((left, right) => left - right)
  }

  const handleScroll = (event: UIEvent<HTMLDivElement>): void => {
    const next = event.currentTarget.scrollTop
    setScrollTop(current => (current === next ? current : next))
  }

  const handleDragOverCapture = (event: DragEvent<HTMLDivElement>): void => {
    pointerYRef.current = event.clientY
  }

  const handleDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    const next = event.relatedTarget as Node | null | undefined
    if (next == null || !event.currentTarget.contains(next)) pointerYRef.current = null
    onDragLeave?.(event)
  }

  const visibleRows = indexes === undefined
    ? rows.slice(range.start, range.end)
    : indexes.flatMap(index => {
        const row = rows[index]
        return row === undefined ? [] : [row]
      })

  const content: ReactNode[] = []
  let markerPlaced = false
  for (const row of visibleRows) {
    if (!markerPlaced && marker !== undefined && markerTop !== undefined && row.top >= markerTop) {
      content.push(<Fragment key="drop-marker">{marker}</Fragment>)
      markerPlaced = true
    }
    content.push(
      <div key={row.key} className="dwo-vrow" style={{ top: row.top, height: row.height }}>
        {renderRow(row)}
      </div>,
    )
  }
  if (!markerPlaced && marker !== undefined && markerTop !== undefined) {
    content.push(<Fragment key="drop-marker">{marker}</Fragment>)
  }

  return (
    <div
      ref={setListElement}
      className="dwo-list"
      role="tree"
      aria-label={ariaLabel}
      onScroll={handleScroll}
      onDragOverCapture={handleDragOverCapture}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onDragLeave={handleDragLeave}
    >
      <div className="dwo-tree-inner" style={{ height: totalHeight }}>
        {content}
      </div>
    </div>
  )
}
