/**
 * Recursive popup menu used by the sidebar browser.
 *
 * The shipped `Menu` primitive supports only one submenu level, while nested
 * groups need a submenu at every depth. This component renders the same visual
 * language (surface fill, hover highlight, danger rows, separators) with
 * hover-expanded child panels at arbitrary depth. Every row — including a
 * parent that also owns children — selects its own id.
 *
 * Scrolling and submenu placement are separated: each level's items live in a
 * scroll container capped to the remaining viewport height, while the child
 * card is a fixed-position sibling (not inside the scroller), so an open
 * submenu is never clipped by the parent's scrollbar. The child card's first
 * row shares the parent row's vertical center, and every ancestor row whose
 * submenu is open keeps the selected fill.
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { IconChevronRightOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'

/** One selectable menu row. */
export interface NestedMenuItem {
  id: string
  label: string
  icon?: ReactNode
  shortcut?: string
  danger?: boolean
  disabled?: boolean
  separatorBefore?: boolean
  children?: readonly NestedMenuEntry[]
}

/** Separator row. */
export interface NestedMenuSeparator {
  type: 'separator'
  id: string
}

/** Non-interactive heading row. */
export interface NestedMenuLabel {
  type: 'label'
  id: string
  text: string
}

/** One entry at any menu depth. */
export type NestedMenuEntry = NestedMenuItem | NestedMenuSeparator | NestedMenuLabel

export interface NestedMenuProps {
  items: readonly NestedMenuEntry[]
  at: { x: number; y: number }
  onSelect: (id: string) => void
  onClose: () => void
  returnFocus?: HTMLElement | null
  /**
   * Element whose click toggles this menu (a trigger button). Pointerdown
   * inside it is left to that click handler so the toggle can close the menu
   * instead of the dismissal listener closing and the click reopening it.
   */
  toggleTarget?: HTMLElement | null
}

const MENU_STYLES = `
.dsm-menu-root { position: fixed; z-index: 1100; }
.dsm-menu { box-sizing: border-box; display: flex; flex-direction: column; max-height: var(--dsm-max-height, calc(100vh - 16px)); min-width: 180px; max-width: min(340px, calc(100vw - 24px)); border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-layer-2, #2c2c2e); box-shadow: var(--dsw-elevation-prominent, 0 8px 24px rgba(0,0,0,.35)); border: .5px solid var(--dsw-alias-border-l1, transparent); }
.dsm-menu-items { box-sizing: border-box; display: flex; flex-direction: column; min-height: 0; overflow-y: auto; padding: 4px; scrollbar-width: thin; }
.dsm-menu-items::-webkit-scrollbar { width: 6px; }
.dsm-menu-items::-webkit-scrollbar-thumb { background: var(--dsw-alias-scrollbar-bg-l2, var(--dsw-alias-border-l2, rgba(128,128,128,.45))); border-radius: 3px; }
.dsm-menu-row-wrap { position: relative; flex: none; }
.dsm-submenu { position: fixed; z-index: 2; }
.dsm-menu-row { display: flex; align-items: center; gap: 8px; width: 100%; height: 34px; padding: 0 8px; box-sizing: border-box; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 18px; text-align: left; cursor: pointer; white-space: nowrap; }
.dsm-menu-row:hover:not(:disabled), .dsm-menu-row:focus-visible, .dsm-menu-row.active:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); outline: none; }
.dsm-menu-row:disabled { color: var(--dsw-alias-label-tertiary); cursor: default; }
.dsm-menu-row.danger { color: var(--dsw-alias-state-error-primary); }
.dsm-menu-row.danger:hover:not(:disabled), .dsm-menu-row.danger:focus-visible, .dsm-menu-row.danger.active:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger); }
.dsm-menu-icon { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; flex: none; color: var(--dsw-alias-menu-icon, var(--dsw-alias-label-secondary)); }
.dsm-menu-icon img { width: 16px; height: 16px; object-fit: contain; }
.dsm-menu-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.dsm-menu-shortcut { flex: none; color: var(--dsw-alias-label-caption); font-size: 12px; }
.dsm-menu-arrow { display: inline-flex; align-items: center; justify-content: center; width: 14px; height: 14px; flex: none; color: var(--dsw-alias-label-tertiary); }
.dsm-menu-sep { height: 1px; margin: 4px 8px; background: var(--dsw-alias-border-l2, var(--dsw-alias-border-l4)); flex: none; }
.dsm-menu-heading { padding: 4px 8px; font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-tertiary); }
`

interface OpenSubmenu {
  id: string
  openLeft: boolean
  left: number
  right: number
  top: number
  maxHeight: string
}

const SUBMENU_VERTICAL_INSET = 4.5 // 4px card padding + 0.5px border

