/**
 * Compaction integration: when DSH's compaction engine makes its
 * summarization call (`purpose: 'compaction'`), answer it with the rendered
 * memory projection instead of a model call — pi-observational-memory's
 * `session_before_compact` equivalent. Compaction becomes a deterministic
 * render: no model call, no waiting on background workers.
 *
 * An empty projection declines ownership (`next()`), so the native
 * summarizer keeps working until memory exists.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
// Type-only: merges the compaction/* session event types into SessionEventMap.
import type {} from '@deepseek-ai/dsh-compaction'

// Declare the 'compaction' request purpose locally (identical to the entry
// declared by @deepseek-ai/dsh-compaction-basic/types, verified in
// packages/compaction/compaction-basic/src/types.ts of DSH 0.4.0-rc.1) so the
// plugin does not require @deepseek-ai/dsh-compaction-basic as a resolvable
// module when a TypeScript consumer type-checks this package's entry point.
declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'compaction': true
  }
}
import {
  buildCompactionProjection,
  renderSummary,
  type Observation,
  type Reflection,
  type VisibleMemoryRecord,
} from '../ledger/index.ts'
import type { OmRuntime } from '../runtime.ts'

/** A rendered memory summary parked between summarization and commit. */
type PendingVisible = {
  text: string
  fullFold: boolean
  upToSeq: number
  foldUpToSeq?: number
  observations: Observation[]
  reflections: Reflection[]
}

/**
 * Recover the compaction cut: the log seq of the last replayed shadowed node.
 *
 * The summarization request replays the shadowed region verbatim (plus a
 * trailing instruction message the engine mints fresh), so the cut is the
 * last request message whose id exists in the session log. Falls back to the
 * log tip when no request message matches (unusual — e.g. a custom engine).
 * Request-input messages without an id (fresh instruction rows) never match.
 * Reads history asynchronously through `readEvents()`, never the deprecated
 * synchronous `snapshotEvents()`.
 */
async function compactionCutSeq(
  session: Session,
  messages: readonly { id?: string | undefined }[],
): Promise<number> {
  const seqByMessageId = new Map<string, number>()
  for (const event of await session.readEvents()) {
    const data = event.data as { message?: { id?: unknown } } | undefined
    const messageId =
      event.type === 'user/message'
        ? (event.data as { id?: unknown }).id
        : data?.message?.id
    if (typeof messageId === 'string') seqByMessageId.set(messageId, event.seq)
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const id = messages[i].id
    if (id === undefined) continue
    const seq = seqByMessageId.get(id)
    if (seq !== undefined) return seq
  }
  return Math.max(0, session.seq - 1)
}

