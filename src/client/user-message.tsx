/**
 * The rollback-enabled user message action on DSH 0.4.0.
 *
 * DSH 0.4.0 declares `conversation.chat.user-actions` on the built-in `user`
 * entry of `conversation.chat.node` and renders its list occupants inside the
 * shipped `UserMessageNodeView`'s own action row (after copy). Contributing one
 * list entry keeps the official bubble, text/reference Factory pipeline,
 * attachments, message-source decorations, and other plugins' actions intact;
 * shadowing `conversation.chat.node` would replace all of them at once.
 */
import { memo, useEffect, useId, useRef, useState } from 'react'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { LocaleKey } from './locales.ts'
import css from './user-message.module.css'

// Curved undo arrow (the shared icon set has no undo glyph).
function IconRollbackGlyph() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M6.5 3.5 3 7l3.5 3.5M3 7h6a4 4 0 0 1 0 8H7.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export type RollbackActionTranslate = (key: LocaleKey, params?: Record<string, string | number>) => string

/** Owner currency of `conversation.chat.user-actions` (mirrors UserActionOwnerProps). */
export interface UserActionOwnerLike {
  messageId: string
}

/**
 * Outcome of one rollback attempt:
 * - `ok`: child opened with the restored draft
 * - `unavailable`: this message can never offer a rollback point (first turn, attachments, no text)
 * - `blocked`: no completed turn boundary is reachable in loaded history yet
 * - `fork` | `inherit` | `restore`: stage that failed
 */
export type RollbackOutcome = 'ok' | 'unavailable' | 'blocked' | 'fork' | 'inherit' | 'restore'

/** The rollback callbacks the client entry injects into the action button. */
export interface RollbackActionInjected {
  /** Perform rollback for one durable user message. */
  rollbackMessage: (messageId: string) => Promise<RollbackOutcome>
  /**
   * Synchronous pre-check against the loaded event window. Returns false when
   * the message is known to have no rollback anchor (first turn), no text, or
   * attachments; true when it is eligible or older history is still unloaded.
   */
  canRollbackMessage?: (messageId: string) => boolean
}

export const OmRollbackUserAction = memo(function OmRollbackUserAction(
  props: Partial<UserActionOwnerLike> & Partial<RollbackActionInjected> & { t: RollbackActionTranslate },
) {
  const { t, messageId } = props
  const [pending, setPending] = useState(false)
  const [permanentlyUnavailable, setPermanentlyUnavailable] = useState(false)
  const inFlight = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const reasonId = useId()
  const runnable = typeof messageId === 'string' && messageId !== '' && props.rollbackMessage !== undefined
  const precheckOk = runnable && (props.canRollbackMessage === undefined || props.canRollbackMessage(messageId!))
  const available = precheckOk && !pending && !permanentlyUnavailable

  const onRollback = (): void => {
    if (inFlight.current || !runnable || !available) return
    const run = props.rollbackMessage!
    inFlight.current = true
    setPending(true)
    void Promise.resolve(run(messageId))
      .then((outcome) => {
        if (mounted.current && outcome === 'unavailable') setPermanentlyUnavailable(true)
      })
      .catch(() => {})
      .finally(() => {
        inFlight.current = false
        if (mounted.current) setPending(false)
      })
  }

  const tooltipLabel = permanentlyUnavailable
    ? t('message.rollbackUnavailable')
    : t('message.rollback')
  const reasonText = permanentlyUnavailable
    ? t('message.rollbackUnavailable')
    : t('message.rollbackUnavailable')

  return (
    <>
      <Tooltip label={tooltipLabel} side="bottom">
        <button
          type="button"
          className={css.action}
          aria-label={t('message.rollback')}
          aria-disabled={available ? undefined : true}
          aria-describedby={available ? undefined : reasonId}
          data-unavailable={available ? undefined : true}
          data-action-ongoing={pending || undefined}
          onClick={available ? onRollback : undefined}
        >
          <IconRollbackGlyph />
        </button>
      </Tooltip>
      {!available && <span id={reasonId} className={css.visuallyHidden}>{reasonText}</span>}
    </>
  )
})
