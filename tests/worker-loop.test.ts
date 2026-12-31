import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  MODEL_REQUEST_TIMEOUT_MS,
  ModelRequestTimeoutError,
  modelRequestRetryDelayMs,
  runWorkerLoop,
  WorkerStreamError,
  WorkerTurnLimitError,
} from '../src/workers/loop.ts'
import { fakeLlmCtx, turnChunks } from './fake-llm.ts'

const echoTool = {
  schema: {
    name: 'echo',
    description: 'echo back',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
  },
  execute(args: unknown): string {
    return `echo: ${(args as { text: string }).text}`
  },
}

function options(overrides: Partial<Parameters<typeof runWorkerLoop>[1]> = {}): Parameters<typeof runWorkerLoop>[1] {
  return {
    provider: 'p', model: 'm', system: 's', userText: 'u', tools: [echoTool], maxTurns: 2,
    ...overrides,
  }
}

describe('runWorkerLoop', () => {
  it('executes tool calls and feeds results back until the model stops', async () => {
    const { ctx, requests } = fakeLlmCtx([
      { toolCalls: [{ id: 'c1', name: 'echo', arguments: '{"text":"hi"}' }] },
      { text: 'done' },
    ])
    const result = await runWorkerLoop(ctx, options({ maxTurns: 4 }))
    expect(result.turns).toBe(2)
    expect(result.finish.kind).toBe('stop')
    // Second request carries the assistant tool call and the tool result.
    const second = requests[1].messages as { role: string; content: { type: string; text?: string }[] }[]
    expect(second.at(-2)?.role).toBe('assistant')
    const toolResult = second.at(-1)
    expect(['user', 'tool']).toContain(toolResult?.role)
    expect(JSON.stringify(toolResult?.content)).toContain('echo: hi')
  })

  it('rejects an unfinished tool-call chain at the turn cap', async () => {
    const { ctx, callCount } = fakeLlmCtx([
      { toolCalls: [{ id: 'c1', name: 'echo', arguments: '{"text":"a"}' }] },
    ])
    await expect(runWorkerLoop(ctx, options({ maxTurns: 3 }))).rejects.toBeInstanceOf(WorkerTurnLimitError)
    expect(callCount()).toBe(3)
  })

  it('aborts an unresponsive stream without retrying external cancellation', async () => {
    const controller = new AbortController()
    let calls = 0
    const ctx = {
      llm: {
        async *stream() {
          calls += 1
          await new Promise(() => {})
        },
      },
    } as never
    const pending = runWorkerLoop(ctx, options({ requestMaxRetries: 5, signal: controller.signal }))
    controller.abort(new Error('client disconnected'))
    await expect(pending).rejects.toThrow('client disconnected')
    expect(calls).toBe(1)
  })

  it('enforces the default per-request deadline', async () => {
    vi.useFakeTimers()
    try {
      const ctx = {
        llm: {
          async *stream() {
            await new Promise(() => {})
          },
        },
      } as never
      const pending = runWorkerLoop(ctx, options({ requestMaxRetries: 0 }))
      const assertion = expect(pending).rejects.toBeInstanceOf(ModelRequestTimeoutError)
      await vi.advanceTimersByTimeAsync(MODEL_REQUEST_TIMEOUT_MS)
      await assertion
    } finally {
      vi.useRealTimers()
    }
  })

  it('passes the timeout abort to the adapter and retries with a fresh signal after jittered backoff', async () => {
    vi.useFakeTimers()
    try {
      const signals: AbortSignal[] = []
      let calls = 0
      const ctx = {
        llm: {
          async *stream(request: GenerateOptions) {
            calls += 1
            signals.push(request.signal!)
            if (calls === 1) await new Promise(() => {})
            else yield* turnChunks({ text: 'recovered' })
          },
        },
      } as unknown as Context
      const pending = runWorkerLoop(ctx, options({ requestTimeoutMs: 25, requestMaxRetries: 1, requestRetryJitterRatio: 0.2, retryRandom: () => 0.5 }))
      const assertion = expect(pending).resolves.toMatchObject({ turns: 1, finish: { kind: 'stop' } })
      await vi.advanceTimersByTimeAsync(25)
      expect(calls).toBe(1)
      await vi.advanceTimersByTimeAsync(499)
      expect(calls).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      await assertion
      expect(calls).toBe(2)
      expect(signals).toHaveLength(2)
      expect(signals[0].aborted).toBe(true)
      expect(signals[0].reason).toBeInstanceOf(ModelRequestTimeoutError)
      expect(signals[1]).not.toBe(signals[0])
      expect(signals[1].aborted).toBe(true) // settled-attempt cleanup
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops after the configured number of request retries and jittered waits', async () => {
    vi.useFakeTimers()
    try {
      let calls = 0
      const ctx = {
        llm: {
          async *stream() {
            calls += 1
            await new Promise(() => {})
          },
        },
      } as never
      const pending = runWorkerLoop(ctx, options({ requestTimeoutMs: 25, requestMaxRetries: 1, requestRetryJitterRatio: 0 }))
      const assertion = expect(pending).rejects.toBeInstanceOf(ModelRequestTimeoutError)
      await vi.advanceTimersByTimeAsync(25)
      expect(calls).toBe(1)
      await vi.advanceTimersByTimeAsync(500)
      expect(calls).toBe(2)
      await vi.advanceTimersByTimeAsync(25)
      await assertion
      expect(calls).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries transport failures after jittered backoff without consuming a tool turn', async () => {
    const { ctx, callCount, requests } = fakeLlmCtx([
      { finish: 'error', failure: { code: 'TRANSPORT', message: 'connection lost' } },
      { toolCalls: [{ id: 'c1', name: 'echo', arguments: '{"text":"hi"}' }] },
      { text: 'done' },
    ])
    vi.useFakeTimers()
    try {
      const pending = runWorkerLoop(ctx, options({ requestMaxRetries: 1, requestRetryJitterRatio: 0 }))
      await vi.advanceTimersByTimeAsync(500)
      const result = await pending
      expect(result.turns).toBe(2)
      expect(callCount()).toBe(3)
      expect(requests[1].messages).toHaveLength(1) // no failed-attempt assistant message
      expect(JSON.stringify(requests[2].messages)).toContain('echo: hi')
    } finally {
      vi.useRealTimers()
    }
  })

  it('discards a timed-out partial response without executing its tool fragments', async () => {
    {
      let calls = 0
      let executions = 0
      const requests: GenerateOptions[] = []
      const ctx = {
        llm: {
          async *stream(request: GenerateOptions): AsyncGenerator<StreamChunk> {
            calls += 1
            requests.push({ ...request, messages: [...request.messages] })
            if (calls === 1) {
              yield { type: 'block-start', index: 0, blockType: 'tool-call' }
              yield { type: 'tool-call-delta', index: 0, id: 'partial' as never, name: 'echo', argumentsDelta: '{"text":"bad"}' }
              await new Promise(() => {})
            } else if (calls === 2) {
              yield* turnChunks({ toolCalls: [{ id: 'good', name: 'echo', arguments: '{"text":"good"}' }] })
            } else {
              yield* turnChunks({ text: 'done' })
            }
          },
        },
      } as unknown as Context
      const tool = {
        ...echoTool,
        execute(args: unknown): string {
          executions += 1
          return echoTool.execute(args)
        },
      }
      let retried!: () => void
      const retryStarted = new Promise<void>(resolve => { retried = resolve })
      const pending = runWorkerLoop(ctx, options({
        tools: [tool], requestTimeoutMs: 25, requestMaxRetries: 1,
        requestRetryBaseDelayMs: 1, requestRetryJitterRatio: 0, onRetryWait: () => retried(),
      }))
      const assertion = expect(pending).resolves.toMatchObject({ turns: 2 })
      await retryStarted
      await assertion
      expect(executions).toBe(1)
      expect(requests[1].messages).toHaveLength(1)
      expect(JSON.stringify(requests[2].messages)).toContain('echo: good')
      expect(JSON.stringify(requests[2].messages)).not.toContain('echo: bad')
    }
  })

  it('uses the default five retries before failing the request', async () => {
    {
      let calls = 0
      const ctx = {
        llm: {
          async *stream() {
            calls += 1
            await new Promise(() => {})
          },
        },
      } as never
      const pending = runWorkerLoop(ctx, options({
        requestTimeoutMs: 5, requestRetryBaseDelayMs: 1, requestRetryMaxDelayMs: 2, requestRetryJitterRatio: 0,
      }))
      const assertion = expect(pending).rejects.toBeInstanceOf(ModelRequestTimeoutError)
      expect(calls).toBe(1)
      await assertion
      expect(calls).toBe(6)
    }
  })

  it.each(['TIMEOUT', 'STREAM_CLOSED'])('retries a terminal %s failure code with jitter', async (code) => {
    const { ctx, callCount } = fakeLlmCtx([
      { finish: 'error', failure: { code, message: 'retry me' } },
      { text: 'recovered' },
    ])
    vi.useFakeTimers()
    try {
      const pending = runWorkerLoop(ctx, options({ requestMaxRetries: 1, requestRetryJitterRatio: 0 }))
      await vi.advanceTimersByTimeAsync(500)
      await expect(pending).resolves.toMatchObject({ turns: 1 })
    } finally {
      vi.useRealTimers()
    }
    expect(callCount()).toBe(2)
  })

  it('stops retrying a terminal retryable failure code at its limit', async () => {
    const { ctx, callCount } = fakeLlmCtx([
      { finish: 'error', failure: { code: 'STREAM_CLOSED', message: 'closed' } },
    ])
    vi.useFakeTimers()
    try {
      const pending = runWorkerLoop(ctx, options({ requestMaxRetries: 1, requestRetryJitterRatio: 0 }))
      const assertion = expect(pending).rejects.toMatchObject({
        name: 'WorkerStreamError',
        failureCode: 'STREAM_CLOSED',
      })
      await vi.advanceTimersByTimeAsync(500)
      await assertion
      expect(callCount()).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('applies bounded symmetric jitter and grows the base delay exponentially', () => {
    expect(modelRequestRetryDelayMs(1, 500, 10_000, 0.2, () => 0)).toBe(400)
    expect(modelRequestRetryDelayMs(1, 500, 10_000, 0.2, () => 1)).toBe(600)
    expect(modelRequestRetryDelayMs(2, 500, 10_000, 0, () => 0.3)).toBe(1000)
    expect(modelRequestRetryDelayMs(8, 500, 10_000, 0, () => 0.3)).toBe(10_000)
    expect(modelRequestRetryDelayMs(1, 0, 10_000, 1, () => 1)).toBe(0)
    expect(modelRequestRetryDelayMs(1, 500, 10_000, 1, () => 0)).toBe(0)
  })

  it('aborts a pending retry wait without issuing another request', async () => {
    vi.useFakeTimers()
    try {
      let calls = 0
      const controller = new AbortController()
      const { ctx } = fakeLlmCtx([{ finish: 'error', failure: { code: 'TRANSPORT', message: 'offline' } }, { text: 'unused' }])
      ctx.llm.stream = (request: GenerateOptions) => {
        calls++
        return (async function* () { yield* turnChunks({ finish: 'error', failure: { code: 'TRANSPORT', message: 'offline' } }) })()
      }
      let waiting!: () => void
      const backoff = new Promise<void>(resolve => { waiting = resolve })
      const pending = runWorkerLoop(ctx, options({ signal: controller.signal, requestRetryJitterRatio: 0, onRetryWait: () => waiting() }))
      const assertion = expect(pending).rejects.toThrow('cancel retry')
      await backoff
      await vi.advanceTimersByTimeAsync(499)
      expect(calls).toBe(1)
      controller.abort(new Error('cancel retry'))
      await assertion
      await vi.advanceTimersByTimeAsync(1)
      expect(calls).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not count local tool execution time toward a model-request deadline', async () => {
    vi.useFakeTimers()
    try {
      const { ctx, callCount } = fakeLlmCtx([
        { toolCalls: [{ id: 'c1', name: 'echo', arguments: '{"text":"slow tool"}' }] },
        { text: 'done' },
      ])
      const tool = {
        ...echoTool,
        async execute(args: unknown): Promise<string> {
          await new Promise(resolve => setTimeout(resolve, 50))
          return echoTool.execute(args)
        },
      }
      const pending = runWorkerLoop(ctx, options({ tools: [tool], requestTimeoutMs: 25, requestMaxRetries: 0 }))
      const assertion = expect(pending).resolves.toMatchObject({ turns: 2 })
      await vi.advanceTimersByTimeAsync(25)
      expect(callCount()).toBe(1)
      await vi.advanceTimersByTimeAsync(25)
      await assertion
      expect(callCount()).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not retry a non-retryable terminal stream error', async () => {
    const { ctx, callCount } = fakeLlmCtx([{ finish: 'error', failure: { code: 'AUTH', message: 'bad key' } }])
    await expect(runWorkerLoop(ctx, options({ requestMaxRetries: 5 }))).rejects.toMatchObject({
      name: 'WorkerStreamError',
      failureCode: 'AUTH',
    })
    expect(callCount()).toBe(1)
  })

  it('throws WorkerStreamError on an unclassified terminal error finish', async () => {
    const { ctx } = fakeLlmCtx([{ finish: 'error' }])
    await expect(runWorkerLoop(ctx, options())).rejects.toBeInstanceOf(WorkerStreamError)
  })

  it('returns tool errors to the model instead of throwing or retrying the request', async () => {
    const unknownCall = { id: 'c9', name: 'nope', arguments: '{}' }
    const { ctx, requests, callCount } = fakeLlmCtx([{ toolCalls: [unknownCall] }, { text: 'ok' }])
    const result = await runWorkerLoop(ctx, options({ maxTurns: 4, requestMaxRetries: 5 }))
    expect(result.turns).toBe(2)
    expect(callCount()).toBe(2)
    expect(JSON.stringify(requests[1].messages)).toContain('Unknown tool')
  })
})
