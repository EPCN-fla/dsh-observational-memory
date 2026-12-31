/**
 * The plugin's Typert Remote face: unary endpoints the browser Memory tab
 * calls through the API Gateway (`POST /api/observationalMemory/<method>`).
 *
 * `/om:status` and `/om:view` exist in the pi reference as interactive slash
 * commands; DSH surfaces their content in the conversation's Memory view tab
 * instead, so these endpoints return the rendered report text. Debug logs
 * (written when `debugLog` is on) are returned as a bounded tail, and `run`
 * backs the tab's manual "run now" consolidation action.
 */
import { open } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { SessionLogOffset, type SessionId } from '@deepseek-ai/dsh-session'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { debugLogPath } from './debug-log.ts'
import { runConsolidationNow } from './hooks/consolidation.ts'
import { buildStatusText, buildViewText, type ViewMode } from './report.ts'
import { storageRoot, type OmRuntime } from './runtime.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'observational-memory/session-unavailable': { readonly sessionId: string }
  }
}

/** Minimal measured-pressure shape of the token meter service. */
interface TokenMeterLike {
  measure(session: { id: string } & object): { totalTokens: number }
}

export interface OmSessionRequest {
  sessionId: SessionId
}

export interface OmViewRequest extends OmSessionRequest {
  mode?: ViewMode
}

export interface OmForkRequest extends OmSessionRequest {
  /** Source of the ordinary rollback fork; DSH ≥0.2.2 no longer persists it. */
  sourceSessionId: SessionId
  /** Exact inclusive source event seq used as the fork cut. */
  atSeq: number
}

export interface OmLogsRequest extends OmSessionRequest {
  /** Tail bound; defaults to {@link DEFAULT_LOG_LINES}. */
  maxLines?: number
}

export interface OmTextValue {
  text: string
}

export interface OmLogsValue extends OmTextValue {
  /** Whether debugLog recording is on; when off there is never text. */
  enabled: boolean
}

export interface OmRunValue {
  /** Whether this call ran the pipeline (false: busy, or not a memory session). */
  ran: boolean
  /** Present when ran is true. False means a terminal, non-retried worker error. */
  succeeded?: boolean
  /** Terminal worker failure suitable for the Memory tab's error region. */
  error?: string
}

export interface OmInheritanceValue {
  /** False when this runtime had already completed the child's explicit inheritance. */
  inherited: boolean
}

/** Bounded log tail: enough for a debugging session, small enough for RPC. */
export const DEFAULT_LOG_LINES = 200
export const MAX_LOG_LINES = 1000
/** Read window for tail extraction; lines beyond it stay unread on disk. */
const LOG_TAIL_BYTES = 256 * 1024

/**
 * The last `bound` NDJSON lines without reading the whole file: debug logs
 * are append-only and unrotated, so a naive readFile would pull megabytes
 * through every tab refresh.
 */
async function readLogTail(path: string, bound: number): Promise<string> {
  const handle = await open(path, 'r')
  try {
    const { size } = await handle.stat()
    const length = Math.min(size, LOG_TAIL_BYTES)
    const start = size - length
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, start)
    let text = buffer.toString('utf8')
    if (start > 0) {
      // The window likely opens mid-line; drop the partial first line.
      const firstNewline = text.indexOf('\n')
      text = firstNewline === -1 ? '' : text.slice(firstNewline + 1)
    }
    const lines = text.split('\n').filter((line) => line.length > 0)
    return lines.slice(-bound).join('\n')
  } finally {
    await handle.close()
  }
}

function sessionIdOf(request: OmSessionRequest): SessionId {
  if (typeof request?.sessionId !== 'string' || request.sessionId.length === 0) {
    throw new RemoteError('gateway/bad-request', 'sessionId must be a non-empty string', {})
  }
  return request.sessionId
}

/** Attached session, or a domain error the tab renders as-is. */
function attachedSession(ctx: Context, sessionId: SessionId) {
  const session = ctx.sessions.get(sessionId)
  if (!session) {
    throw new RemoteError(
      'observational-memory/session-unavailable',
      `session "${sessionId}" is not attached; open it to inspect its memory`,
      { sessionId },
    )
  }
  return session
}

