/**
 * Typed call-side boundary of the session operations core.
 *
 * The implementation remains plain JavaScript; this declaration pins the
 * narrow surface imported by the Host route so return shapes and method names
 * cannot drift silently without TypeScript reporting the mismatch.
 */
import type { SessionContext } from '../session-context.ts'

export interface SessionArtifact {
  meta: { id?: string; title?: string }
  path: string
}

export interface SessionCore {
  issueDeletePreview(ids: string[], descendants: Array<{ id: string }>): string
  consumeDeletePreview(token: string, ids: string[]): Set<string>
  findDescendantSubagents(
    rootSessionIds: string[],
    options?: { signal?: AbortSignal },
  ): Promise<Array<{ id: string }>>
  readSessionArtifact(
    sessionId: string,
    signal?: AbortSignal,
    options?: { headerOnly?: boolean },
  ): Promise<SessionArtifact | undefined>
  deleteSession(sessionId: string, options?: { allowed?: Set<string> }): Promise<Record<string, unknown>>
  moveSession(sessionId: string, targetWorkspaceId: string): Promise<Record<string, unknown>>
  mutate<T>(id: string, operation: () => T | Promise<T>): Promise<T>
  withSessionCatalog<T>(operation: () => T | Promise<T>): Promise<T>
}

export interface SessionCoreOptions {
  /** Absolute DSH home directory; session artifacts live under its `sessions/`. */
  home: string
}

export function createSessionCore(ctx: SessionContext, options: SessionCoreOptions): SessionCore
