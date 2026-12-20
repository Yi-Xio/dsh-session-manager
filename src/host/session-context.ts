/**
 * Explicit Host context port handed to the session operations core.
 *
 * The copied JavaScript core historically received the whole Cordis context
 * and reached into any service it needed. This facade exposes only the current
 * members it uses (logger, live session/agent/workspace services and the
 * event/hook dispatchers), so the boundary can be reviewed in one place.
 */
import type { Context } from '@deepseek-ai/cordis'

interface SessionLogger {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
}

/** Narrow runtime surface consumed by the session core and its helpers. */
export interface SessionContext {
  readonly logger: SessionLogger
  readonly sessions?: unknown
  readonly agents?: unknown
  readonly workspaceRegistry?: unknown
  get(name: string): unknown
  waterfall?(...args: unknown[]): unknown
  parallel?(...args: unknown[]): unknown
  emit?(...args: unknown[]): unknown
}

/**
 * Build the narrow session-core context from the plugin's Cordis context.
 * @param ctx - plugin host context.
 * @returns facade exposing only the session core's consumed members.
 */
export function createSessionContext(ctx: Context): SessionContext {
  const source = ctx as unknown as Record<string, unknown>
  const read = (name: string): unknown => {
    try {
      return source[name]
    } catch {
      return undefined
    }
  }
  const callable = (name: string): ((...args: unknown[]) => unknown) => {
    const value = read(name)
    return (...args: unknown[]): unknown => {
      if (typeof value !== 'function') return undefined
      return (value as (...inner: unknown[]) => unknown).apply(ctx, args)
    }
  }
  return {
    get logger(): SessionLogger {
      return read('logger') as SessionLogger
    },
    get sessions(): unknown {
      return read('sessions')
    },
    get agents(): unknown {
      return read('agents')
    },
    get workspaceRegistry(): unknown {
      return read('workspaceRegistry')
    },
    get(name: string): unknown {
      try {
        if (typeof ctx.get === 'function') return ctx.get(name)
      } catch {
        // Fall through to direct property lookup below.
      }
      return read(name)
    },
    ...(typeof source.waterfall === 'function' ? { waterfall: callable('waterfall') } : {}),
    ...(typeof source.parallel === 'function' ? { parallel: callable('parallel') } : {}),
    ...(typeof source.emit === 'function' ? { emit: callable('emit') } : {}),
  }
}
