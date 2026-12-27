/**
 * Rollback (回退) logic for user messages: rolling back to a message means
 * forking the session at the completed-turn boundary right before it (a
 * session can only be cut at a `turn/end`) and restoring the message text
 * into the new branch's composer, so the user can edit and resend.
 * Non-destructive: the source session keeps its history on its own branch.
 */

/** The event slice rollback needs from the client session event window. */
export interface RollbackEventView {
  seq: number
  type: string
}

/**
 * The fork anchor for rolling back to just before `messageSeq`: the seq of
 * the last `turn/end` strictly before the message. Undefined when the message
 * belongs to the first completed turn — DSH cannot fork an empty prefix, so
 * the first user message has no rollback point.
 */
export function findRollbackAnchor(
  events: readonly RollbackEventView[],
  messageSeq: number,
): number | undefined {
  let anchor: number | undefined
  for (const event of events) {
    if (event.seq >= messageSeq) break
    if (event.type === 'turn/end') anchor = event.seq
  }
  return anchor
}

type ContentBlockView = { type?: string; text?: string }

/**
 * The plain text a rollback restores into the composer: the message's text
 * blocks joined, matching what the copy action writes.
 */
export function userTextOf(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return (content as ContentBlockView[])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('')
}

/**
 * Whether the message carries image/file attachments. Rolling back restores
 * text only (a draft cannot reattach uploaded objects), so attachment-bearing
 * messages stay rollback-disabled.
 */
export function hasAttachments(content: unknown): boolean {
  if (!Array.isArray(content)) return false
  return (content as ContentBlockView[]).some((block) => block?.type === 'image' || block?.type === 'file')
}

/** Client session operations needed to create and restore one rollback branch. */
export interface RollbackSessions {
  fork(opts: {
    sessionId: string
    atSeq: number
    increaseTitle: true
    onCreated?: (childId: string) => void
  }): Promise<string>
  /** Retain the child session scope and keep it alive until the draft is persisted. */
  retainAgentScope?(id: string): { release(): void }
  scope(id: string): unknown
}

/**
 * Fork and restore a rollback draft without silently losing it. DSH 0.4.0
 * removed `sessions.open`; navigation is performed by `openSession` (backed by
 * `uiWorkspace.openSession`), which retains the session for the main view.
 *
 * Sequencing on DSH 0.4.0:
 * 1. `retainAgentScope(childId)` materializes the child's Agent scope without
 *    opening history.
 * 2. `ctx.conversation.input.for(scope)` creates the session's input shell on
 *    demand and loads any stored draft synchronously; `setDraft` publishes to
 *    the shell and editor immediately.
 * 3. `openSession(childId)` selects the child in the main view; the mounted
 *    Conversation binds draft persistence and calls `persistDraft()`, which
 *    writes the restored draft into the persisted `dsh.conversation` store.
 *    Keeping `reference` alive until after `openSession` returns (and one tick
 *    for mount effects via `waitForDraftPersist`) prevents scope disposal from
 *    dropping an unpersisted draft when the user is not currently looking at
 *    the input bar.
 */
export async function forkRollbackSession(
  sessions: RollbackSessions,
  sessionId: string,
  anchorSeq: number,
  text: string,
  restoreDraft: (scope: unknown, text: string) => void,
  notify: (failure: 'fork' | 'inherit' | 'restore') => void,
  openSession: (childId: string) => void,
  /** Prove and copy the parent's ledger on hosts that omit ordinary-fork lineage. */
  inheritFork?: (childId: string) => Promise<void>,
  /** Optional extra settle wait (e.g. Conversation mount + persistDraft). */
  afterOpen?: () => Promise<void>,
): Promise<void> {
  let createdChildId: string | undefined
  let childId: string
  try {
    childId = await sessions.fork({
      sessionId,
      atSeq: anchorSeq,
      increaseTitle: true,
      onCreated: id => { createdChildId = id },
    })
  } catch {
    // A title rename can fail after the Host already created the child. In
    // that case continue opening/restoring that child instead of reporting
    // that no fork exists and inviting the user to create another one.
    if (createdChildId === undefined) {
      notify('fork')
      return
    }
    childId = createdChildId
  }

  try {
    await inheritFork?.(childId)
  } catch {
    notify('inherit')
    return
  }

  let reference: { release(): void } | undefined
  let settled = false
  try {
    reference = sessions.retainAgentScope?.(childId)
    const scope = sessions.scope(childId)
    if (scope === undefined) throw new Error('rollback child scope is unavailable')
    restoreDraft(scope, text)
    openSession(childId)
    settled = true
    await afterOpen?.()
  } catch {
    notify('restore')
  } finally {
    if (settled) {
      // Let mount effects flush persistDraft before releasing the retain-only
      // reference; uiWorkspace.openSession itself retains the session anyway.
      const release = reference?.release
      if (release) setTimeout(() => release.call(reference), 100)
    } else {
      reference?.release()
    }
  }
}
