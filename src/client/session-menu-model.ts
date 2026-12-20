/**
 * Final item model of the shared session context menu: filters the shell's
 * built-in views, merges plugin extras and records local action handlers.
 */
import type { MenuActionView } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { MenuAction } from './contract.ts'
import type { NestedMenuEntry } from './NestedMenu.tsx'
import { actionIcon, actionViewsToNested } from './menu-view.tsx'
import { isOpenInAppSessionView } from './open-in-app.ts'

const OWN_EXTRAS_PREFIX = `${encodeURIComponent('dsh-workspace-manager-session-extras')}/`

/** Pin/archive entries remain owned by DSH but hidden in this plugin's view. */
export function isIgnoredSessionMenuView(id: string): boolean {
  return id === 'session.pin'
    || id.startsWith('session.pin/')
    || id === 'session.archive'
    || id.startsWith('session.archive/')
}

/** Items and runnable handlers produced for one resolved session menu. */
export interface SessionMenuModel {
  items: NestedMenuEntry[]
  localActions: Map<string, () => void>
}

/**
 * Build the final nested items for a resolved shared session menu.
 * @param sharedViews - built-in shared views from the shell resolution.
 * @param extras - plugin action list injected between shell before/after regions.
 * @returns merged nested items plus the runnable local action map.
 */
export function buildSessionMenuModel(
  sharedViews: readonly MenuActionView[],
  extras: readonly MenuAction[],
): SessionMenuModel {
  const views = sharedViews.filter(view =>
    !isOpenInAppSessionView(view.id) && !isIgnoredSessionMenuView(view.id))
  const isOwn = (id: string): boolean => id.startsWith(OWN_EXTRAS_PREFIX)
  const before = views.filter(view => view.afterContent !== true && !isOwn(view.id))
  const after = views.filter(view => view.afterContent === true && !isOwn(view.id))
  const localActions = new Map<string, () => void>()
  const collect = (actions: readonly MenuAction[]): NestedMenuEntry[] => actions.map((action) => {
    if (action.run !== undefined) localActions.set(action.id, action.run)
    const icon = actionIcon(action.icon)
    return {
      id: action.id,
      label: action.label,
      ...(icon !== undefined ? { icon } : {}),
      ...(action.danger === true ? { danger: true } : {}),
      ...(action.disabled === true ? { disabled: true } : {}),
      ...(action.separatorBefore === true ? { separatorBefore: true } : {}),
      ...(action.children !== undefined && action.children.length > 0
        ? { children: collect(action.children) }
        : {}),
    } satisfies NestedMenuEntry
  })
  const localItems = collect(extras)
  return {
    items: [...actionViewsToNested(before), ...localItems, ...actionViewsToNested(after)],
    localActions,
  }
}
