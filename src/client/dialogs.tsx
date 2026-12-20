/**
 * Dialog layer: one modal, the shape of what it edits, and the copy it shows.
 *
 * The browser hands this layer a `Dialog` and a submit callback. Every dialog
 * kind is a variant of one type; each variant decides the title, description,
 * confirm label and whether a name field is required.
 */
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { useState } from 'react'
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { MAX_GROUP_NAME_LENGTH, type TreeParent } from '../shared/contract.ts'
import { actionErrorMessage } from './feedback.ts'
import type { Messages } from './i18n.ts'

/** Which dialog is on screen, and the facts it needs. */
export type Dialog =
  | {
    kind: 'createGroup'
    /** Target parent for the new generic group. */
    parent: TreeParent
    /** Derived role title/context for the dialog copy. */
    role: 'workspace' | 'session'
    /** When set, the new group immediately adopts this workspace. */
    moveWorkspaceId?: string
    /** When set, the new group immediately adopts this session. */
    moveSessionId?: SessionId
    /** When set, the new group immediately adopts this existing group. */
    moveGroupId?: string
  }
  | { kind: 'renameGroup'; groupId: string; current: string }
  | { kind: 'renameWorkspace'; workspaceId: WorkspaceId; current: string }
  | { kind: 'renameSession'; sessionId: SessionId; current: string }
  | { kind: 'deleteWorkspace'; workspaceId: WorkspaceId; title: string; path: string }
  | { kind: 'deleteGroup'; groupId: string; name: string }
  | {
    kind: 'deleteSession'
    sessionId: SessionId
    title: string
    token: string
    descendantCount: number
  }
  | {
    kind: 'moveSessionWorkspace'
    sessionId: SessionId
    title: string
    sourceWorkspaceTitle: string
    targetWorkspaceId: string
    targetWorkspaceTitle: string
    targetParent: TreeParent
    targetIndex: number
    targetGroupPath?: string
    targetPosition: number
  }

/** Identity of one dialog, so a new dialog starts from clean field values. */
export function dialogKey(current: Dialog): string {
  switch (current.kind) {
    case 'renameGroup': return `rename-group:${current.groupId}`
    case 'renameWorkspace': return `rename-workspace:${current.workspaceId}`
    case 'renameSession': return `rename-session:${current.sessionId}`
    case 'deleteWorkspace': return `delete-workspace:${current.workspaceId}`
    case 'moveSessionWorkspace':
      return `move-session-workspace:${current.sessionId}:${current.targetWorkspaceId}`
    case 'deleteSession': return `delete-session:${current.sessionId}:${current.token}`
    case 'deleteGroup': return `delete-group:${current.groupId}`
    default: return 'create-group'
  }
}

/** One field-bearing or confirming dialog, on the shipped modal. */
export function DialogHost({ dialog, busy, messages, close, submit }: {
  dialog: Dialog
  busy: boolean
  messages: Messages
  close: () => void
  submit: (name: string) => Promise<void>
}) {
  const [name, setName] = useState(() => currentName(dialog))
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const needsName = dialogNeedsName(dialog)
  const disabled = busy || pending
  const confirmLabel = dialogConfirmLabel(dialog, messages)
  const destructive = dialog.kind === 'deleteGroup'
    || dialog.kind === 'deleteWorkspace'
    || dialog.kind === 'deleteSession'
  const confirm = (): void => {
    if (disabled) return
    setPending(true)
    setError(undefined)
    // The dialog stays open with the failure on screen: a refused move,
    // delete or rename must not look like it worked.
    void submit(name)
      .catch((reason: unknown) => setError(actionErrorMessage(reason, messages)))
      .finally(() => setPending(false))
  }
  return (
    <Modal
      open
      className="dwo-dialog"
      contentClassName="dwo-dialog-content"
      onClose={() => { if (!disabled) close() }}
      title={dialogTitle(dialog, messages)}
      closeLabel={messages.close}
      description={dialogBody(dialog, messages)}
      footer={(
        <>
          <Button variant="outline" size="md" onClick={close} disabled={disabled}>{messages.cancel}</Button>
          <Button
            variant={destructive ? 'outline' : 'primary'}
            className={destructive ? 'dwo-dialog-danger-action' : undefined}
            size="md"
            onClick={confirm}
            disabled={disabled}
          >
            {disabled ? messages.working : confirmLabel}
          </Button>
        </>
      )}
    >
      {needsName && (
        <Input
          value={name}
          placeholder={dialogFieldLabel(dialog, messages)}
          aria-label={dialogFieldLabel(dialog, messages)}
          maxLength={dialogNameLimit(dialog)}
          data-modal-autofocus
          onChange={event => setName(event.target.value)}
        />
      )}
      {dialog.kind === 'moveSessionWorkspace' && (
        <MoveSessionWorkspaceSummary dialog={dialog} messages={messages} />
      )}
      {error !== undefined && <div className="dwo-dialog-error" role="alert">{error}</div>}
    </Modal>
  )
}

/** Whether one dialog edits a name. */
function dialogNeedsName(dialog: Dialog): boolean {
  return dialog.kind === 'createGroup'
    || dialog.kind === 'renameGroup'
    || dialog.kind === 'renameWorkspace'
    || dialog.kind === 'renameSession'
}