export function registerCompactionHook(ctx: Context, runtime: OmRuntime): void {
  /** sessionId → rendered memory awaiting its compaction's durable commit. */
  const pending = new Map<string, PendingVisible>()
  /** sessionId → compactionId whose summary event was durably appended. */
  const summarized = new Map<string, string>()
  // A compaction aborted between the summarization call and its end event
  // leaves its entry parked until the next render overwrites it or the
  // session disposes — bounded to one entry per session by design.

  // The summarization call runs between `compaction/start` and
  // `compaction/summary`; the waterfall sees it by its `purpose` marker.
  ctx.on(
    'llm/stream',
    async function* (options, next) {
      if (options.purpose !== 'compaction') return yield* next()
      const sessionId = options.sessionId
      if (sessionId === undefined) return yield* next()
      const session = ctx.sessions.get(sessionId)
      if (!session) return yield* next()
      if (session.header.origin === 'subagent') return yield* next()

      // Pick up live (DSH ≥0.1.7 volatile) profile edits before reading config.
      runtime.refreshConfig()
      let parked: PendingVisible
      try {
        // A forked branch renders from the memory it inherited at the cut.
        await runtime.ensureInherited(ctx, session)
        const entries = await runtime.store.load(sessionId)
        let agent
        try { agent = ctx.agents.get(sessionId) } catch { agent = undefined }
        const config = runtime.resolveSessionConfig(ctx, session, agent)
        // Fold through the compaction cut — the last shadowed surface node —
        // not the raw log tip: the retained tail stays verbatim in context, so
        // folding through it would duplicate those observations into the
        // summary (pi anchors this projection at firstKeptEntryId).
        const tipSeq = await compactionCutSeq(session, options.messages)
        const projection = buildCompactionProjection(entries, tipSeq, {
          observationsPoolMaxTokens: config.observationsPoolMaxTokens,
        })
        const text = renderSummary(projection.reflections, projection.observations)
        if (text.length === 0) return yield* next()
        parked = {
          text,
          fullFold: projection.fullFold,
          upToSeq: tipSeq,
          observations: projection.observations,
          reflections: projection.reflections,
        }
        pending.set(sessionId, parked)
      } catch (error) {
        // Never let memory work break compaction: fall through to the native
        // summarizer on any failure.
        ctx.logger.warn(
          `[observational-memory] memory projection failed (${error instanceof Error ? error.message : String(error)}); using native summarization`,
        )
        return yield* next()
      }

      ctx.logger.info('[observational-memory] compaction rendered from memory (no model call)')
      yield { type: 'block-start', index: 0, blockType: 'text' } satisfies StreamChunk
      yield { type: 'text-delta', index: 0, text: parked.text } satisfies StreamChunk
      yield { type: 'block-end', index: 0, block: { type: 'text', text: parked.text } } satisfies StreamChunk
      yield { type: 'finish', reason: { kind: 'stop' } } satisfies StreamChunk
    },
    { global: true, prepend: true },
  )

  // Anchor the commit boundary to the shadowed range the engine actually
  // recorded in `compaction/summary` (DSH 0.4.0 replays a prefix that may omit
  // oldest messages, and quotes recent dialogue after the summary).
  ctx.on('session/event', (session, event) => {
    const sessionId: string = session.id
    if (event.type === 'compaction/summary') {
      if (!pending.has(sessionId)) return
      summarized.set(sessionId, event.data.compactionId)
      const lastShadowed = event.data.shadowedSeqs.at(-1)
      const parked = pending.get(sessionId)
      if (parked !== undefined && typeof lastShadowed === 'number') {
        // `upToSeq` becomes the true shadowed cut (seq of the last shadowed
        // surface node) so ledger inheritance (`upToSeq <= fork boundary`)
        // copies visible memory to branches cut past the checkpoint. Keep the
        // original fold boundary in `foldUpToSeq` so maintenance/drift reads
        // know which events were actually folded into `observations`.
        const foldedUpToSeq = parked.upToSeq
        pending.set(sessionId, {
          ...parked,
          upToSeq: lastShadowed,
          ...(lastShadowed !== foldedUpToSeq ? { foldUpToSeq: foldedUpToSeq } : {}),
        })
      }
      return
    }
    if (event.type !== 'compaction/end') return
    const parked = pending.get(sessionId)
    pending.delete(sessionId)
    const summaryId = summarized.get(sessionId)
    summarized.delete(sessionId)
    // A compaction that failed before `compaction/summary` committed nothing.
    if (!parked || summaryId !== event.data.compactionId) return
    if (event.data.error !== undefined) return
    const record: VisibleMemoryRecord = {
      kind: 'visible-memory',
      text: parked.text,
      upToSeq: parked.upToSeq,
      ...(parked.foldUpToSeq === undefined ? {} : { foldUpToSeq: parked.foldUpToSeq }),
      fullFold: parked.fullFold,
      compactionId: event.data.compactionId,
      observations: parked.observations,
      reflections: parked.reflections,
    }
    void runtime.store.append(sessionId, record).catch(() => {})
  })

  // A session leaving the store never commits its parked render; drop it,
  // flush pending ledger writes, then release the cached ledger and every
  // per-session runtime entry (the JSONL on disk keeps memory durable).
  ctx.on('session/disposed', (session) => {
    const sessionId: string = session.id
    pending.delete(sessionId)
    summarized.delete(sessionId)
    void runtime.store.flush().then(() => {
      runtime.store.evict(sessionId)
      runtime.clearSession(sessionId)
    })
  })
}