type OmRemoteDecorator = <This extends object, Args extends unknown[], Result>(
  method: (this: This, ...args: Args) => Result,
  context: ClassMethodDecoratorContext<This, (this: This, ...args: Args) => Result>,
) => void

/** Session-scoped on DSH ≥0.2.1; legacy Typert accepts only a name string. */
export function remoteForSession(name: 'status' | 'view' | 'run' | 'logs'): OmRemoteDecorator {
  try {
    return (Remote as unknown as (options: {
      name: string
      resources: { session: (request: OmSessionRequest) => SessionId }
    }) => OmRemoteDecorator)({ name, resources: { session: request => request.sessionId } })
  } catch {
    return Remote(name) as OmRemoteDecorator
  }
}

/** Ordinary fork inheritance reads source and writes child: authorize both. */
export function remoteForFork(): OmRemoteDecorator {
  try {
    return (Remote as unknown as (options: {
      name: string
      resources: { session: (request: OmForkRequest) => readonly SessionId[] }
    }) => OmRemoteDecorator)({
      name: 'inherit',
      resources: { session: request => [request.sessionId, request.sourceSessionId] },
    })
  } catch {
    return Remote('inherit') as OmRemoteDecorator
  }
}

export class OmApiService extends TypertRemoteService {
  constructor(
    ctx: Context,
    private readonly runtime: OmRuntime,
  ) {
    super(ctx, 'observationalMemory', { namespace: 'observationalMemory' })
  }

  /** `/om:status` content for one attached session. */
  @remoteForSession('status')
  // `signal` is the SRC transport-cancellation parameter (final position).
  async status(request: OmSessionRequest, signal?: AbortSignal): Promise<OmTextValue> {
    const sessionId = sessionIdOf(request)
    const session = attachedSession(this.ctx, sessionId)
    this.runtime.refreshConfig()
    await this.runtime.ensureInherited(this.ctx, session)
    const agent = this.ctx.agents.get(sessionId)
    const { config: sessionConfig, contextWindow } = await this.runtime.sessionThresholdContext(this.ctx, session, agent)
    const workerConfig = this.runtime.config.model !== undefined
      ? await (async () => {
        const resolved = await this.runtime.resolveModel(this.ctx, session, agent)
        return resolved.ok ? this.runtime.resolveWorkerConfig(resolved.target) : sessionConfig
      })()
      : sessionConfig
    const config = {
      ...workerConfig,
      compactAfterTokens: sessionConfig.compactAfterTokens,
      compactAfterTokensMode: sessionConfig.compactAfterTokensMode,
      compactAfterTokensRatio: sessionConfig.compactAfterTokensRatio,
    }

    const tokenMeter = this.ctx.get('tokenMeter') as TokenMeterLike | undefined
    let measuredTokens: number | undefined
    try {
      measuredTokens = tokenMeter?.measure(session).totalTokens
    } catch {
      measuredTokens = undefined
    }
    const entries = await this.runtime.store.load(sessionId)
    return {
      text: buildStatusText(entries, await session.readEvents(), {
        config,
        contextWindow,
        measuredTokens,
        consolidationInFlight: this.runtime.consolidationInFlight.has(sessionId),
        compactionInFlight: this.runtime.compactInFlight.has(sessionId),
        lastObserverError: this.runtime.lastObserverError.get(sessionId),
        lastReflectorError: this.runtime.lastReflectorError.get(sessionId),
        lastDropperError: this.runtime.lastDropperError.get(sessionId),
      }),
    }
  }

  /** `/om:view` content; the ledger alone suffices, attached or not. */
  @remoteForSession('view')
  async view(request: OmViewRequest, signal?: AbortSignal): Promise<OmTextValue> {
    const sessionId = sessionIdOf(request)
    // The store is rooted at the configured storageDir: pick up a live
    // (DSH ≥0.1.7 volatile) profile edit before touching it.
    this.runtime.refreshConfig()
    if (request.mode !== undefined && request.mode !== 'visible' && request.mode !== 'full') {
      throw new RemoteError('gateway/bad-request', `mode must be "visible" or "full"; received ${JSON.stringify(request.mode)}`, {})
    }
    const mode: ViewMode = request.mode ?? 'visible'
    // Detached sessions have no lineage in reach; their own ledger answers.
    const session = this.ctx.sessions.get(sessionId)
    if (session) await this.runtime.ensureInherited(this.ctx, session)
    const entries = await this.runtime.store.load(sessionId)
    return { text: buildViewText(entries, mode) }
  }

