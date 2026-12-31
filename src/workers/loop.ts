/**
 * Minimal tool-calling worker loop over `ctx.llm.stream()`.
 *
 * DSH has no plugin-facing bare agent loop, and the memory workers each need
 * exactly one recording tool with a turn cap, so this loop stays deliberately
 * small: stream a call, execute requested tool calls sequentially, feed
 * results back, repeat. Every model-request attempt has its own deadline and
 * abort controller; retryable request failures use bounded exponential
 * backoff with configurable jitter, without consuming a tool turn or exposing
 * a partial response to the tool loop.
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  BlockAssembler,
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  type FinishReason,
  type Message,
  type ToolCallBlock,
  type ToolSchema,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'

// DSH 0.1.7 removed the shared `plugin` message-source kind: every producer
// now declares its own kind through module augmentation ("user messages
// carry any producer's kind"). DSH 0.4.0 declares map entries on the cordis-free
// `/types` entry so browser compilations do not load Host Context merges.
import type {} from '@deepseek-ai/dsh-llm/types'
declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'observational-memory': { kind: 'observational-memory' }
  }
}

/** Default deadline for one model-request attempt, including stream iteration. */
export const MODEL_REQUEST_TIMEOUT_MS = 30_000
export const MODEL_REQUEST_MAX_RETRIES = 5
export const MODEL_REQUEST_RETRY_BASE_DELAY_MS = 500
export const MODEL_REQUEST_RETRY_MAX_DELAY_MS = 10_000
export const MODEL_REQUEST_RETRY_JITTER_RATIO = 0.1

export class ModelRequestTimeoutError extends Error {
  constructor(readonly timeoutMs: number = MODEL_REQUEST_TIMEOUT_MS) {
    super(`model request exceeded its ${timeoutMs / 1000}s deadline`)
    this.name = 'ModelRequestTimeoutError'
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('worker aborted; current worker input was not committed')
}

/** Await an operation even when its producer ignores the abort signal. */
async function withWorkerAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw abortReason(signal)
  let listener!: () => void
  const aborted = new Promise<never>((_resolve, reject) => {
    listener = () => reject(abortReason(signal))
    signal.addEventListener('abort', listener, { once: true })
  })
  try {
    return await Promise.race([operation, aborted])
  } finally {
    signal.removeEventListener('abort', listener)
  }
}

/** Thrown when the model still requests tools after the configured turn cap. */
export class WorkerTurnLimitError extends Error {
  constructor(readonly maxTurns: number) {
    super(`worker still requested tool calls after ${maxTurns} turn${maxTurns === 1 ? '' : 's'}; current worker input was not committed`)
    this.name = 'WorkerTurnLimitError'
  }
}

/** Thrown when a worker's model stream ends in error/aborted/max-tokens. */
export class WorkerStreamError extends Error {
  constructor(
    readonly finishKind: FinishReason['kind'],
    detail?: string,
    readonly failureCode?: string,
  ) {
    super(`worker stream ended with finish kind "${finishKind}"${failureCode ? ` [${failureCode}]` : ''}${detail ? `: ${detail}` : ''}`)
    this.name = 'WorkerStreamError'
  }
}

export interface WorkerTool {
  schema: ToolSchema
  /** Execute one parsed tool call; the returned text goes back to the model. */
  execute(args: unknown): Promise<string> | string
}

export interface WorkerLoopOptions {
  provider: string
  model: string
  system: string
  userText: string
  tools: WorkerTool[]
  maxTurns: number
  requestTimeoutMs?: number
  requestMaxRetries?: number
  requestRetryBaseDelayMs?: number
  requestRetryMaxDelayMs?: number
  /** Symmetric jitter around the exponential delay; 0 means fixed-time delays. */
  requestRetryJitterRatio?: number
  /** Test-only deterministic random source; production uses Math.random. */
  retryRandom?: () => number
  /** Observability/test hook for the exact cancellable backoff boundary. */
  onRetryWait?: (delayMs: number) => void
  maxTokens?: number
  reasoningEffort?: string
  signal?: AbortSignal
}

export interface WorkerLoopResult {
  turns: number
  finish: FinishReason
}

function fail(finish: FinishReason): never {
  switch (finish.kind) {
    case 'error':
    case 'aborted':
      throw new WorkerStreamError(finish.kind, finish.failure.message, finish.failure.code)
    case 'max-tokens':
      throw new WorkerStreamError('max-tokens', 'worker response truncated at the token cap')
    default:
      throw new WorkerStreamError(finish.kind)
  }
}

const IMMEDIATE_RETRY_FAILURE_CODES = new Set(['TIMEOUT', 'TRANSPORT', 'STREAM_CLOSED'])

function retryableRequestError(error: unknown): boolean {
  return error instanceof ModelRequestTimeoutError
    || (error instanceof WorkerStreamError && error.failureCode !== undefined && IMMEDIATE_RETRY_FAILURE_CODES.has(error.failureCode))
}

/** Symmetric jitter bounded by both the exponential cap and configured max delay. */
export function modelRequestRetryDelayMs(
  retry: number,
  baseDelayMs: number = MODEL_REQUEST_RETRY_BASE_DELAY_MS,
  maxDelayMs: number = MODEL_REQUEST_RETRY_MAX_DELAY_MS,
  jitterRatio: number = MODEL_REQUEST_RETRY_JITTER_RATIO,
  random: () => number = Math.random,
): number {
  const exponential = Math.min(baseDelayMs * 2 ** Math.min(Math.max(0, retry - 1), 1024), maxDelayMs)
  const ratio = Math.max(0, Math.min(1, jitterRatio))
  const sample = Math.max(0, Math.min(1, random()))
  return Math.round(Math.min(maxDelayMs, exponential * (1 - ratio + 2 * ratio * sample)))
}

