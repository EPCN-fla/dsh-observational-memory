import { describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach } from 'vitest'
import {
  resolveCompactAfterTokens,
  resolveConfig,
  resolveObservationsPoolTargetTokens,
  resolveObserverChunkMaxTokens,
  resolveThresholds,
  unwrapVolatileConfig,
  Config,
  PlainConfig,
} from '../src/config.ts'

let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'om-config-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

describe('Config schema', () => {
  it('resolves defaults for an empty composition entry', () => {
    const config = resolveConfig({})
    expect(config.observeAfterTokens).toBe(10_000)
    expect(config.reflectAfterTokens).toBe(20_000)
    expect(config.compactAfterTokens).toBe(0)
    expect(config.compactAfterTokensMode).toBe('calibrated')
    expect(config.compactAfterTokensRatio).toBe(0.68)
    expect(config.observationsPoolMaxTokens).toBe(20_000)
    expect(config.agentMaxTurns).toBe(16)
    expect(config.modelRequestTimeoutSeconds).toBe(30)
    expect(config.modelRequestMaxRetries).toBe(5)
    expect(config.modelRequestRetryBaseDelayMs).toBe(500)
    expect(config.modelRequestRetryMaxDelayMs).toBe(10_000)
    expect(config.modelRequestRetryJitterRatio).toBe(0.1)
    expect(config.passive).toBe(false)
    expect(config.debugLog).toBe(false)
    expect(config.showWorkerNotifications).toBe(true)
  })

  it('keeps user values', () => {
    const config = PlainConfig({ observeAfterTokens: 5000, passive: true, model: { provider: 'p', id: 'm' } })
    expect(config.observeAfterTokens).toBe(5000)
    expect(config.passive).toBe(true)
    expect(config.model).toEqual({ provider: 'p', id: 'm' })
  })

  it('overlays sparse model thresholds and falls back independently to common values', () => {
    const config = resolveConfig({
      observeAfterTokens: 9_000,
      reflectAfterTokens: 12_000,
      observationsPoolTargetTokens: 2_000,
      thresholdOverrides: {
        'openai/openai/gpt-5': { observeAfterTokens: 100, compactAfterTokensRatio: 0.5 },
        'deepseek-official/deepseek-v4-flash': { observerChunkMaxTokens: 512 },
      },
    })
    expect(config.thresholdOverrides).toEqual({
      'openai/openai/gpt-5': { observeAfterTokens: 100, compactAfterTokensRatio: 0.5 },
      'deepseek-official/deepseek-v4-flash': { observerChunkMaxTokens: 512 },
    })
    const selected = resolveThresholds(config, { provider: 'openai', model: 'openai/gpt-5' })
    expect(selected.observeAfterTokens).toBe(100)
    expect(selected.reflectAfterTokens).toBe(12_000)
    expect(selected.observerChunkMaxTokens).toBeUndefined()
    expect(selected.observationsPoolTargetTokens).toBe(2_000)
    expect(selected.compactAfterTokensRatio).toBe(0.5)
    expect(resolveThresholds(config, { provider: 'other', model: 'model' })).toBe(config)
    expect(resolveThresholds(config, undefined)).toBe(config)
  })

  it('validates every threshold override instead of inserting common defaults', () => {
    expect(() => PlainConfig({ thresholdOverrides: { 'p/m': { observeAfterTokens: 0 } } })).toThrow()
    expect(() => PlainConfig({ thresholdOverrides: { 'p/m': { compactAfterTokensMode: 'other' } } } as never)).toThrow()
    expect(resolveConfig({ thresholdOverrides: { 'p/m': {} } }).thresholdOverrides).toEqual({ 'p/m': {} })
    const special = JSON.parse('{"__proto__": {"observeAfterTokens": 200}}')
    const parsed = resolveConfig({ thresholdOverrides: special })
    expect(parsed.thresholdOverrides).toEqual({})
    expect(Object.prototype).not.toHaveProperty('observeAfterTokens')
    const wrapped = resolveConfig({
      thresholdOverrides: { get: () => ({ 'p/m': { observeAfterTokens: 200 } }) },
    } as never)
    expect(wrapped.thresholdOverrides).toEqual({ 'p/m': { observeAfterTokens: 200 } })
  })

  it('accepts custom model-request timing and retry values but rejects invalid ones', () => {
    const config = resolveConfig({ modelRequestTimeoutSeconds: 12.5, modelRequestMaxRetries: 0 })
    expect(config.modelRequestTimeoutSeconds).toBe(12.5)
    expect(config.modelRequestMaxRetries).toBe(0)
    expect(() => PlainConfig({ modelRequestTimeoutSeconds: 0 })).toThrow()
    expect(() => PlainConfig({ modelRequestTimeoutSeconds: 2_147_483.648 })).toThrow()
    expect(() => PlainConfig({ modelRequestMaxRetries: -1 })).toThrow()
    expect(() => PlainConfig({ modelRequestMaxRetries: 1.5 })).toThrow()
    expect(PlainConfig({ modelRequestTimeoutSeconds: 0.001 }).modelRequestTimeoutSeconds).toBe(0.001)
  })

  it('migrates legacy worker timing and lets explicit modern values take precedence', () => {
    const legacy = resolveConfig({
      workerTimeoutMs: 5_000,
      consolidationRetryMaxAttempts: 2,
      consolidationRetryBaseDelayMs: 100,
      consolidationRetryMaxDelayMs: 250,
    })
    expect(legacy.modelRequestTimeoutSeconds).toBe(5)
    expect(legacy.modelRequestMaxRetries).toBe(2)
    expect(legacy.modelRequestRetryBaseDelayMs).toBe(100)
    expect(legacy.modelRequestRetryMaxDelayMs).toBe(250)
    expect(legacy).not.toHaveProperty('workerTimeoutMs')
    expect(legacy).not.toHaveProperty('consolidationRetryMaxAttempts')
    expect(legacy).not.toHaveProperty('consolidationRetryBaseDelayMs')
    expect(legacy).not.toHaveProperty('consolidationRetryMaxDelayMs')

    const modern = resolveConfig({
      workerTimeoutMs: 5_000,
      modelRequestTimeoutSeconds: 1.5,
      consolidationRetryMaxAttempts: 2,
      modelRequestMaxRetries: 0,
    })
    expect(modern.modelRequestTimeoutSeconds).toBe(1.5)
    expect(modern.modelRequestMaxRetries).toBe(0)
    expect(modern.modelRequestRetryBaseDelayMs).toBe(500)
    expect(() => PlainConfig({ workerTimeoutMs: 0 })).toThrow()
    expect(() => PlainConfig({ consolidationRetryMaxAttempts: -1 })).toThrow()
    for (const parse of [Config, PlainConfig]) {
      const migrated = resolveConfig(parse({
        consolidationRetryBaseDelayMs: 100,
        consolidationRetryMaxDelayMs: 250,
      }) as Config)
      expect(migrated.modelRequestRetryBaseDelayMs).toBe(100)
      expect(migrated.modelRequestRetryMaxDelayMs).toBe(250)
    }
    const modernDelays = resolveConfig({
      consolidationRetryBaseDelayMs: 100,
      consolidationRetryMaxDelayMs: 250,
      modelRequestRetryBaseDelayMs: 400,
      modelRequestRetryMaxDelayMs: 800,
    })
    expect(modernDelays.modelRequestRetryBaseDelayMs).toBe(400)
    expect(modernDelays.modelRequestRetryMaxDelayMs).toBe(800)
  })

  it('accepts bounded retry backoff and jitter settings', () => {
    const config = resolveConfig({
      modelRequestRetryBaseDelayMs: 0,
      modelRequestRetryMaxDelayMs: 20_000,
      modelRequestRetryJitterRatio: 0,
    })
    expect(config.modelRequestRetryBaseDelayMs).toBe(0)
    expect(config.modelRequestRetryMaxDelayMs).toBe(20_000)
    expect(config.modelRequestRetryJitterRatio).toBe(0)
    expect(resolveConfig({ modelRequestRetryJitterRatio: 1 }).modelRequestRetryJitterRatio).toBe(1)
    expect(() => PlainConfig({ modelRequestRetryBaseDelayMs: -1 })).toThrow()
    expect(() => PlainConfig({ modelRequestRetryMaxDelayMs: 2_147_483_648 })).toThrow()
    expect(() => PlainConfig({ modelRequestRetryJitterRatio: -0.1 })).toThrow()
    expect(() => PlainConfig({ modelRequestRetryJitterRatio: 1.1 })).toThrow()
    expect(() => resolveConfig({ modelRequestRetryBaseDelayMs: 501, modelRequestRetryMaxDelayMs: 500 })).toThrow('at least')
    expect(resolveConfig({ modelRequestRetryBaseDelayMs: 1_000, consolidationRetryBaseDelayMs: 100 }).modelRequestRetryBaseDelayMs).toBe(1_000)
  })
})