/**
 * The character cap of one dialog's name field, when the field has one.
 *
 * A group name is bounded by the group document, which the Host validates
 * whole: one name past {@link MAX_GROUP_NAME_LENGTH} and every save of that
 * document is refused as an invalid document. Capping the field keeps that
 * state unreachable. Workspace and Session titles belong to their own
 * controllers, which validate them themselves.
 */
function dialogNameLimit(dialog: Dialog): number | undefined {
  return dialog.kind === 'createGroup' || dialog.kind === 'renameGroup'
    ? MAX_GROUP_NAME_LENGTH
    : undefined
}

/** The name a rename dialog starts from. */
function currentName(dialog: Dialog): string {
  switch (dialog.kind) {
    case 'renameGroup':
    case 'renameWorkspace':
    case 'renameSession':
      return dialog.current
    default:
      return ''
  }
}

/** One dialog's heading. */
function dialogTitle(dialog: Dialog, messages: Messages): string {
  switch (dialog.kind) {
    case 'createGroup':
      if (dialog.role === 'session') {
        return dialog.parent.kind === 'group' ? messages.newChildSessionGroup : messages.newSessionGroup
      }
      return dialog.parent.kind === 'group' ? messages.newChildWorkspaceGroup : messages.newWorkspaceGroup
    case 'renameGroup': return messages.renameGroup
    case 'renameWorkspace': return messages.renameWorkspace
    case 'renameSession': return messages.renameSession
    case 'deleteWorkspace': return messages.deleteWorkspace
    case 'deleteGroup': return messages.deleteGroup
    case 'deleteSession': return messages.deleteSessionTitle
    case 'moveSessionWorkspace': return messages.moveSessionWorkspaceTitle
  }
}

/** One dialog's supporting sentence. */
function dialogBody(dialog: Dialog, messages: Messages): string | undefined {
  switch (dialog.kind) {
    case 'deleteWorkspace': {
      const facts = [messages.deleteWorkspaceTarget(dialog.title)]
      if (dialog.path !== '') facts.push(messages.deleteWorkspacePath(dialog.path))
      facts.push(messages.deleteWorkspaceBody)
      return facts.join(' ')
    }
    case 'deleteGroup': return messages.deleteGroupBody(dialog.name)
    case 'deleteSession':
      return [
        messages.deleteSessionTarget(dialog.title),
        sessionDeleteBody(dialog.descendantCount, messages),
      ].join(' ')
    case 'moveSessionWorkspace':
      return undefined
    default: return undefined
  }
}

/**
 * Resolve the permanent-delete explanation for the actual cascade size.
 *
 * The Host counts every descendant hidden child, both subagent and side
 * sessions. Keeping the zero, singular and plural forms explicit avoids a
 * misleading "0 descendant sessions" and English "(s)" placeholders.
 * @param count - verified descendant session count.
 * @param messages - localized copy templates for the three forms.
 * @returns the full consequence and preservation sentence.
 */
export function sessionDeleteBody(
  count: number,
  messages: Pick<Messages, 'deleteSessionBody' | 'deleteSessionChildBody' | 'deleteSessionChildrenBody'>,
): string {
  if (count <= 0) return messages.deleteSessionBody
  return (count === 1 ? messages.deleteSessionChildBody : messages.deleteSessionChildrenBody)(count)
}

/** Structured move summary: labeled source/target facts. */
function MoveSessionWorkspaceSummary({ dialog, messages }: {
  dialog: Extract<Dialog, { kind: 'moveSessionWorkspace' }>
  messages: Messages
}) {
  const facts = [
    { id: 'source', label: messages.moveSessionSourceLabel, value: dialog.title },
    { id: 'from', label: messages.moveSessionFromLabel, value: dialog.sourceWorkspaceTitle },
    { id: 'to', label: messages.moveSessionToLabel, value: dialog.targetWorkspaceTitle },
    {
      id: 'group',
      label: messages.moveSessionGroupLabel,
      value: dialog.targetGroupPath ?? messages.ungroupedTarget,
    },
    {
      id: 'position',
      label: messages.moveSessionPositionLabel,
      value: messages.moveSessionWorkspacePositionValue(dialog.targetPosition),
    },
  ] as const
  return (
    <div className="dwo-dialog-summary">
      <dl className="dwo-dialog-facts">
        {facts.map(fact => (
          <div key={fact.id} className="dwo-dialog-fact" data-dialog-fact={fact.id}>
            <dt>{fact.label}</dt>
            <dd>{fact.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

/** One dialog's primary-button label. */
function dialogConfirmLabel(dialog: Dialog, messages: Messages): string {
  switch (dialog.kind) {
    case 'deleteSession': return messages.deleteSessionAction
    case 'deleteGroup': return messages.deleteGroupAction
    case 'deleteWorkspace': return messages.deleteWorkspace
    case 'moveSessionWorkspace': return messages.moveSessionAction
    default: return messages.ok
  }
}

/** One dialog's field label, doubling as its placeholder. */
function dialogFieldLabel(dialog: Dialog, messages: Messages): string {
  switch (dialog.kind) {
    case 'renameWorkspace': return messages.nameWorkspace
    case 'renameSession': return messages.nameSession
    default: return messages.nameGroup
  }
}
