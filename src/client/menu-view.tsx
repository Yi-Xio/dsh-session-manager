/**
 * Conversions from menu definitions and shared action views into nested menu
 * entries used by the sidebar menu renderer.
 */
import type { ReactNode } from 'react'
import {
  IconBranchOutlineRegular,
  IconCopyOutlineRegular,
  IconEditOutlineRegular,
  IconFolderCloseRegular,
  IconFolderOpenRegular,
  IconLayersOutlineRegular,
  IconMailReadOutlineRegular,
  IconMailUnreadOutlineRegular,
  IconProjectAddOutlineRegular,
  IconTrashOutlineRegular,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { MenuActionView } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { NestedMenuEntry } from './NestedMenu.tsx'

/**
 * Convert one menu-definition `MenuEntry` (recursively) into the nested menu model.
 * @param entry - menu entry from built-in or plugin menus.
 * @returns nested menu entry for the rendered menu list.
 */
export function menuEntryToNested(entry: MenuEntry): NestedMenuEntry {
  if ('type' in entry) {
    if (entry.type === 'separator') return { type: 'separator', id: entry.id }
    return { type: 'label', id: entry.id, text: entry.text }
  }
  const item = entry as unknown as {
    icon?: ReactNode
    disabled?: boolean
    danger?: boolean
    separatorBefore?: boolean
    shortcut?: { keys?: readonly string[] }
    submenu?: readonly MenuEntry[]
  }
  const shortcut = item.shortcut?.keys !== undefined && item.shortcut.keys.length > 0
    ? item.shortcut.keys.join('')
    : undefined
  return {
    id: entry.id,
    label: typeof entry.label === 'string' ? entry.label : String(entry.label ?? ''),
    ...(item.icon !== undefined ? { icon: item.icon } : {}),
    ...(shortcut !== undefined ? { shortcut } : {}),
    ...(item.danger === true ? { danger: true } : {}),
    ...(item.disabled === true ? { disabled: true } : {}),
    ...(item.separatorBefore === true ? { separatorBefore: true } : {}),
    ...(item.submenu !== undefined ? { children: item.submenu.map(menuEntryToNested) } : {}),
  }
}

/**
 * Render a resolved context-menu action icon with the tokens the shell uses.
 * @param icon - optional shared action icon descriptor.
 * @returns icon node or undefined for an unknown/missing icon.
 */
export function actionIcon(icon: { key?: string; src?: string } | undefined): ReactNode {
  if (icon === undefined) return undefined
  if (typeof icon.src === 'string' && icon.src !== '') return <img src={icon.src} alt="" />
  switch (icon.key) {
    case 'workspace.rename': return <IconEditOutlineRegular size={16} />
    case 'workspace.fork': return <IconBranchOutlineRegular size={16} />
    case 'workspace.copy': return <IconCopyOutlineRegular size={16} />
    case 'workspace.markRead': return <IconMailReadOutlineRegular size={16} />
    case 'workspace.markUnread': return <IconMailUnreadOutlineRegular size={16} />
    case 'session.group': return <IconLayersOutlineRegular size={16} />
    case 'session.group.move': return <IconLayersOutlineRegular size={16} />
    case 'session.group.new': return <IconProjectAddOutlineRegular size={16} />
    case 'session.group.remove': return <IconFolderCloseRegular size={16} />
    case 'session.workspace.move': return <IconFolderOpenRegular size={16} />
    case 'session.workspace.target': return <IconFolderOpenRegular size={16} />
    case 'session.delete': return <IconTrashOutlineRegular size={16} />
    default: return undefined
  }
}

/**
 * Convert resolved shared-menu actions (recursively) into nested menu entries.
 * @param views - shared menu action views from the shell.
 * @returns nested entries preserving order, flags and icon hints.
 */
export function actionViewsToNested(views: readonly MenuActionView[]): NestedMenuEntry[] {
  return views.map(view => ({
    id: view.id,
    label: view.label,
    ...(view.icon !== undefined ? { icon: actionIcon(view.icon as { key?: string; src?: string }) } : {}),
    ...(view.danger === true ? { danger: true } : {}),
    ...(view.disabled === true ? { disabled: true } : {}),
    ...(view.separatorBefore === true ? { separatorBefore: true } : {}),
    ...(view.children !== undefined ? { children: actionViewsToNested(view.children) } : {}),
  }))
}
