/**
 * Consolidation trigger: runs the observer → reflector → dropper pipeline in
 * the background when a session's raw-token clocks are due. Triggered by the
 * persisted `turn/end` session event and by `agent/created` (a freshly
 * started or resumed session may already carry an unobserved backlog).
 * `agent/created` replaces the `agent/session-start` event removed in DSH
 * 0.1.6: it exists on both host generations, fires once per agent
 * registration (startup and resume alike), and reading only its `agent`
 * field keeps the payload shape compatible with either.
 *
 * {@link runConsolidationNow} is the manual entry behind the Memory tab's
 * "run now" action: passive mode's proactive surface, bypassing the passive
 * switch and the token clocks on the user's explicit request.
 *
 * Observer work has priority within a run: the reflector and dropper stages
 * still execute after it, in order, exactly like pi-observational-memory's
 * single consolidation pipeline.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  buildObservationsDropped,
  buildObservationsRecorded,
  buildObservationsScanned,
  buildReflectionsRecorded,
  foldLedger,
  fullProjection,
  latestCoverageSeq,
  observationToSummaryLine,
  rawTokensSinceObservationCoverage,
  rawTokensSinceReflectionCoverage,
  reflectionToSummaryLine,
  earlierSeq,
  eventsAfter,
  type Reflection,
} from '../ledger/index.ts'
import { resolveObserverChunkMaxTokens, resolveObservationsPoolTargetTokens } from '../config.ts'
import { serializeSourceAddressedEventChunks } from '../serialize.ts'
import type { OmRuntime, ResolveResult } from '../runtime.ts'
import { runDropper } from '../workers/dropper.ts'
import { runObserver } from '../workers/observer.ts'
import { runReflector } from '../workers/reflector.ts'
import { observationPoolMetrics } from '../workers/pool.ts'

type ResolvedModel = Extract<ResolveResult, { ok: true }>

/** Pipeline switches: `force` bypasses the token clocks (manual runs only). */
export interface ConsolidationOptions {
  force?: boolean
  /** Automatic entry: resolve the route before applying either token gate. */
  precheck?: boolean
  /** Manual caller cancellation; every model-request attempt has its own deadline. */
  signal?: AbortSignal
}

type Notify = (level: 'info' | 'warning', message: string) => void

function makeNotify(ctx: Context, runtime: OmRuntime): Notify {
  return (level, message) => {
    if (level === 'info' && !runtime.config.showWorkerNotifications) return
    const line = `[observational-memory] ${message}`
    if (level === 'info') ctx.logger.info(line)
    else ctx.logger.warn(line)
  }
}

/** Session ids the pipeline ignores: subagent children have no memory of their own. */
function isMemorySession(session: Session): boolean {
  return session.header.origin !== 'subagent'
}

export function registerConsolidationTrigger(ctx: Context, runtime: OmRuntime): void {
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end') return
    if (!isMemorySession(session)) return
    launch(ctx, runtime, session, { allowUninherited: true })
  })
  // DSH ≥0.1.6 dispatches agent/created serially and rejects creation on a
  // throwing listener; this one only enqueues a caught async launch, so it
  // never rejects and never re-enters the emitter. The explicit undefined
  // return satisfies the 0.1.6+ listener signature (undefined | Promise)
  // while staying assignable to the older void-returning contract.
  ctx.on('agent/created', ({ agent }): undefined => {
    if (!isMemorySession(agent.session)) return undefined
    launch(ctx, runtime, agent.session)
    return undefined
  })
}

interface LaunchOptions {
  /** A new turn/manual action may start fresh when no rollback RPC arrives. */
  allowUninherited?: boolean
}

function launch(ctx: Context, runtime: OmRuntime, session: Session, options: LaunchOptions = {}): void {
  void maybeLaunchConsolidation(ctx, runtime, session, options).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    ctx.logger.warn(`[observational-memory] consolidation failed: ${message}`)
  })
}