/** Cancellable wait: external cancellation must never schedule another request. */
async function waitForRetry(delayMs: number, signal: AbortSignal | undefined): Promise<void> {
  if (delayMs <= 0) return
  await withWorkerAbort(new Promise<void>(resolve => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, delayMs)
    function abort(): void {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      resolve()
    }
    signal?.addEventListener('abort', abort, { once: true })
  }), signal ?? new AbortController().signal)
}

interface ModelRequestResult {
  assembler: BlockAssembler
  finish: FinishReason
}

/**
 * Run one logical model request. A failed attempt's assembler and partial
 * chunks stay local to that attempt; no assistant message or tool side effect
 * escapes until a complete response has arrived.
 */
async function runModelRequestWithRetry(
  ctx: Context,
  options: WorkerLoopOptions,
  messages: Message[],
  tools: ToolSchema[],
): Promise<ModelRequestResult> {
  const timeoutMs = options.requestTimeoutMs ?? MODEL_REQUEST_TIMEOUT_MS
  const maxRetries = Math.max(0, Math.floor(options.requestMaxRetries ?? MODEL_REQUEST_MAX_RETRIES))
  let retries = 0

  while (true) {
    // Cancellation can win while a retry wait or the previous attempt is
    // settling. Never open a fresh provider stream after that point.
    if (options.signal?.aborted) throw abortReason(options.signal)
    const controller = new AbortController()
    const forwardAbort = (): void => { controller.abort(options.signal?.reason) }
    if (options.signal?.aborted) forwardAbort()
    else options.signal?.addEventListener('abort', forwardAbort, { once: true })
    const deadline = setTimeout(() => controller.abort(new ModelRequestTimeoutError(timeoutMs)), timeoutMs)
    deadline.unref?.()
    const assembler = new BlockAssembler()
    let iterator: AsyncIterator<StreamChunk> | undefined

    try {
      const stream = ctx.llm.stream({
        provider: options.provider,
        model: options.model,
        messages,
        system: options.system,
        tools,
        ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
        ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort as never } : {}),
        signal: controller.signal,
      })
      iterator = stream[Symbol.asyncIterator]()
      while (true) {
        const step = await withWorkerAbort(iterator.next(), controller.signal)
        if (step.done) break
        assembler.push(step.value)
      }
      controller.signal.throwIfAborted()
      const finish = assembler.finish
      if (finish.kind === 'error' || finish.kind === 'aborted' || finish.kind === 'max-tokens') fail(finish)
      return { assembler, finish }
    } catch (error) {
      if (iterator !== undefined) {
        try {
          const closing = iterator.return?.()
          void closing?.catch(() => {})
        } catch {
          // Best-effort generator cleanup; the original failure is authoritative.
        }
      }
      // External cancellation is never a retryable model-request failure.
      if (options.signal?.aborted) throw abortReason(options.signal)
      if (!retryableRequestError(error) || retries >= maxRetries) throw error
      retries += 1
      const delayMs = modelRequestRetryDelayMs(
        retries,
        options.requestRetryBaseDelayMs,
        options.requestRetryMaxDelayMs,
        options.requestRetryJitterRatio,
        options.retryRandom,
      )
      options.onRetryWait?.(delayMs)
      await waitForRetry(delayMs, options.signal)
    } finally {
      clearTimeout(deadline)
      options.signal?.removeEventListener('abort', forwardAbort)
      controller.abort()
    }
  }
}

/** Run the loop; resolves when the model stops without further tool calls. */
export async function runWorkerLoop(ctx: Context, options: WorkerLoopOptions): Promise<WorkerLoopResult> {
  const messages: Message[] = [
    createUserMessage({
      content: [{ type: 'text', text: options.userText }],
      source: { kind: 'observational-memory' },
    }),
  ]
  const tools: ToolSchema[] = options.tools.map((tool) => tool.schema)
  const maxTurns = Math.max(1, options.maxTurns)

  let turns = 0
  let finish: FinishReason = { kind: 'stop' }
  while (turns < maxTurns) {
    // Request retries do not consume a tool turn. Only a complete response does.
    const request = await runModelRequestWithRetry(ctx, options, messages, tools)
    turns += 1
    finish = request.finish
    const blocks = request.assembler.blocks()
    messages.push(
      createAssistantMessage({
        content: blocks,
        source: { provider: options.provider, model: options.model },
      }),
    )

    const calls = blocks.filter((block): block is ToolCallBlock => block.type === 'tool-call')
    // Execute any tool calls regardless of the finish label: some adapters
    // report 'stop' with calls pending. A call-free response ends the loop.
    if (calls.length === 0) break
    // A tool call on the last permitted turn means the model never finished
    // reviewing the chunk. Returning accumulated records here would let the
    // caller advance coverage past source the model explicitly had not done
    // with. Fail the run instead so the backlog remains eligible for retry.
    if (turns >= maxTurns) throw new WorkerTurnLimitError(maxTurns)

    for (const call of calls) {
      const tool = options.tools.find((candidate) => candidate.schema.name === call.name)
      let text: string
      let isError = false
      if (!tool) {
        text = `Unknown tool "${call.name}".`
        isError = true
      } else {
        try {
          const execution = Promise.resolve().then(() => tool.execute(JSON.parse(call.arguments)))
          text = options.signal ? await withWorkerAbort(execution, options.signal) : await execution
        } catch (error) {
          if (options.signal?.aborted) throw error
          text = `Tool error: ${error instanceof Error ? error.message : String(error)}`
          isError = true
        }
      }
      messages.push(
        createToolResultMessage({
          callId: call.id,
          content: [{ type: 'text', text }],
          isError,
        }),
      )
    }
  }

  return { turns, finish }
}
