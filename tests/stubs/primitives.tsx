/**
 * Test double for `@deepseek-ai/dsh-client-ui-primitives`.
 *
 * The published ESM entry of the primitives imports a runtime it does not
 * declare (`clsx`, `mdast-*`, `micromark-*`, the shiki grammar catalog), so only
 * the web shell — which seeds its own bundled copy into the module table — can
 * load it. A test process therefore substitutes this double: it keeps the
 * contract this plugin depends on (which children render, which callback fires)
 * so a component test still proves the plugin's own wiring. The real artwork,
 * menu surface and modal are exercised by the shell itself.
 */
import type { AriaRole, ReactNode } from 'react'

/** Shared props of every icon component. */
interface IconProps {
  size?: number | undefined
  className?: string | undefined
}

/** One data row of {@link Menu}, as the shipped component declares it. */
export interface MenuItem {
  id: string
  label: ReactNode
  disabled?: boolean
  icon?: ReactNode
  danger?: boolean
  submenu?: readonly MenuItem[]
}

/** Hairline between item groups (not selectable). */
export interface MenuSeparator {
  type: 'separator'
  id: string
}

/** Non-interactive heading row above a group of items. */
export interface MenuLabel {
  type: 'label'
  id: string
  text: string
}

/** One primary-menu entry: a row, a separator, or a heading label. */
export type MenuEntry = MenuItem | MenuSeparator | MenuLabel

/** Build one icon double that records which glyph was requested. */
function icon(name: string) {
  return function Icon({ size }: IconProps) {
    return <svg data-icon={name} width={size} height={size} />
  }
}

export const IconArchiveOutlineRegular = icon('archive')
export const IconBranchOutlineRegular = icon('branch')
export const IconCloseFillRegular = icon('close-fill')
export const IconChevronsUpDownOutlineRegular = icon('chevrons-up-down')
export const IconChevronRightOutlineRegular = icon('chevron-right')
export const IconCopyOutlineRegular = icon('copy')
export const IconEditOutlineRegular = icon('edit')
export const IconEllipsisOutlineRegular = icon('ellipsis')
export const IconEyeOffOutlineRegular = icon('eye-off-outline')
export const IconEyeOutlineRegular = icon('eye-outline')
export const IconFolderCloseRegular = icon('folder-close')
export const IconFolderOpenOutlineRegular = icon('folder-open-outline')
export const IconFolderOpenRegular = icon('folder-open')
export const IconLayersOutlineRegular = icon('layers-outline')
export const IconLoadingOutlineRegular = icon('loading-outline')
export const IconMailReadOutlineRegular = icon('mail-read')
export const IconMailUnreadOutlineRegular = icon('mail-unread')
export const IconProjectAddOutlineRegular = icon('project-add')
export const IconRightUpOutlineRegular = icon('right-up')
export const IconNewChatOutlineRegular = icon('new-chat')
export const IconPinFillRegular = icon('pin-fill')
export const IconPinOutlineRegular = icon('pin-outline')
export const IconSearchOutlineRegular = icon('search')
export const IconSlidersTwoOutlineRegular = icon('sliders-two')
export const IconTrashOutlineRegular = icon('trash')
export const IconUnarchiveOutlineRegular = icon('unarchive')
export const IconWorkspaceTreeOutlineRegular = icon('workspace-tree-outline')

/**
 * Animated rows double: renders the keyed container the real component emits
 * (minus the exit overlay and Web Animations), and publishes the keys so a test
 * can check they match the rendered `data-row-key` attributes.
 */
export function AnimatedRows({ children, className, role, label, rowKeys, ready, resetKey }: {
  children: ReactNode
  className: string
  role?: AriaRole
  label?: string
  rowKeys: readonly string[]
  ready: boolean
  resetKey: string
}) {
  void ready
  void resetKey
  return (
    <div className={className} role={role} aria-label={label} data-row-keys={rowKeys.join('|')}>
      {children}
    </div>
  )
}

/**
 * Call counts of the drag-preview double.
 *
 * jsdom implements no drag image and the preview itself is shell artwork; what
 * the component tests need is the hook existing and being callable from the
 * browser. The counts let a test prove a resolved drop clears the preview even
 * when no `dragend` follows.
 */
export const dragPreviewCalls = { start: 0, clear: 0 }