/** Exported for tests; the triggers above are the production callers. */
export async function maybeLaunchConsolidation(
  ctx: Context,
  runtime: OmRuntime,
  session: Session,
  options: LaunchOptions = {},
): Promise<void> {
  // Pick up live (DSH ≥0.1.7 volatile) profile edits; a no-op when unchanged.
  runtime.refreshConfig()
  // Inheriting a fork parent's ledger is not a proactive trigger: passive
  // mode keeps it, so a rolled-back branch holds on to the memory it shares
  // with its source even with every background worker disabled.
  const inherited = await runtime.ensureInherited(ctx, session)
  if (!inherited && options.allowUninherited !== true) return
  const config = runtime.config
  const sessionId: string = session.id
  if (config.passive) return
  // Coalesce (rather than drop) a trigger that arrives during an active run.
  // The active snapshot predates this event, so its owner performs one
  // trailing due-check with the latest session after settling.
  const owner = runtime.claimConsolidation(sessionId)
  if (owner === undefined) {
    runtime.consolidationPending.set(sessionId, { session, allowUninherited: options.allowUninherited === true })
    return
  }
  try {
    const commonEntries = await runtime.store.load(sessionId)
    const commonEvents = await session.readEvents()
    if (!rawTokensSinceObservationCoverage(commonEvents, commonEntries)
      && !rawTokensSinceReflectionCoverage(commonEvents, commonEntries)) return
    runtime.clearStageErrors(sessionId)
    await runConsolidationPipeline(ctx, runtime, session, { precheck: true })
  } finally {
    const released = runtime.releaseConsolidation(sessionId, owner)
    releaseDisposedSession(ctx, runtime, session)
    const pending = released ? runtime.consolidationPending.get(sessionId) : undefined
    if (pending !== undefined) {
      runtime.consolidationPending.delete(sessionId)
      launch(ctx, runtime, pending.session, { allowUninherited: pending.allowUninherited })
    }
  }
}

/**
 * A pipeline that outlived its session re-caches the dead session's ledger
 * (a late store.append re-reads from disk) and repopulates the per-session
 * runtime maps after session/disposed cleared them. When the session is no
 * longer attached by the time the run settles, release both again. The
 * on-disk ledger is durable and unaffected.
 */
function releaseDisposedSession(ctx: Context, runtime: OmRuntime, session: Session): void {
  const sessions = ctx.sessions as { get(id: string): unknown } | undefined
  // No registry to judge disposal against (exotic composition): leave the
  // entries to the session/disposed path rather than guessing.
  if (sessions === undefined) return
  if (sessions.get(session.id) !== undefined) return
  void runtime.store.flush().then(() => {
    runtime.store.evict(session.id)
    runtime.clearSession(session.id)
  })
}

/**
 * The manual consolidation entry behind the Memory tab's "run now" action —
 * passive mode's proactive surface. The user's explicit request bypasses the
 * passive switch and the token clocks (stages still no-op over an empty
 * backlog), while the per-session in-flight guard still applies.
 *
 * `ran: false` is reserved for subagent sessions and an already-active run;
 * a started pass reports its success or terminal worker error explicitly.
 */
export interface ConsolidationNowResult {
  /** False only when this session cannot run or another pass owns its slot. */
  ran: boolean
  /** Present when ran is true; false includes the terminal worker error. */
  succeeded?: boolean
  error?: string
}

export async function runConsolidationNow(
  ctx: Context,
  runtime: OmRuntime,
  session: Session,
  signal?: AbortSignal,
): Promise<ConsolidationNowResult> {
  runtime.refreshConfig()
  if (session.header.origin === 'subagent') return { ran: false }
  const sessionId: string = session.id
  // Claim the slot synchronously — before the first await — so a double
  // click cannot double-run the pipeline.
  const owner = runtime.claimConsolidation(sessionId)
  if (owner === undefined) return { ran: false }
  try {
    // A manual run is the explicit recovery path when an ordinary fork has no
    // provable source (or its rollback inheritance RPC never completed).
    await runtime.ensureInherited(ctx, session)
    runtime.clearStageErrors(sessionId)
    const succeeded = await runConsolidationPipeline(ctx, runtime, session, { force: true, signal })
    if (succeeded) return { ran: true, succeeded: true }
    const error = runtime.lastObserverError.get(sessionId)
      ?? runtime.lastReflectorError.get(sessionId)
      ?? runtime.lastDropperError.get(sessionId)
      ?? 'consolidation failed without a worker error'
    return { ran: true, succeeded: false, error }
  } finally {
    const released = runtime.releaseConsolidation(sessionId, owner)
    releaseDisposedSession(ctx, runtime, session)
    const pending = released ? runtime.consolidationPending.get(sessionId) : undefined
    if (pending !== undefined) {
      runtime.consolidationPending.delete(sessionId)
      launch(ctx, runtime, pending.session, { allowUninherited: pending.allowUninherited })
    }
  }
}

