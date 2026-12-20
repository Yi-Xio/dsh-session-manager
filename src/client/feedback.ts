/**
 * Presentation helpers shared by notices and dialogs.
 *
 * Routine outcomes use the business vocabulary in the dictionaries. Known
 * operation codes get a localized explanation instead of a Host-internal
 * message; unknown failures keep their original detail for diagnosis.
 */
import type { Messages } from './i18n.ts'

/** Failure codes with a user-facing explanation in the copy dictionary. */
const ERROR_COPY = {
  'session-not-found': 'errorSessionMissing',
  'workspace-not-found': 'errorWorkspaceMissing',
  'delete-preview-required': 'errorDeletePreviewExpired',
  'subagent-unsupported': 'errorSubagentMoveUnsupported',
  'side-unsupported': 'errorSideMoveUnsupported',
} as const satisfies Readonly<Record<string, keyof Messages>>

/** Error keys resolved by {@link actionErrorMessage}. */
type ActionErrorKey = (typeof ERROR_COPY)[keyof typeof ERROR_COPY]

/**
 * Remove the sentence-final full stop while preserving internal stops,
 * question/exclamation marks and three-dot ellipses.
 * @param text - completed display copy or an unknown diagnostic.
 * @returns the same copy without a final `。` or ASCII `.` stop.
 */
export function withoutFinalStop(text: string): string {
  const end = text.trimEnd()
  if (end.endsWith('...')) return end
  const last = end.at(-1)
  return last === '。' || last === '.' ? end.slice(0, -1).trimEnd() : end
}

/** Format one complete message followed by a localized detail separator. */
export function withDetail(
  prefix: string,
  detail: string,
  messages: Pick<Messages, 'detailSeparator'>,
): string {
  if (detail === '') return withoutFinalStop(prefix)
  return withoutFinalStop(`${prefix}${messages.detailSeparator}${detail}`)
}

/** Join independent notices without final full stops, using the locale's clause separator. */
export function joinNotices(
  notices: readonly string[],
  messages: Pick<Messages, 'clauseSeparator'>,
): string {
  return withoutFinalStop(notices.map(withoutFinalStop).join(messages.clauseSeparator))
}

/**
 * Resolve one failed operation into display copy.
 * @param error - thrown failure; a typed operation error may carry a known code.
 * @param messages - localized copy for known codes.
 * @returns localized explanation without a final full stop, or the original message for unknown failures.
 */
export function actionErrorMessage(
  error: unknown,
  messages: Pick<Messages, ActionErrorKey>,
): string {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined
  const key = typeof code === 'string' && Object.hasOwn(ERROR_COPY, code)
    ? (ERROR_COPY as Readonly<Record<string, ActionErrorKey>>)[code]
    : undefined
  if (key !== undefined) return messages[key]
  return withoutFinalStop(error instanceof Error ? error.message : String(error))
}
