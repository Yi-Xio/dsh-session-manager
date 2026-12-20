import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createSessionContext } from '../src/host/session-context.ts'
import { createSessionCore } from '../src/host/session/session-core.js'

describe('session core context port', () => {
  it('forwards only consumed members and binds hook methods to the host context', () => {
    const logger = { info: vi.fn(), warn: vi.fn() }
    const services: Record<string, unknown> = { workspaceRegistry: { list: [] } }
    const ctx = {
      logger,
      sessions: { marker: 'sessions' },
      agents: { marker: 'agents' },
      workspaceRegistry: { marker: 'direct-registry' },
      secret: 'not exposed',
      get(name: string): unknown {
        expect(this).toBe(ctx)
        return name === 'workspaceRegistry' ? services.workspaceRegistry : undefined
      },
      waterfall(...args: unknown[]): unknown {
        expect(this).toBe(ctx)
        return ['waterfall', ...args]
      },
      parallel(...args: unknown[]): unknown {
        expect(this).toBe(ctx)
        return ['parallel', ...args]
      },
      emit(...args: unknown[]): unknown {
        expect(this).toBe(ctx)
        return ['emit', ...args]
      },
    }
    const port = createSessionContext(ctx as unknown as Context)
    expect(port.logger).toBe(logger)
    expect(port.sessions).toBe(ctx.sessions)
    expect(port.agents).toBe(ctx.agents)
    expect(port.workspaceRegistry).toBe(ctx.workspaceRegistry)
    expect(port.get('workspaceRegistry')).toBe(services.workspaceRegistry)
    expect(port.waterfall?.('event', 1)).toEqual(['waterfall', 'event', 1])
    expect(port.parallel?.('event', 2)).toEqual(['parallel', 'event', 2])
    expect(port.emit?.('event', 3)).toEqual(['emit', 'event', 3])
    expect((port as unknown as Record<string, unknown>).secret).toBeUndefined()
    expect(Object.keys(port)).not.toContain('secret')
  })

  it('omits missing hooks and tolerates an unavailable service lookup', () => {
    const logger = { info: vi.fn(), warn: vi.fn() }
    const ctx = {
      logger,
      sessions: { marker: 'sessions' },
      direct: 'value',
      get(): unknown {
        throw new Error('no service lookup')
      },
      get throwing(): never {
        throw new Error('property unavailable')
      },
    }
    const port = createSessionContext(ctx as unknown as Context)
    expect(port.waterfall).toBeUndefined()
    expect(port.parallel).toBeUndefined()
    expect(port.emit).toBeUndefined()
    expect(port.get('direct')).toBe('value')
    expect(port.get('throwing')).toBeUndefined()
    expect(port.agents).toBeUndefined()
  })

  it('constructs the core and issues a preview token through the narrow port', () => {
    const logger = { info: vi.fn(), warn: vi.fn() }
    const port = createSessionContext({
      logger,
      get(): undefined { return undefined },
    } as unknown as Context)
    const core = createSessionCore(port, { home: '/tmp/dsm-session-context-test' })
    const token = core.issueDeletePreview(['s1'], [])
    expect(typeof token).toBe('string')
    expect(core.consumeDeletePreview(token, ['s1']).has('s1')).toBe(true)
  })
})