/** Exported for tests; `maybeLaunchConsolidation` is the production caller. */
export async function runConsolidationPipeline(
  ctx: Context,
  runtime: OmRuntime,
  session: Session,
  options: ConsolidationOptions = {},
): Promise<boolean> {
  const notify = makeNotify(ctx, runtime)
  const sessionId: string = session.id
  let agent: Agent | undefined
  try {
    agent = ctx.agents.get(session.id)
  } catch {
    agent = undefined
  }

  let cached: ResolveResult | undefined
  const resolveModel = async (): Promise<ResolvedModel> => {
    cached ??= await runtime.resolveModel(ctx, session, agent)
    if (cached.ok) {
      runtime.resolveFailureNotified.delete(sessionId)
      return cached
    }
    runtime.debug(sessionId, 'model_unavailable', { reason: cached.reason })
    if (!runtime.resolveFailureNotified.has(sessionId)) {
      runtime.resolveFailureNotified.add(sessionId)
      notify('warning', `memory worker skipped — ${cached.reason}`)
    }
    throw new Error(`memory worker model unavailable: ${cached.reason}`)
  }

  if (options.precheck === true) {
    try {
      // A common high threshold must not skip a model's lower override. The
      // resolved target stays cached and is shared by every following stage.
      const resolved = await resolveModel()
      const config = runtime.resolveWorkerConfig(resolved.target)
      const entries = await runtime.store.load(sessionId)
      const events = await session.readEvents()
      if (rawTokensSinceObservationCoverage(events, entries) < config.observeAfterTokens
        && rawTokensSinceReflectionCoverage(events, entries) < config.reflectAfterTokens) return false
    } catch (error) {
      // Precheck is part of the observer gate, not an unaccounted launch error.
      const { message, consecutiveFailures } = runtime.recordStageError(sessionId, 'observer', error)
      runtime.debug(sessionId, 'observer.error', { errorMessage: message, consecutiveFailures })
      notify('warning', `observer failed: ${message} (consecutive failures: ${consecutiveFailures})`)
      return false
    }
  }

  try {
    await runObserverStage(ctx, runtime, session, resolveModel, notify, options)
  } catch (error) {
    const { message, consecutiveFailures } = runtime.recordStageError(sessionId, 'observer', error)
    runtime.debug(sessionId, 'observer.error', { errorMessage: message, consecutiveFailures })
    notify('warning', `observer failed: ${message} (consecutive failures: ${consecutiveFailures})`)
    return false
  }

  let reflectorResult: { reflections: Reflection[]; coverageSeq?: number }
  try {
    reflectorResult = await runReflectorStage(ctx, runtime, session, resolveModel, notify, options)
  } catch (error) {
    const { message, consecutiveFailures } = runtime.recordStageError(sessionId, 'reflector', error)
    runtime.debug(sessionId, 'reflector.error', { errorMessage: message, consecutiveFailures })
    notify('warning', `reflector failed: ${message} (consecutive failures: ${consecutiveFailures})`)
    return false
  }

  try {
    await runDropperStage(ctx, runtime, session, resolveModel, notify, reflectorResult.reflections, reflectorResult.coverageSeq, options.signal)
  } catch (error) {
    const { message, consecutiveFailures } = runtime.recordStageError(sessionId, 'dropper', error)
    runtime.debug(sessionId, 'dropper.error', { errorMessage: message, consecutiveFailures })
    notify('warning', `dropper failed: ${message} (consecutive failures: ${consecutiveFailures})`)
    return false
  }
  return true
}