describe('resolveObserverChunkMaxTokens', () => {
  const base = resolveConfig({})

  it('honors an explicit config value (clamped to the minimum)', () => {
    expect(resolveObserverChunkMaxTokens(resolveConfig({ observerChunkMaxTokens: 5000 }), 1_000_000)).toBe(5000)
    expect(resolveObserverChunkMaxTokens(resolveConfig({ observerChunkMaxTokens: 256 }), 1_000_000)).toBe(256)
  })

  it('derives from the model context window and floors at the minimum', () => {
    expect(resolveObserverChunkMaxTokens(base, 1_000_000)).toBe(200_000)
    expect(resolveObserverChunkMaxTokens(base, 1000)).toBe(256)
  })

  it('falls back when the window is unknown or invalid', () => {
    expect(resolveObserverChunkMaxTokens(base, undefined)).toBe(60_000)
    expect(resolveObserverChunkMaxTokens(base, 0)).toBe(60_000)
    expect(resolveObserverChunkMaxTokens(base, -5)).toBe(60_000)
  })
})

describe('resolveCompactAfterTokens', () => {
  it('returns the static threshold in calibrated mode', () => {
    const config = resolveConfig({ compactAfterTokens: 81_000 })
    expect(resolveCompactAfterTokens(config, 1_000_000)).toBe(81_000)
    expect(resolveCompactAfterTokens(config, undefined)).toBe(81_000)
  })

  it('derives from the context window in ratio mode', () => {
    const config = resolveConfig({ compactAfterTokensMode: 'ratio', compactAfterTokensRatio: 0.68 })
    expect(resolveCompactAfterTokens(config, 1_000_000)).toBe(680_000)
    expect(resolveCompactAfterTokens(config, 128_000)).toBe(87_040)
  })

  it('derives a positive threshold even when the static value is 0', () => {
    const config = resolveConfig({ compactAfterTokens: 0, compactAfterTokensMode: 'ratio', compactAfterTokensRatio: 0.5 })
    expect(resolveCompactAfterTokens(config, 100)).toBe(50)
    expect(resolveCompactAfterTokens(config, 1)).toBe(1)
  })

  it('disables the trigger when the window is unknown or invalid in ratio mode', () => {
    // compactAfterTokens is inert in ratio mode: there is no calibrated fallback.
    const config = resolveConfig({ compactAfterTokens: 81_000, compactAfterTokensMode: 'ratio' })
    expect(resolveCompactAfterTokens(config, undefined)).toBe(0)
    expect(resolveCompactAfterTokens(config, 0)).toBe(0)
    expect(resolveCompactAfterTokens(config, -5)).toBe(0)
  })

  it('disables the trigger for endpoint ratios the schema admits', () => {
    const zero = resolveConfig({ compactAfterTokens: 81_000, compactAfterTokensMode: 'ratio', compactAfterTokensRatio: 0 })
    const one = resolveConfig({ compactAfterTokens: 81_000, compactAfterTokensMode: 'ratio', compactAfterTokensRatio: 1 })
    expect(resolveCompactAfterTokens(zero, 1_000_000)).toBe(0)
    expect(resolveCompactAfterTokens(one, 1_000_000)).toBe(0)
  })

  it('ignores the ratio in calibrated mode', () => {
    const config = resolveConfig({ compactAfterTokens: 81_000, compactAfterTokensRatio: 0.5 })
    expect(resolveCompactAfterTokens(config, 1_000_000)).toBe(81_000)
    expect(resolveCompactAfterTokens(config, undefined)).toBe(81_000)
  })

  it('rejects out-of-range ratios at the schema boundary', () => {
    expect(() => PlainConfig({ compactAfterTokensRatio: -0.1 })).toThrow()
    expect(() => PlainConfig({ compactAfterTokensRatio: 1.5 })).toThrow()
  })

  it('rejects an unknown mode at the schema boundary', () => {
    expect(() => PlainConfig({ compactAfterTokensMode: 'windowed' as never })).toThrow()
  })
})

