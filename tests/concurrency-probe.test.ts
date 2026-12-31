import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { PlainConfig } from '../src/config.ts'
import { maybeLaunchConsolidation } from '../src/hooks/consolidation.ts'
import { runWorkerLoop } from '../src/workers/loop.ts'
import { OmRuntime } from '../src/runtime.ts'
import { turnChunks } from './fake-llm.ts'
import { resetSeqs, userEvent } from './fixtures.ts'

let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'om-concurrency-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void
  return { promise: new Promise(resolve => { release = resolve }), release }
}

describe('worker request scheduling and rate-limit boundaries', () => {
  it('allows two sessions to run concurrently while a same-session trigger is coalesced', async () => {
    const gate = deferred()
    const entered = deferred()
    let active = 0
    let maximum = 0
    let calls = 0
    const ctx = {
      llm: {
        async *stream(): AsyncGenerator<StreamChunk> {
          calls++
          active++
          maximum = Math.max(maximum, active)
          if (calls === 2) entered.release()
          try {
            await gate.promise
            yield* turnChunks({ text: 'done' })
          } finally {
            active--
          }
        },
        resolveModelInfo: async () => ({ context: { contextWindow: 200_000 } }),
      },
      agents: { get: () => undefined },
      get: () => undefined,
      logger: { info: () => {}, warn: () => {} },
    } as unknown as Context
    const runtime = new OmRuntime(PlainConfig({ observeAfterTokens: 10, storageDir: dir }), { onError: () => {} })
    resetSeqs()
    const events = [userEvent('enough source text for the observer '.repeat(3))]
    const session = (id: string): Session => ({
      id,
      header: {},
      seq: events.length,
      readEvents: async () => events,
      requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
    } as unknown as Session)

    const first = maybeLaunchConsolidation(ctx, runtime, session('s1'))
    const second = maybeLaunchConsolidation(ctx, runtime, session('s2'))
    await entered.promise
    expect(maximum).toBe(2)
    await maybeLaunchConsolidation(ctx, runtime, session('s1'))
    expect(calls).toBe(2)
    gate.release()
    await Promise.all([first, second])
    await viWaitForTrailing(runtime)
    expect(runtime.consolidationPending.size).toBe(0)
    expect(runtime.consolidationInFlight.size).toBe(0)
    // The trailing pass finds the backlog already covered, so it settles
    // without another model stream instead of manufacturing a third call.
    expect(calls).toBe(2)
  })

  it('treats a RATE_LIMIT (429) terminal error as one request attempt, not an immediate retry loop', async () => {
    let calls = 0
    const ctx = {
      llm: {
        async *stream() {
          calls++
          yield* turnChunks({
            finish: 'error',
            failure: { code: 'RATE_LIMIT', message: 'provider API error (429): Too many requests.' },
          })
        },
      },
    } as unknown as Context
    await expect(runWorkerLoop(ctx, {
      provider: 'p', model: 'm', system: 's', userText: 'u', tools: [], maxTurns: 1, requestMaxRetries: 5,
    })).rejects.toMatchObject({ failureCode: 'RATE_LIMIT' })
    expect(calls).toBe(1)
  })
})

async function viWaitForTrailing(runtime: OmRuntime): Promise<void> {
  for (let attempt = 0; attempt < 20 && runtime.consolidationInFlight.size > 0; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 0))
  }
}