/** Row drag-preview double; see {@link dragPreviewCalls} for what it records. */
export function useRowDragPreview(_className: string, _inheritedProperties?: readonly string[]) {
  return {
    start: (_event: unknown) => { dragPreviewCalls.start += 1 },
    clear: () => {
      dragPreviewCalls.clear += 1
      return true
    },
  }
}

/** State dot double exposing the state it was asked to paint. */
export function StateDot({ state, size }: { state: string; size?: number | undefined; className?: string | undefined }) {
  return <span data-state-dot={state} data-size={size ?? ''} />
}

/** Tooltip double: renders its anchor and records the label. */
export function Tooltip({ label, children }: { label: string | (() => string); children: ReactNode }) {
  return <span data-tooltip={typeof label === 'function' ? label() : label}>{children}</span>
}

/** Button double forwarding native attributes. */
export function Button({ variant, size, icon: leading, children, ...rest }: {
  variant?: string
  size?: string
  icon?: ReactNode
  children?: ReactNode
} & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  void variant
  void size
  return <button type="button" {...rest}>{leading}{children}</button>
}

/** Input double forwarding native attributes. */
export function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} />
}

/**
 * Menu double: renders the anchor plus, while open, one button per row.
 *
 * Submenu rows render their children inline so a test can reach a nested entry
 * without simulating hover.
 */
/**
 * Menu double: renders the anchor plus, while open, one button per row.
 *
 * Submenu rows render their children inline so a test can reach a nested entry
 * without simulating hover. The props are declared one by one, with no catch-all
 * index signature: the 0.2.2-rc.2 shell replaced its anchor-rect positioning
 * with pointer coordinates, and a double that accepted anything let this plugin
 * keep passing a prop the real component had dropped. A card now has to name the
 * pointer it opened at, or this suite fails.
 */
export function Menu({ open, anchor, items = [], selectedId, contextual, anchorPoint, returnFocus, portal, onSelect, onClose }: {
  open: boolean
  anchor: ReactNode
  items?: readonly MenuEntry[]
  selectedId?: string | undefined
  /** Cursor-positioned popup, as every context menu in the shell is. */
  contextual?: boolean
  /** Client coordinates the card hangs from. */
  anchorPoint?: { readonly x: number; readonly y: number } | undefined
  /** Resolves the control the card hands the keyboard back to. */
  returnFocus?: (() => HTMLElement | null) | undefined
  /** Render the card outside the owner's subtree. */
  portal?: boolean
  onSelect?: (id: string) => void
  onClose: () => void
}) {
  if (!open) return <>{anchor}</>
  return (
    <>
      {anchor}
      <div
        role="menu"
        data-menu-contextual={contextual === true ? '' : undefined}
        data-menu-portal={portal === true ? '' : undefined}
        data-menu-anchor-point={anchorPoint === undefined ? undefined : `${anchorPoint.x},${anchorPoint.y}`}
        data-menu-return-focus={returnFocus === undefined ? undefined : (returnFocus()?.dataset.rowKey ?? 'none')}
      >
        {items.map(item => ('type' in item
          ? (item.type === 'separator'
              ? <hr key={item.id} data-menu-separator />
              : <div key={item.id} data-menu-label>{item.text}</div>)
          : (
              <div key={item.id}>
                <button
                  type="button"
                  role="menuitem"
                  aria-current={selectedId === item.id ? 'true' : undefined}
                  disabled={item.disabled}
                  onClick={() => onSelect?.(item.id)}
                >
                  {item.icon}
                  {item.label}
                </button>
                {item.submenu?.map(child => (
                  <button key={child.id} type="button" role="menuitem" onClick={() => onSelect?.(child.id)}>
                    {child.label}
                  </button>
                ))}
              </div>
            )))}
        <button type="button" data-menu-close onClick={onClose}>close</button>
      </div>
    </>
  )
}

/** Modal double exposing the title and footer while open. */
export function Modal({ open, title, description, children, footer, className, contentClassName }: {
  open: boolean
  onClose: () => void
  title: string
  closeLabel?: string
  description?: string | undefined
  children?: ReactNode
  footer?: ReactNode
  className?: string | undefined
  contentClassName?: string | undefined
}) {
  if (!open) return null
  return (
    <div role="dialog" aria-label={title} className={className}>
      <div className={contentClassName}>
        <span data-dialog-title>{title}</span>
        {description === undefined ? null : <span data-dialog-description>{description}</span>}
        {children}
      </div>
      {footer}
    </div>
  )
}
