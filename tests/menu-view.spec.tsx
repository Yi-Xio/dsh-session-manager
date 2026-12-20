import { isValidElement, type ReactElement } from 'react'
import { describe, expect, it } from 'vitest'
import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'
import type { MenuActionView } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import {
  actionIcon,
  actionViewsToNested,
  menuEntryToNested,
} from '../src/client/menu-view.tsx'

describe('menu view conversion', () => {
  it('converts separators, labels and nested action entries', () => {
    expect(menuEntryToNested({ type: 'separator', id: 'sep' } as MenuEntry)).toEqual({
      type: 'separator',
      id: 'sep',
    })
    expect(menuEntryToNested({ type: 'label', id: 'label', text: 'Section' } as MenuEntry)).toEqual({
      type: 'label',
      id: 'label',
      text: 'Section',
    })
    const icon = <span data-testid="icon" />
    const nested = menuEntryToNested({
      id: 'parent',
      label: 'Parent',
      icon,
      shortcut: { keys: ['K', 'S'] },
      danger: true,
      disabled: true,
      separatorBefore: true,
      submenu: [{ id: 'child', label: 'Child' }],
    } as unknown as MenuEntry)
    expect(nested).toMatchObject({
      id: 'parent',
      label: 'Parent',
      shortcut: 'KS',
      danger: true,
      disabled: true,
      separatorBefore: true,
      children: [{ id: 'child', label: 'Child' }],
    })
    expect('icon' in nested).toBe(true)
  })

  it('maps known action icon keys and falls back for unknown or missing icons', () => {
    expect(actionIcon(undefined)).toBeUndefined()
    expect(actionIcon({ key: 'unknown' })).toBeUndefined()
    const srcIcon = actionIcon({ src: '/icon.png' }) as ReactElement<{ src: string }>
    expect(isValidElement(srcIcon)).toBe(true)
    expect(srcIcon.type).toBe('img')
    expect(srcIcon.props.src).toBe('/icon.png')
    for (const key of [
      'workspace.rename',
      'workspace.fork',
      'workspace.copy',
      'workspace.markRead',
      'workspace.markUnread',
      'session.group',
      'session.group.move',
      'session.group.new',
      'session.group.remove',
      'session.workspace.move',
      'session.workspace.target',
      'session.delete',
    ]) {
      expect(isValidElement(actionIcon({ key }))).toBe(true)
    }
  })

  it('maps shared action views recursively while preserving flags', () => {
    const views = [
      {
        id: 'first',
        label: 'First',
        icon: { src: '/icon.png' },
        danger: true,
        disabled: true,
        separatorBefore: true,
        children: [{ id: 'nested', label: 'Nested' }],
      },
      { id: 'second', label: 'Second' },
    ] as unknown as MenuActionView[]
    const nested = actionViewsToNested(views)
    expect(nested).toHaveLength(2)
    expect(nested[0]).toMatchObject({
      id: 'first',
      label: 'First',
      danger: true,
      disabled: true,
      separatorBefore: true,
    })
    const first = nested[0] as { icon?: unknown; children?: Array<{ id: string }> }
    expect(isValidElement(first.icon)).toBe(true)
    expect(first.children?.[0]).toEqual({ id: 'nested', label: 'Nested' })
    expect(nested[1]).toEqual({ id: 'second', label: 'Second' })
  })
})
