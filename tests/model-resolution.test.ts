/**
 * Worker model resolution: the override → routed-header → agent-options →
 * default chain, and the suspension counter behind
 * `modelFallbackAfterFailures`.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import { PlainConfig } from '../src/config.ts'
import { OmRuntime } from '../src/runtime.ts'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'om-model-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function fakeCtx(calls: string[]): Context {
  return {
    llm: {
      resolveModelInfo: async (provider: string, model: string) => {
        calls.push(`${provider}/${model}`)
        if (provider === 'bad') throw new Error('no such route')
        return { context: { contextWindow: 200_000 } }
      },
    },
  } as unknown as Context
}

const session = { id: 's1', requestHeader: () => ({ config: { provider: 'good', model: 'live' } }) } as unknown as Session

describe('OmRuntime.resolveModel override suspension', () => {
  it('resolves session thresholds independently of the actual worker route', async () => {
    const runtime = new OmRuntime(PlainConfig({
      storageDir: dir,
      observeAfterTokens: 10_000,
      compactAfterTokens: 30_000,
      thresholdOverrides: {
        'worker/special': { observeAfterTokens: 100, compactAfterTokens: 99_999 },
        'good/live': { compactAfterTokens: 15_000 },
      },
      model: { provider: 'worker', id: 'special' },
    }), { onError: () => {} })
    const calls: string[] = []
    const ctx = fakeCtx(calls)
    const worker = await runtime.resolveModel(ctx, session, undefined)
    expect(worker.ok).toBe(true)
    if (!worker.ok) throw new Error('model should resolve')
    expect(runtime.resolveWorkerConfig(worker.target).observeAfterTokens).toBe(100)
    expect(runtime.resolveWorkerConfig(worker.target).reflectAfterTokens).toBe(20_000)
    expect(runtime.resolveSessionConfig(ctx, session, undefined).compactAfterTokens).toBe(15_000)
    expect(runtime.resolveSessionConfig(ctx, session, undefined).observeAfterTokens).toBe(10_000)
  })

  it('uses the session model for compaction even when the worker has a threshold override', async () => {
    const runtime = new OmRuntime(PlainConfig({
      storageDir: dir,
      compactAfterTokens: 10_000,
      model: { provider: 'worker', id: 'special' },
      thresholdOverrides: {
        'worker/special': { compactAfterTokens: 99_999, observeAfterTokens: 100 },
        'good/live': { compactAfterTokens: 15_000 },
      },
    }), { onError: () => {} })
    const ctx = fakeCtx([])
    await expect(runtime.sessionThresholdContext(ctx, session, undefined)).resolves.toEqual({
      config: expect.objectContaining({ compactAfterTokens: 15_000 }),
    })
  })

  it('counts override resolution failures toward the suspension streak', async () => {
    const warnings: string[] = []
    const runtime = new OmRuntime(
      PlainConfig({ storageDir: dir, model: { provider: 'bad', id: 'dead' }, modelFallbackAfterFailures: 2 }),
      { onError: (message) => warnings.push(message) },
    )
    const calls: string[] = []
    const ctx = fakeCtx(calls)

    // Run 1: override attempted, fails, falls back; streak 1 (< 2).
    const first = await runtime.resolveModel(ctx, session, undefined)
    expect(first.ok && first.viaOverride).toBe(false)

    // Run 2: streak 1 still below the threshold; one more failed attempt.
    await runtime.resolveModel(ctx, session, undefined)

    // Run 3: streak reached the threshold — the override is suspended, no
    // further attempt, one suspension notice instead of per-run warnings.
    const third = await runtime.resolveModel(ctx, session, undefined)
    expect(third.ok && third.viaOverride).toBe(false)

    expect(calls.filter((route) => route === 'bad/dead')).toHaveLength(2)
    expect(calls.filter((route) => route === 'good/live')).toHaveLength(3)
    expect(warnings.filter((message) => message.includes('is unavailable'))).toHaveLength(2)
    expect(warnings.filter((message) => message.includes('suspended'))).toHaveLength(1)
  })

  it('retries transient context-window failures instead of caching them forever', async () => {
    const runtime = new OmRuntime(PlainConfig({ storageDir: dir }), { onError: () => {} })
    let calls = 0
    const ctx = {
      llm: {
        resolveModelInfo: async () => {
          calls++
          if (calls === 1) throw new Error('adapter is still starting')
          return { context: { contextWindow: 128_000 } }
        },
      },
    } as unknown as Context

    expect(await runtime.sessionContextWindow(ctx, session, undefined)).toBeUndefined()
    expect(await runtime.sessionContextWindow(ctx, session, undefined)).toBe(128_000)
    expect(await runtime.sessionContextWindow(ctx, session, undefined)).toBe(128_000)
    expect(calls).toBe(2)
  })

  it('prefers a pending Agent model selection over the previous request header', async () => {
    const runtime = new OmRuntime(PlainConfig({ storageDir: dir }), { onError: () => {} })
    const calls: string[] = []
    const ctx = fakeCtx(calls)
    const agent = {
      model: { current: () => ({ provider: 'next', model: 'pending', reasoningEffort: 'high' }) },
      options: { provider: 'option', model: 'fallback' },
    } as never

    const resolved = await runtime.resolveModel(ctx, session, agent)
    expect(resolved).toMatchObject({
      ok: true,
      target: { provider: 'next', model: 'pending', reasoningEffort: 'high' },
      contextWindow: 200_000,
      viaOverride: false,
    })
    expect(await runtime.sessionContextWindow(ctx, session, agent)).toBe(200_000)
    expect(calls).toEqual(['next/pending', 'next/pending'])
  })

  it('memoizes session context windows per route', async () => {
    const runtime = new OmRuntime(PlainConfig({ storageDir: dir }), { onError: () => {} })
    const calls: string[] = []
    const ctx = fakeCtx(calls)
    const first = await runtime.sessionContextWindow(ctx, session, undefined)
    const second = await runtime.sessionContextWindow(ctx, session, undefined)
    expect(first).toBe(200_000)
    expect(second).toBe(200_000)
    expect(calls).toHaveLength(1)
  })
})
