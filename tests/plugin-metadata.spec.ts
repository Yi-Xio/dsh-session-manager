import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const packageRoot = resolve(import.meta.dirname, '..')

interface LocaleCard {
  readonly meta: {
    readonly title: string
    readonly description: string
    readonly detail: string
  }
}

function readText(path: string): string {
  return readFileSync(resolve(packageRoot, path), 'utf8')
}

function readJson<T>(path: string): T {
  return JSON.parse(readText(path)) as T
}

function assertInsidePackage(path: string): void {
  const relativePath = relative(packageRoot, path)
  expect(isAbsolute(relativePath) || relativePath.startsWith('..')).toBe(false)
}

const cards = {
  zh: readJson<LocaleCard>('locale/zh.json'),
  en: readJson<LocaleCard>('locale/en.json'),
} as const

describe('plugin page metadata', () => {
  it('uses the agreed one-sentence description in plugin metadata and manifest fallbacks', () => {
    const manifest = readJson<{ readonly description: string; readonly files: readonly string[] }>('package.json')
    expect(manifest.files).toContain('docs')

    for (const [locale, card] of Object.entries(cards)) {
      expect(card.meta.title.trim(), `${locale} title is required`).not.toBe('')
      expect(card.meta.description.trim(), `${locale} description is required`).not.toBe('')
    }

    const zhDescription = '将 工作区 中 工作区、会话 与 可嵌套分组 组织成统一树，支持拖动排序、会话跨工作区迁移、会话安全删除 与 多设备工作区状态同步'
    const enDescription = 'Organizes workspaces, sessions, and nested groups within a workspace into a unified tree, with drag-and-drop ordering, session moves between workspaces, safe session deletion, and cross-device workspace state sync'
    expect(cards.zh.meta.description).toBe(zhDescription)
    expect(cards.en.meta.description).toBe(enDescription)
    expect(manifest.description).toBe(`${zhDescription} | ${enDescription}`)
  })

  it('publishes localized one-image detail documents sharing one package-owned illustration', () => {
    const documents = new Map<string, { readonly alt: string; readonly image: string }>()
    for (const [locale, card] of Object.entries(cards)) {
      const target = card.meta.detail
      expect(target, `${locale} detail stays under docs/`).toMatch(/^docs\/[A-Za-z0-9._-]+\.md$/u)
      const documentPath = resolve(packageRoot, target)
      assertInsidePackage(documentPath)
      expect(statSync(documentPath).isFile()).toBe(true)

      const lines = readText(target).split(/\r?\n/u).filter(line => line.trim() !== '')
      expect(lines, `${target} contains only the feature image`).toHaveLength(1)
      const match = /^!\[([^\]]+)\]\(([^)\s]+)\)$/u.exec(lines[0] ?? '')
      expect(match, `${target} is one Markdown image with alternative text`).not.toBeNull()
      const [, alt = '', image = ''] = match ?? []
      expect(alt.trim()).not.toBe('')
      expect(image.startsWith('data:') || image.includes('://')).toBe(false)
      const imagePath = resolve(packageRoot, 'docs', image)
      assertInsidePackage(imagePath)
      expect(statSync(imagePath).isFile()).toBe(true)
      documents.set(locale, { alt, image: imagePath })
    }

    const zh = documents.get('zh')
    const en = documents.get('en')
    expect(zh?.image).toBe(en?.image)
    expect(zh?.alt).toMatch(/\p{Script=Han}/u)
    expect(en?.alt).not.toMatch(/\p{Script=Han}/u)
    expect(cards.zh.meta.detail).not.toBe(cards.en.meta.detail)
  })

  it('keeps the feature illustration self-contained, text-free and within the artwork size limit', () => {
    const imagePath = resolve(packageRoot, 'docs/preview.svg')
    assertInsidePackage(imagePath)
    expect(statSync(imagePath).isFile()).toBe(true)
    expect(statSync(imagePath).size).toBeLessThanOrEqual(1024 * 1024)

    const source = readFileSync(imagePath, 'utf8')
    const document = new DOMParser().parseFromString(source, 'image/svg+xml')
    expect(document.querySelector('parsererror')).toBeNull()
    const root = document.documentElement
    expect(root.localName).toBe('svg')
    expect(root.getAttribute('width')).toBe('640')
    expect(root.getAttribute('height')).toBe('300')
    expect(root.getAttribute('viewBox')).toBe('0 0 640 300')

    const forbidden = new Set([
      'text', 'tspan', 'textpath', 'style', 'script', 'foreignobject', 'image',
      'iframe', 'audio', 'video', 'animate', 'animatemotion', 'animatetransform', 'set',
    ])
    for (const element of [root, ...root.querySelectorAll('*')]) {
      expect(forbidden.has(element.localName), `forbidden SVG element <${element.localName}>`).toBe(false)
      for (const attribute of Array.from(element.attributes)) {
        expect(attribute.name.toLowerCase().startsWith('on'), `event handler ${attribute.name}`).toBe(false)
        expect(attribute.name.toLowerCase(), 'inline style attribute').not.toBe('style')
        expect(attribute.name.toLowerCase().endsWith('href'), `external reference ${attribute.name}`).toBe(false)
      }
    }
    expect(source).not.toMatch(/url\s*\(|@import|data:/iu)
  })
})