describe('resolveObservationsPoolTargetTokens', () => {
  it('defaults to half of the pool max', () => {
    expect(resolveObservationsPoolTargetTokens(resolveConfig({}))).toBe(10_000)
    expect(resolveObservationsPoolTargetTokens(resolveConfig({ observationsPoolMaxTokens: 3000 }))).toBe(1500)
  })

  it('honors a valid explicit target and rejects invalid ones', () => {
    expect(
      resolveObservationsPoolTargetTokens(resolveConfig({ observationsPoolMaxTokens: 3000, observationsPoolTargetTokens: 1000 })),
    ).toBe(1000)
    expect(
      resolveObservationsPoolTargetTokens(resolveConfig({ observationsPoolMaxTokens: 3000, observationsPoolTargetTokens: 9000 })),
    ).toBe(1500)
  })
})

describe('live (volatile) configuration', () => {
  it('wraps every resolved field in a live reference for the DSH ≥0.1.7 settings transport', () => {
    // Behavioral assertion (no schemastery internals): calling the entry
    // schema yields Volatile refs for the volatile-marked fields, while the
    // plain face yields plain values.
    const wrapped = Config({ observeAfterTokens: 5000, storageDir: '/tmp/om' }) as Record<string, unknown>
    expect(Object.keys(wrapped).length).toBeGreaterThan(0)
    const supportsVolatile = Object.values(wrapped).some(value => typeof (value as { get?: unknown })?.get === 'function')
    if (!supportsVolatile) {
      // DSH 0.1.5 / Schemastery 3.18.2: the legacy settings transport consumes
      // plain values and must not receive a fabricated ref shape.
      expect(wrapped.observeAfterTokens).toBe(5000)
      return
    }
    for (const [key, value] of Object.entries(wrapped)) {
      expect(typeof (value as { get?: unknown })?.get, `field ${key}`).toBe('function')
    }
    expect((wrapped.observeAfterTokens as { get(): number }).get()).toBe(5000)
    const plain = PlainConfig({ observeAfterTokens: 5000, storageDir: '/tmp/om' }) as Record<string, unknown>
    for (const value of Object.values(plain)) {
      expect(typeof (value as { get?: unknown })?.get).not.toBe('function')
    }
  })

  it('parses plain values unchanged (legacy host shape)', () => {
    const config = resolveConfig({ observeAfterTokens: 5000, passive: true })
    expect(config.observeAfterTokens).toBe(5000)
    expect(config.passive).toBe(true)
  })

  it('accepts a frozen live-reference threshold dictionary without mutating its source', () => {
    const frozen = Object.freeze({
      'fake/fake-model': Object.freeze({ observeAfterTokens: 200 }),
      'openai/openai/gpt-5': Object.freeze({ compactAfterTokensRatio: 0.5 }),
    })
    const config = resolveConfig({ thresholdOverrides: { get: () => frozen } } as never)
    expect(config.thresholdOverrides).toEqual(frozen)
    expect(config.thresholdOverrides).not.toBe(frozen)
    expect(Object.isFrozen(frozen)).toBe(true)
  })

  it('unwraps volatile refs before schema parsing (DSH ≥0.1.7 shape)', () => {
    const ref = <T,>(value: T) => ({ get: () => value })
    const config = resolveConfig({
      observeAfterTokens: ref(5000),
      passive: ref(true),
      model: ref({ provider: 'p', id: 'm' }),
    } as never)
    expect(config.observeAfterTokens).toBe(5000)
    expect(config.passive).toBe(true)
    expect(config.model).toEqual({ provider: 'p', id: 'm' })
  })

  it('unwrapVolatileConfig reads the ref live at every call', () => {
    let current = 10_000
    const live = { observeAfterTokens: { get: () => current } } as never
    expect(unwrapVolatileConfig(live).observeAfterTokens).toBe(10_000)
    current = 5000
    expect(unwrapVolatileConfig(live).observeAfterTokens).toBe(5000)
  })
})

