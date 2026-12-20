import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { sessionDeleteBody } from '../src/client/dialogs.tsx'
import {
  actionErrorMessage,
  joinNotices,
  withDetail,
  withoutFinalStop,
} from '../src/client/feedback.ts'
import { EN_DICT, messagesFrom, ZH_DICT } from '../src/client/i18n.ts'
import { messages, translate } from './i18n.ts'

const zh = messagesFrom(translate('zh'))

describe('operation failure copy', () => {
  it('localizes known operation codes in both languages', () => {
    const cases = [
      ['session-not-found', 'errorSessionMissing'],
      ['workspace-not-found', 'errorWorkspaceMissing'],
      ['delete-preview-required', 'errorDeletePreviewExpired'],
      ['subagent-unsupported', 'errorSubagentMoveUnsupported'],
      ['side-unsupported', 'errorSideMoveUnsupported'],
    ] as const
    for (const [code, key] of cases) {
      const failure = Object.assign(new Error('raw Host detail'), { code })
      expect(actionErrorMessage(failure, messages)).toBe(messages[key])
      expect(actionErrorMessage(failure, zh)).toBe(zh[key])
    }
  })

  it('keeps unknown failure details and ignores inherited or non-string codes', () => {
    expect(actionErrorMessage(new Error('disk full'), messages)).toBe('disk full')
    expect(actionErrorMessage(new Error('disk full.'), messages)).toBe('disk full')
    expect(actionErrorMessage(new Error('磁盘已满。'), messages)).toBe('磁盘已满')
    expect(actionErrorMessage(new Error('Internal error...'), messages)).toBe('Internal error...')
    expect(actionErrorMessage('plain failure', messages)).toBe('plain failure')
    expect(actionErrorMessage(Object.assign(new Error('raw'), { code: 'toString' }), messages)).toBe('raw')
    expect(actionErrorMessage(Object.assign(new Error('raw'), { code: 42 }), messages)).toBe('raw')
  })
})

describe('notice formatting', () => {
  it('uses each locale’s detail and clause punctuation', () => {
    expect(withDetail('Could not load groups and order', 'network down', messages))
      .toBe('Could not load groups and order: network down')
    expect(withDetail('无法加载分组与排序', '网络不可用', zh))
      .toBe('无法加载分组与排序：网络不可用')
    expect(joinNotices(['first', 'second'], messages)).toBe('first; second')
    expect(joinNotices(['第一项', '第二项'], zh)).toBe('第一项；第二项')
    expect(withDetail(zh.addWorkspaceFailed, '磁盘已满', zh)).toBe('无法添加工作区：磁盘已满')
    expect(withDetail('prefix', '', messages)).toBe('prefix')
    expect(withDetail('无法加载分组与排序', '网络不可用。稍后重试。', zh)).toBe('无法加载分组与排序：网络不可用。稍后重试')
    expect(joinNotices(['第一项。需要说明。', '第二项。'], zh)).toBe('第一项。需要说明；第二项')
    expect(joinNotices(['first. Keep this. Retry.', 'Second.'], messages)).toBe('first. Keep this. Retry; Second')
    expect(`${messages.saveFailed}${messages.saveFailedHint}`)
      .toBe('The last change was not saved. Click to retry')
    expect(`${withDetail(messages.saveFailed, 'network down', messages)}${messages.saveFailedHint}`)
      .toBe('The last change was not saved: network down. Click to retry')
    expect(`${withDetail(messages.saveFailed, 'network down.', messages)}${messages.saveFailedHint}`)
      .toBe('The last change was not saved: network down. Click to retry')
    expect(`${zh.saveFailed}${zh.saveFailedHint}`).toBe('上次修改未能保存，点击重试')
  })

  it('removes only a final full stop and preserves internal or non-period punctuation', () => {
    expect(withoutFinalStop('保留句中。只去末尾。')).toBe('保留句中。只去末尾')
    expect(withoutFinalStop('Keep the middle. Remove only the last.')).toBe('Keep the middle. Remove only the last')
    expect(withoutFinalStop('Already concise')).toBe('Already concise')
    expect(withoutFinalStop('仍在处理…')).toBe('仍在处理…')
    expect(withoutFinalStop('Wait...')).toBe('Wait...')
    expect(withoutFinalStop('Continue?')).toBe('Continue?')
  })
})

describe('copy punctuation policy', () => {
  it('removes the full stop from completed copy while retaining internal sentence fragments', () => {
    const fragments = new Set([
      'deleteSessionTarget',
      'deleteWorkspaceTarget',
      'deleteWorkspacePath',
    ])
    for (const dict of [EN_DICT, ZH_DICT]) {
      for (const [key, value] of Object.entries(dict)) {
        if (fragments.has(key)) {
          expect(value).toMatch(/[.。]$/)
          continue
        }
        expect(value, `${key} must not end with a full stop`).not.toMatch(/[.。]$/)
      }
    }
  })

  it('keeps plugin card descriptions free of a final full stop', () => {
    const readJson = (path: string): unknown => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'))
    const pkg = readJson('../package.json') as { description: string }
    const zhMeta = readJson('../locale/zh.json') as { meta: { description: string } }
    const enMeta = readJson('../locale/en.json') as { meta: { description: string } }
    for (const text of [pkg.description, zhMeta.meta.description, enMeta.meta.description]) {
      expect(text.endsWith('。') || text.endsWith('.')).toBe(false)
    }
  })
})

describe('permanent session deletion copy', () => {
  it('describes zero, one and many descendant sessions without placeholder plurals', () => {
    const none = sessionDeleteBody(0, messages)
    const one = sessionDeleteBody(1, messages)
    const many = sessionDeleteBody(2, messages)
    expect(none).toBe(messages.deleteSessionBody)
    expect(one).toBe(messages.deleteSessionChildBody(1))
    expect(many).toBe(messages.deleteSessionChildrenBody(2))

    expect(none).toContain('permanently deletes the session')
    expect(none).not.toContain('descendant')
    expect(one).toContain('1 descendant session (a subagent or side session)')
    expect(many).toContain('2 descendant sessions (subagents or side sessions)')
    for (const text of [none, one, many]) {
      expect(text).toContain('cannot be undone')
      expect(text).toContain('workspace directory, Git worktrees, and branches are not deleted')
      expect(text).toMatch(/undone\. The workspace/)
      expect(text.endsWith('.')).toBe(false)
      expect(text).not.toMatch(/\(s\)|\{count\}/)
    }
  })

  it('states the same scope and preserved data in Chinese for all counts', () => {
    const none = sessionDeleteBody(0, zh)
    const one = sessionDeleteBody(1, zh)
    const many = sessionDeleteBody(3, zh)
    expect(none).toBe(zh.deleteSessionBody)
    expect(none).not.toContain('附属会话')
    expect(one).toContain('1 个附属会话（子智能体或侧边会话）')
    expect(many).toContain('3 个附属会话（子智能体或侧边会话）')
    for (const text of [none, one, many]) {
      expect(text).toContain('且不可恢复')
      expect(text).toContain('工作区目录、Git worktree 和分支不会被删除')
      expect(text).toContain('不可恢复。工作区目录')
      expect(text.endsWith('。')).toBe(false)
      expect(text).not.toContain('{count}')
      expect(text).not.toContain('节点')
    }
  })
})