async function runObserverStage(
  ctx: Context,
  runtime: OmRuntime,
  session: Session,
  resolveModel: () => Promise<ResolvedModel>,
  notify: Notify,
  options: ConsolidationOptions = {},
): Promise<void> {
  const sessionId: string = session.id
  const entries = await runtime.store.load(sessionId)
  const events = await session.readEvents()
  const resolved = await resolveModel()
  const config = runtime.resolveWorkerConfig(resolved.target)
  const tokens = rawTokensSinceObservationCoverage(events, entries)
  // A manual run ignores the clock; an empty backlog still no-ops below.
  if (!options.force && tokens < config.observeAfterTokens) return

  const coverageSeq = latestCoverageSeq(entries, 'observations-recorded')

  // The full post-watermark range (not just source events): the serializer
  // skips non-source content but needs tool/call events for result labels.
  const backlog = eventsAfter(events, coverageSeq)
  const maxChunkTokens = resolveObserverChunkMaxTokens(config, resolved.contextWindow)
  const chunks = serializeSourceAddressedEventChunks(backlog, { maxTokens: maxChunkTokens })
  if (chunks.length === 0) return
  const memory = fullProjection(entries)
  const priorReflections = memory.reflections.map(reflectionToSummaryLine)
  const priorObservations = memory.observations.map(observationToSummaryLine)
  const accumulated = new Map<string, (typeof memory.observations)[number]>()

  for (const [index, { text: chunk, sourceEventSeqs, estimatedTokens: chunkTokens }] of chunks.entries()) {
    const coversUpToSeq = sourceEventSeqs.at(-1)
    if (coversUpToSeq === undefined) continue
    notify('info', `observer running on ~${chunkTokens.toLocaleString()}-token chunk ${index + 1}/${chunks.length} via ${resolved.target.provider}/${resolved.target.model}`)
    runtime.debug(sessionId, 'observer.start', {
      tokens,
      chunkTokens,
      chunkIndex: index + 1,
      chunkCount: chunks.length,
      sourceEventSeqs,
      provider: resolved.target.provider,
      model: resolved.target.model,
      viaOverride: resolved.viaOverride,
    })
    const observations = await runObserver(ctx, {
      target: resolved.target,
      priorReflections,
      priorObservations: [...priorObservations, ...Array.from(accumulated.values(), observationToSummaryLine)],
      chunk,
      allowedSourceEventSeqs: sourceEventSeqs,
      maxTurns: config.agentMaxTurns,
      requestTimeoutMs: config.modelRequestTimeoutSeconds * 1000,
      requestMaxRetries: config.modelRequestMaxRetries,
      requestRetryBaseDelayMs: config.modelRequestRetryBaseDelayMs,
      requestRetryMaxDelayMs: config.modelRequestRetryMaxDelayMs,
      requestRetryJitterRatio: config.modelRequestRetryJitterRatio,
      signal: options.signal,
    })
    options.signal?.throwIfAborted()
    // Every chunk is a complete worker run. A later failure must not erase an
    // earlier success from either the failure-streak accounting or the ledger.
    runtime.noteWorkerSuccess(sessionId, resolved.viaOverride)
    for (const observation of observations ?? []) {
      if (!accumulated.has(observation.id)) accumulated.set(observation.id, observation)
    }

    options.signal?.throwIfAborted()
    if (!observations || observations.length === 0) {
      // A call-free verdict is an intentional "nothing durable here" scan.
      // Commit this chunk's coverage before moving to the next one.
      const scanned = buildObservationsScanned(coversUpToSeq)
      if (scanned) await runtime.store.append(sessionId, scanned)
      const streak = runtime.noteObserverEmpty(sessionId)
      runtime.debug(sessionId, 'observer.empty', { coversUpToSeq, consecutiveEmpties: streak })
      if (streak >= 2) {
        notify('warning', `observer returned no observations in ${streak} consecutive runs; the worker model may not be calling the record_observations tool`)
      } else {
        notify('info', 'observer found nothing new in this chunk; coverage advanced')
      }
      continue
    }
    runtime.clearObserverEmpties(sessionId)

    const record = buildObservationsRecorded(observations, coversUpToSeq)
    if (!record) continue
    await runtime.store.append(sessionId, record)
    runtime.debug(sessionId, 'observer.appended', { count: observations.length, coversUpToSeq })
    notify('info', `${observations.length} observation${observations.length === 1 ? '' : 's'} recorded`)
  }
}

async function runReflectorStage(
  ctx: Context,
  runtime: OmRuntime,
  session: Session,
  resolveModel: () => Promise<ResolvedModel>,
  notify: Notify,
  options: ConsolidationOptions = {},
): Promise<{ reflections: Reflection[]; coverageSeq?: number }> {
  const sessionId: string = session.id
  const entries = await runtime.store.load(sessionId)
  const events = await session.readEvents()
  const resolved = await resolveModel()
  const config = runtime.resolveWorkerConfig(resolved.target)
  const reflectionTokens = rawTokensSinceReflectionCoverage(events, entries)
  // A forced run bypasses the threshold but not emptiness: with no new
  // source text since the last reflection, re-reflecting the unchanged pool
  // would spend a model call on the exact input it already crystallized.
  const reflectorDue = options.force ? reflectionTokens > 0 : reflectionTokens >= config.reflectAfterTokens
  if (!reflectorDue) return { reflections: [] }

  const observationCoverageSeq = latestCoverageSeq(entries, 'observations-recorded')
  if (observationCoverageSeq < 0) return { reflections: [] }
  // A manual run reflects on demand, but with an empty observation pool
  // there is nothing to crystallize; skip the model call entirely.
  if (options.force && foldLedger(entries).activeObservations.length === 0) return { reflections: [] }

  notify('info', `reflector running (~${reflectionTokens.toLocaleString()} tokens)`)
  const folded = foldLedger(entries)
  const reflections = await runReflector(ctx, {
    target: resolved.target,
    reflections: folded.reflections,
    observations: folded.activeObservations,
    maxTurns: config.agentMaxTurns,
    requestTimeoutMs: config.modelRequestTimeoutSeconds * 1000,
    requestMaxRetries: config.modelRequestMaxRetries,
    requestRetryBaseDelayMs: config.modelRequestRetryBaseDelayMs,
    requestRetryMaxDelayMs: config.modelRequestRetryMaxDelayMs,
    requestRetryJitterRatio: config.modelRequestRetryJitterRatio,
    signal: options.signal,
  })
  options.signal?.throwIfAborted()
  runtime.noteWorkerSuccess(sessionId, resolved.viaOverride)
  if (!reflections || reflections.length === 0) return { reflections: [] }

  options.signal?.throwIfAborted()
  const record = buildReflectionsRecorded(reflections, observationCoverageSeq)
  if (!record) return { reflections: [] }
  await runtime.store.append(sessionId, record)
  runtime.debug(sessionId, 'reflector.appended', { count: reflections.length, coversUpToSeq: record.coversUpToSeq })
  notify('info', `${reflections.length} reflection${reflections.length === 1 ? '' : 's'} crystallized`)
  return { reflections, coverageSeq: record.coversUpToSeq }
}