describe('OmRuntime config epochs', () => {
  it('setConfig with an unchanged value is a no-op (no epoch reset)', async () => {
    const { OmRuntime } = await import('../src/runtime.ts')
    const runtime = new OmRuntime(resolveConfig({ storageDir: dir }), { onError: () => {} })
    runtime.workerConsecutiveFailures.set('s1', 3)
    runtime.setConfig({ storageDir: dir })
    expect(runtime.workerConsecutiveFailures.get('s1')).toBe(3)
  })

  it('setConfig with a changed value applies it and resets the epoch', async () => {
    const { OmRuntime } = await import('../src/runtime.ts')
    const runtime = new OmRuntime(resolveConfig({ storageDir: dir }), { onError: () => {} })
    runtime.workerConsecutiveFailures.set('s1', 3)
    runtime.setConfig({ storageDir: dir, observeAfterTokens: 5000 })
    expect(runtime.config.observeAfterTokens).toBe(5000)
    expect(runtime.workerConsecutiveFailures.get('s1')).toBeUndefined()
  })

  it('refreshConfig polls the bound live source and applies drift', async () => {
    const { OmRuntime } = await import('../src/runtime.ts')
    let current = 10_000
    const runtime = new OmRuntime(resolveConfig({ storageDir: dir }), { onError: () => {} })
    runtime.bindConfigSource(() => ({ storageDir: dir, observeAfterTokens: current }))
    runtime.refreshConfig()
    expect(runtime.config.observeAfterTokens).toBe(10_000)
    current = 5000
    runtime.refreshConfig()
    expect(runtime.config.observeAfterTokens).toBe(5000)
  })
})

describe('refreshConfig fault tolerance', () => {
  it('rejects an invalid live edit without throwing and keeps the last good epoch', async () => {
    const { OmRuntime } = await import('../src/runtime.ts')
    const errors: string[] = []
    let current: unknown = 10_000
    const runtime = new OmRuntime(resolveConfig({ storageDir: dir }), { onError: (m) => errors.push(m) })
    runtime.bindConfigSource(() => ({ storageDir: dir, observeAfterTokens: current } as never))
    runtime.refreshConfig()
    expect(runtime.config.observeAfterTokens).toBe(10_000)
    // Below the schema minimum: the poll must not throw into the host path.
    current = 0
    expect(() => runtime.refreshConfig()).not.toThrow()
    expect(runtime.config.observeAfterTokens).toBe(10_000)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('rejected an invalid live config edit')
    // A later valid edit applies normally.
    current = 5000
    runtime.refreshConfig()
    expect(runtime.config.observeAfterTokens).toBe(5000)
  })
})
