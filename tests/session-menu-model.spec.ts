import { describe, expect, it, vi } from 'vitest'
import type { MenuActionView } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { MenuAction } from '../src/client/contract.ts'
import {
  buildSessionMenuModel,
  isIgnoredSessionMenuView,
} from '../src/client/session-menu-model.ts'

describe('session menu model', () => {
  it('filters hidden shell views and merges plugin extras between before and after regions', () => {
    const ownPrefix = encodeURIComponent('dsh-workspace-manager-session-extras')
    const openPrefix = encodeURIComponent('open-in-app.openWith')
    const views = [
      { id: 'before', label: 'Before' },
      { id: 'after', label: 'After', afterContent: true },
      { id: `${openPrefix}/app`, label: 'Open with app' },
      { id: 'session.pin', label: 'Pin' },
      { id: 'session.archive/group', label: 'Archive' },
      { id: `${ownPrefix}/own`, label: 'Own shell extra' },
    ] as unknown as MenuActionView[]
    const runChild = vi.fn()
    const runDelete = vi.fn()
    const extras = [
      {
        id: 'local-group',
        label: 'Local group',
        icon: { key: 'session.group' },
        children: [{ id: 'child', label: 'Child', run: runChild }],
      },
      { id: 'delete', label: 'Delete', danger: true, run: runDelete },
    ] as MenuAction[]

    const model = buildSessionMenuModel(views, extras)
    expect(model.items.map(item => item.id)).toEqual(['before', 'local-group', 'delete', 'after'])
    const localGroup = model.items[1] as { children?: Array<{ id: string }>; icon?: unknown }
    expect(localGroup.children?.map(item => item.id)).toEqual(['child'])
    expect(localGroup.icon).toBeDefined()
    expect(model.localActions.get('child')).toBe(runChild)
    expect(model.localActions.get('delete')).toBe(runDelete)
    expect(model.localActions.has('before')).toBe(false)
    model.localActions.get('delete')?.()
    expect(runDelete).toHaveBeenCalledTimes(1)
  })

  it('recognizes ignored pin/archive view ids', () => {
    expect(isIgnoredSessionMenuView('session.pin')).toBe(true)
    expect(isIgnoredSessionMenuView('session.pin/child')).toBe(true)
    expect(isIgnoredSessionMenuView('session.archive')).toBe(true)
    expect(isIgnoredSessionMenuView('session.archive/child')).toBe(true)
    expect(isIgnoredSessionMenuView('session.delete')).toBe(false)
    expect(isIgnoredSessionMenuView('session.pinned')).toBe(false)
  })
})
