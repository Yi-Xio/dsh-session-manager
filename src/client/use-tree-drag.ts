/**
 * Tree drag state and drop handlers shared by workspace, group and session rows.
 *
 * Keeps dragover/drop event handling and the drag/drop-slot state machine out
 * of the main Browser component; persistence and dialog opening stay injected
 * so the hook only owns interaction state and drop routing.
 */
import { useEffect, useState, type DragEvent } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { sameParent, type GroupDocument, type TreeNodeRef } from '../shared/contract.ts'
import { moveNode } from '../shared/operations.ts'
import {
  resolveDropSlot,
  resolveRootEndSlot,
  type DragSource,
  type DropSlot,
} from './drag.ts'

/** Dependencies required by the tree drag state machine. */
export interface TreeDragOptions {
  searching: boolean
  currentDoc: GroupDocument
  latestDocument: () => GroupDocument | undefined
  persist: (next: GroupDocument) => unknown
  sessionTitle: (sessionId: SessionId) => string | undefined
  untitled: string
  workspaceTitle: (workspaceId: string) => string
  openMoveSessionDialog: (
    sessionId: SessionId,
    title: string,
    targetWorkspaceId: string,
    targetWorkspaceTitle: string,
    parent: DropSlot['parent'],
    index: number,
  ) => void
}

/** Drag state and event handlers consumed by tree rows and the root list. */
export interface TreeDragController {
  treeDrag: DragSource | null
  dropSlot: DropSlot | undefined
  clearDropSlot: () => void
  endDrag: () => void
  beginDrag: (source: DragSource) => void
  handleRowDragOver: (
    event: DragEvent<HTMLElement>,
    target: TreeNodeRef,
    targetExpanded: boolean,
  ) => void
  handleRowDrop: (
    event: DragEvent<HTMLElement>,
    target: TreeNodeRef,
    targetExpanded: boolean,
  ) => void
  handleRootOver: (event: DragEvent<HTMLDivElement>) => void
  handleRootDrop: (event: DragEvent<HTMLDivElement>) => void
}

/**
 * Own tree drag/drop state and resolve row/root drops against the current tree.
 * @param options - current document, derived session/workspace titles and persistence callbacks.
 * @returns drag state plus begin/end/dragover/drop handlers.
 */
export function useTreeDrag(options: TreeDragOptions): TreeDragController {
  const [treeDrag, setTreeDrag] = useState<DragSource | null>(null)
  const [dropSlot, setDropSlot] = useState<DropSlot | undefined>(undefined)

  useEffect(() => {
    if (options.searching) {
      setTreeDrag(null)
      setDropSlot(undefined)
    }
  }, [options.searching])

  const clearDropSlot = (): void => {
    setDropSlot(current => (current === undefined ? current : undefined))
  }

  const endDrag = (): void => {
    setTreeDrag(null)
    clearDropSlot()
  }

  const beginDrag = (source: DragSource): void => {
    clearDropSlot()
    setTreeDrag(source)
  }

  const applyDrop = (source: DragSource, slot: DropSlot): void => {
    if (source.ref.kind === 'session' && slot.requiresConfirm) {
      if (slot.workspaceId === undefined) return
      const sessionId = source.ref.id as SessionId
      const title = options.sessionTitle(sessionId) || options.untitled
      options.openMoveSessionDialog(
        sessionId,
        title,
        slot.workspaceId,
        options.workspaceTitle(slot.workspaceId),
        slot.parent,
        slot.index,
      )
      return
    }
    const base = options.latestDocument() ?? options.currentDoc
    const next = moveNode(base, source.ref, slot.parent, slot.index)
    if (next !== base) void options.persist(next)
  }

  const handleRowDragOver = (
    event: DragEvent<HTMLElement>,
    target: TreeNodeRef,
    targetExpanded: boolean,
  ): void => {
    if (treeDrag === null || options.searching) return
    event.stopPropagation()
    const rect = event.currentTarget.getBoundingClientRect()
    const slot = resolveDropSlot(options.currentDoc, treeDrag, target, {
      offsetY: event.clientY - rect.top,
      height: rect.height,
      targetExpanded,
    })
    if (slot === undefined) {
      clearDropSlot()
      return
    }
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    setDropSlot((current) => {
      if (current !== undefined
        && sameParent(current.parent, slot.parent)
        && current.index === slot.index
        && current.depth === slot.depth
        && current.requiresConfirm === slot.requiresConfirm
        && current.workspaceId === slot.workspaceId) return current
      return slot
    })
  }

  const handleRowDrop = (
    event: DragEvent<HTMLElement>,
    target: TreeNodeRef,
    targetExpanded: boolean,
  ): void => {
    if (treeDrag === null || options.searching) return
    event.stopPropagation()
    const rect = event.currentTarget.getBoundingClientRect()
    const slot = resolveDropSlot(options.currentDoc, treeDrag, target, {
      offsetY: event.clientY - rect.top,
      height: rect.height,
      targetExpanded,
    })
    if (slot === undefined) {
      clearDropSlot()
      return
    }
    event.preventDefault()
    const source = treeDrag
    endDrag()
    applyDrop(source, slot)
  }

  const handleRootOver = (event: DragEvent<HTMLDivElement>): void => {
    if (treeDrag === null || options.searching) return
    if (event.target !== event.currentTarget) return
    const slot = resolveRootEndSlot(options.currentDoc, treeDrag)
    if (slot === undefined) {
      clearDropSlot()
      return
    }
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    setDropSlot((current) => {
      if (current !== undefined
        && sameParent(current.parent, slot.parent)
        && current.index === slot.index
        && current.depth === slot.depth) return current
      return slot
    })
  }

  const handleRootDrop = (event: DragEvent<HTMLDivElement>): void => {
    if (treeDrag === null || options.searching) return
    if (event.target !== event.currentTarget) return
    const slot = resolveRootEndSlot(options.currentDoc, treeDrag)
    if (slot === undefined) {
      clearDropSlot()
      return
    }
    event.preventDefault()
    const source = treeDrag
    endDrag()
    applyDrop(source, slot)
  }

  return {
    treeDrag,
    dropSlot,
    clearDropSlot,
    endDrag,
    beginDrag,
    handleRowDragOver,
    handleRowDrop,
    handleRootOver,
    handleRootDrop,
  }
}