function mergeReflections(existing: Reflection[], additional: Reflection[]): Reflection[] {
  const seen = new Set(existing.map((reflection) => reflection.id))
  const merged = [...existing]
  for (const reflection of additional) {
    if (seen.has(reflection.id)) continue
    seen.add(reflection.id)
    merged.push(reflection)
  }
  return merged
}

async function runDropperStage(
  ctx: Context,
  runtime: OmRuntime,
  session: Session,
  resolveModel: () => Promise<ResolvedModel>,
  notify: Notify,
  sameRunReflections: Reflection[],
  sameRunReflectionCoverageSeq: number | undefined,
  signal?: AbortSignal,
): Promise<void> {
  if (sameRunReflectionCoverageSeq === undefined || sameRunReflections.length === 0) {
    return
  }

  const sessionId: string = session.id
  const entries = await runtime.store.load(sessionId)
  const observationCoverageSeq = latestCoverageSeq(entries, 'observations-recorded')
  if (observationCoverageSeq < 0) return

  const resolved = await resolveModel()
  const config = runtime.resolveWorkerConfig(resolved.target)
  const targetTokens = resolveObservationsPoolTargetTokens(config)
  const folded = foldLedger(entries)
  const metrics = observationPoolMetrics(folded.activeObservations, targetTokens)
  if (!metrics.ready) {
    runtime.debug(sessionId, 'dropper.not_ready', {
      observationTokens: metrics.observationTokens,
      targetTokens: metrics.targetTokens,
    })
    return
  }

  notify(
    'info',
    `dropper running after reflection — active observation pool ~${metrics.observationTokens.toLocaleString()} / ${metrics.targetTokens.toLocaleString()} target tokens`,
  )
  const reflectionsForDropper = mergeReflections(folded.reflections, sameRunReflections)
  const droppedIds = await runDropper(ctx, {
    target: resolved.target,
    reflections: reflectionsForDropper,
    observations: folded.activeObservations,
    targetTokens,
    maxTurns: config.agentMaxTurns,
    requestTimeoutMs: config.modelRequestTimeoutSeconds * 1000,
    requestMaxRetries: config.modelRequestMaxRetries,
    requestRetryBaseDelayMs: config.modelRequestRetryBaseDelayMs,
    requestRetryMaxDelayMs: config.modelRequestRetryMaxDelayMs,
    requestRetryJitterRatio: config.modelRequestRetryJitterRatio,
    signal,
  })
  signal?.throwIfAborted()
  runtime.noteWorkerSuccess(sessionId, resolved.viaOverride)

  const coversUpToSeq = earlierSeq(observationCoverageSeq, sameRunReflectionCoverageSeq)
  const record = coversUpToSeq !== undefined && droppedIds ? buildObservationsDropped(droppedIds, coversUpToSeq) : undefined
  runtime.debug(sessionId, 'dropper.append', { droppedIdsCount: droppedIds?.length ?? 0, coversUpToSeq })
  if (record) {
    signal?.throwIfAborted()
    await runtime.store.append(sessionId, record)
    notify('info', `${record.observationIds.length} observation${record.observationIds.length === 1 ? '' : 's'} dropped from active memory`)
  }
}