function submenuPosition(pointerRow: HTMLElement): OpenSubmenu {
  const rect = pointerRow.getBoundingClientRect()
  const top = Math.max(8, Math.min(rect.top - SUBMENU_VERTICAL_INSET, Math.max(8, window.innerHeight - 120)))
  return {
    id: '',
    openLeft: rect.left + rect.width / 2 > window.innerWidth / 2,
    left: rect.right + 4,
    right: window.innerWidth - rect.left + 4,
    top,
    maxHeight: `calc(100vh - ${top}px - 8px)`,
  }
}

function MenuLevel({ items, onSelect }: {
  items: readonly NestedMenuEntry[]
  onSelect: (id: string) => void
}) {
  const [open, setOpen] = useState<OpenSubmenu | null>(null)
  const showSubmenu = (id: string, row: HTMLElement): void => {
    setOpen({ ...submenuPosition(row), id })
  }
  const activeEntry = open === null
    ? undefined
    : items.find((entry): entry is NestedMenuItem => !('type' in entry) && entry.id === open.id)

  return (
    <div className="dsm-menu">
      <div className="dsm-menu-items" role="menu">
        {items.map((entry, index) => {
          if ('type' in entry) {
            if (entry.type === 'separator') return <div key={entry.id} className="dsm-menu-sep" role="separator" />
            return <div key={entry.id} className="dsm-menu-heading">{entry.text}</div>
          }
          const hasChildren = entry.children !== undefined && entry.children.length > 0
          const isActive = open !== null && open.id === entry.id
          return (
            <div
              key={entry.id}
              className="dsm-menu-row-wrap"
              onPointerEnter={(event) => {
                if (hasChildren) {
                  // Measure the button, not the wrapper: a `separatorBefore`
                  // entry puts the separator inside the wrapper above the row,
                  // and using the wrapper rect would shift the popup upward by
                  // the separator's height.
                  const row = event.currentTarget.querySelector(':scope > .dsm-menu-row') as HTMLElement | null
                  showSubmenu(entry.id, row ?? event.currentTarget)
                }
                else setOpen(null)
              }}
            >
              {entry.separatorBefore === true && index > 0 && <div className="dsm-menu-sep" role="separator" />}
              <button
                type="button"
                role="menuitem"
                className={`dsm-menu-row${entry.danger === true ? ' danger' : ''}${isActive ? ' active' : ''}`}
                disabled={entry.disabled === true}
                aria-haspopup={hasChildren ? 'menu' : undefined}
                aria-expanded={hasChildren ? isActive : undefined}
                onClick={(event) => {
                  if (entry.disabled === true) return
                  onSelect(entry.id)
                  event.stopPropagation()
                }}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowRight' && hasChildren) {
                    event.preventDefault()
                    showSubmenu(entry.id, event.currentTarget)
                  } else if (event.key === 'ArrowLeft') {
                    setOpen(null)
                  }
                }}
              >
                {entry.icon !== undefined && <span className="dsm-menu-icon">{entry.icon}</span>}
                <span className="dsm-menu-label">{entry.label}</span>
                {entry.shortcut !== undefined && <span className="dsm-menu-shortcut">{entry.shortcut}</span>}
                {hasChildren && (
                  <span className="dsm-menu-arrow" aria-hidden="true">
                    <IconChevronRightOutlineRegular size={14} />
                  </span>
                )}
              </button>
            </div>
          )
        })}
      </div>
      {open !== null && activeEntry?.children !== undefined && activeEntry.children.length > 0 && (
        <div
          className="dsm-submenu"
          style={{
            top: open.top,
            left: open.openLeft ? undefined : open.left,
            right: open.openLeft ? open.right : undefined,
            ['--dsm-max-height' as string]: open.maxHeight,
          } as CSSProperties}
        >
          <MenuLevel items={activeEntry.children} onSelect={onSelect} />
        </div>
      )}
    </div>
  )
}

/** Render one recursive popup at a viewport point. */
export function NestedMenu({ items, at, onSelect, onClose, returnFocus, toggleTarget }: NestedMenuProps) {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const [position, setPosition] = useState<CSSProperties>({ left: at.x, top: at.y })

  useEffect(() => {
    const width = 260
    const left = Math.max(8, Math.min(at.x, window.innerWidth - width - 8))
    const top = Math.max(8, Math.min(at.y, Math.max(8, window.innerHeight - 120)))
    setPosition({
      left,
      top,
      ['--dsm-max-height' as string]: `calc(100vh - ${top}px - 8px)`,
    } as CSSProperties)
  }, [at.x, at.y])

  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (toggleTarget != null && target !== null && toggleTarget.contains(target)) return
      if (rootRef.current !== null && (target === null || !rootRef.current.contains(target))) closeRef.current()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeRef.current()
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
      returnFocus?.focus?.({ preventScroll: true })
    }
  }, [returnFocus, toggleTarget])

  return createPortal(
    <div
      ref={rootRef}
      className="dsm-menu-root"
      style={position}
      onContextMenu={(event) => event.preventDefault()}
    >
      <style>{MENU_STYLES}</style>
      <MenuLevel items={items} onSelect={onSelect} />
    </div>,
    document.body,
  )
}