  /**
   * The Memory tab's "run now": one forced consolidation pass (observer →
   * reflector → dropper) for an attached session. The manual entry passive
   * mode keeps available: it bypasses the passive switch and the token
   * clocks, but not the per-session in-flight guard.
   */
  @remoteForSession('run')
  async run(request: OmSessionRequest, signal?: AbortSignal): Promise<OmRunValue> {
    const sessionId = sessionIdOf(request)
    const session = attachedSession(this.ctx, sessionId)
    // runConsolidationNow refreshes the live configuration itself at the top.
    return runConsolidationNow(this.ctx, this.runtime, session, signal)
  }

  /**
   * Copy rollback memory through an exact source prefix. DSH ≥0.2.2 persists
   * no ordinary-fork parent, so the client supplies the relationship and the
   * Host proves it against both live event logs before touching the ledger.
   */
  @remoteForFork()
  async inherit(request: OmForkRequest, signal?: AbortSignal): Promise<OmInheritanceValue> {
    const sessionId = sessionIdOf(request)
    const sourceSessionId = sessionIdOf({ sessionId: request.sourceSessionId })
    const atSeq = request.atSeq
    if (sourceSessionId === sessionId || !Number.isSafeInteger(atSeq) || atSeq < 0) {
      throw new RemoteError('gateway/bad-request', 'inherit requires a distinct source and a non-negative safe-integer atSeq', {})
    }
    this.runtime.refreshConfig()
    const session = attachedSession(this.ctx, sessionId)
    const source = attachedSession(this.ctx, sourceSessionId)
    if (session.header.origin === 'subagent' || source.header.origin === 'subagent' || session.header.isSeeded !== true) {
      throw new RemoteError('gateway/bad-request', 'inherit accepts only an ordinary seeded fork', {})
    }
    if (session.inheritedEventCount !== atSeq + 1) {
      throw new RemoteError('gateway/bad-request', 'atSeq does not match the child inherited event count', {})
    }
    const [childEvents, sourceEvents] = await Promise.all([
      session.readEvents(SessionLogOffset(0), SessionLogOffset(atSeq + 1)),
      source.readEvents(SessionLogOffset(0), SessionLogOffset(atSeq + 1)),
    ])
    if (childEvents.length <= atSeq || sourceEvents.length <= atSeq) {
      throw new RemoteError('gateway/bad-request', 'fork prefix is unavailable', {})
    }
    for (let index = 0; index <= atSeq; index++) {
      if (JSON.stringify(childEvents[index]) !== JSON.stringify(sourceEvents[index])) {
        throw new RemoteError('gateway/bad-request', `fork prefix diverges at event ${index}`, {})
      }
    }
    signal?.throwIfAborted()
    return { inherited: await this.runtime.inheritFork(this.ctx, session, sourceSessionId, atSeq) }
  }

  /** Bounded tail of the session's debug NDJSON, when recording is on. */
  @remoteForSession('logs')
  async logs(request: OmLogsRequest, signal?: AbortSignal): Promise<OmLogsValue> {
    const sessionId = sessionIdOf(request)
    this.runtime.refreshConfig()
    const config = this.runtime.config
    if (!config.debugLog) return { enabled: false, text: '' }
    const bound = typeof request.maxLines === 'number' && Number.isInteger(request.maxLines) && request.maxLines > 0
      ? Math.min(request.maxLines, MAX_LOG_LINES)
      : DEFAULT_LOG_LINES
    try {
      return { enabled: true, text: await readLogTail(debugLogPath(storageRoot(config), sessionId), bound) }
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') return { enabled: true, text: '' }
      throw error
    }
  }
}
