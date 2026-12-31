import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '@deepseek-ai/dsh-session'
import { PlainConfig } from '../src/config.ts'
import { maybeLaunchConsolidation, registerConsolidationTrigger, runConsolidationNow } from '../src/hooks/consolidation.ts'
import { buildObservationsRecorded, buildReflectionsRecorded } from '../src/ledger/index.ts'
import type { EventView } from '../src/serialize.ts'
import { hashId } from '../src/ids.ts'
import { OmRuntime } from '../src/runtime.ts'
import { fakeLlmCtx } from './fake-llm.ts'
import { resetSeqs, userEvent } from './fixtures.ts'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'om-pipeline-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function fakeSession(events: EventView[]): Session {
  return {
    id: 's1',
    header: { origin: undefined },
    seq: events.length,
    readEvents: async () => events,
    requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
  } as unknown as Session
}

function fakeCtx(turns: Parameters<typeof fakeLlmCtx>[0]) {
  const { ctx, requests, callCount } = fakeLlmCtx(turns)
  ctx.agents = { get: () => undefined }
  ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 200_000 } })
  ctx.get = () => undefined
  const warnings: string[] = []
  const infos: string[] = []
  ctx.logger = {
    info: (m: string) => void infos.push(m),
    warn: (m: string) => void warnings.push(m),
  }
  return { ctx, requests, callCount, warnings, infos }
}

function longConversation(length: number): EventView[] {
  resetSeqs()
  return Array.from({ length }, (_, i) => userEvent(`message ${i} ${'content '.repeat(length)}`))
}

describe('consolidation pipeline', () => {
  it('uses the resolved model lower observation threshold before the common gate', async () => {
    const events = longConversation(2)
    const { ctx, callCount } = fakeCtx([{ text: 'done' }])
    const runtime = new OmRuntime(PlainConfig({
      observeAfterTokens: 1_000_000,
      reflectAfterTokens: 1_000_000,
      thresholdOverrides: { 'p/m': { observeAfterTokens: 10 } },
      storageDir: dir,
    }), { onError: () => {} })
    await maybeLaunchConsolidation(ctx, runtime, fakeSession(events))
    expect(callCount()).toBe(1)
    expect(runtime.store.entries('s1')[0]).toMatchObject({ kind: 'observations-recorded', observations: [] })
  })

  it('records automatic model-resolution failures from the per-model threshold precheck', async () => {
    const events = longConversation(2)
    const { ctx, callCount } = fakeCtx([])
    ctx.llm.resolveModelInfo = async () => { throw new Error('no route available') }
    const runtime = new OmRuntime(PlainConfig({ observeAfterTokens: 10, storageDir: dir }), { onError: () => {} })
    await expect(maybeLaunchConsolidation(ctx, runtime, fakeSession(events))).resolves.toBeUndefined()
    expect(callCount()).toBe(0)
    expect(runtime.lastObserverError.get('s1')).toContain('no route available')
    expect(runtime.workerConsecutiveFailures.get('s1')).toBe(1)
    expect(runtime.consolidationInFlight.size).toBe(0)
  })

  it('does not resolve a model when no automatic memory threshold is due', async () => {
    const { ctx, callCount } = fakeCtx([{ text: 'unused' }])
    let resolutions = 0
    ctx.llm.resolveModelInfo = async () => { resolutions++; return {} }
    const runtime = new OmRuntime(PlainConfig({ storageDir: dir }), { onError: () => {} })
    await maybeLaunchConsolidation(ctx, runtime, fakeSession([]))
    expect(callCount()).toBe(0)
    expect(resolutions).toBe(0)
  })

  it('records observations when the observer clock is due', async () => {
    const events = longConversation(20)
    const { ctx } = fakeCtx([
      {
        toolCalls: [
          {
            id: 'c1',
            name: 'record_observations',
            arguments: JSON.stringify({
              observations: [
                {
                  timestamp: '2026-01-15 14:30',
                  content: 'User kicked off a long task.',
                  relevance: 'medium',
                  sourceEventSeqs: [0],
                },
              ],
            }),
          },
        ],
      },
      { text: 'done' },
    ])
    const runtime = new OmRuntime(PlainConfig({ observeAfterTokens: 10, reflectAfterTokens: 100_000, storageDir: dir }), {
      onError: () => {},
    })

    await maybeLaunchConsolidation(ctx, runtime, fakeSession(events))

    const entries = runtime.store.entries('s1')
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ kind: 'observations-recorded', coversUpToSeq: events.length - 1 })
    if (entries[0].kind !== 'observations-recorded') throw new Error('unexpected')
    expect(entries[0].observations[0].content).toBe('User kicked off a long task.')
  })

  it('does nothing in passive mode', async () => {
    const events = longConversation(20)
    const { ctx, callCount } = fakeCtx([{ text: 'unused' }])
    const runtime = new OmRuntime(PlainConfig({ observeAfterTokens: 10, passive: true, storageDir: dir }), { onError: () => {} })

    await maybeLaunchConsolidation(ctx, runtime, fakeSession(events))
    expect(callCount()).toBe(0)
    expect(runtime.store.entries('s1')).toHaveLength(0)
  })

  it('runs reflector and dropper after a successful reflection when the pool is over target', async () => {
    const events = longConversation(20)
    const bigContent = `durable fact ${'x'.repeat(400)}`
    const secondContent = `second ${'y'.repeat(400)}`
    const firstId = hashId(bigContent)
    const secondId = hashId(secondContent)
    const { ctx } = fakeCtx([
      // Observer
      {
        toolCalls: [
          {
            id: 'c1',
            name: 'record_observations',
            arguments: JSON.stringify({
              observations: [
                { timestamp: '2026-01-15 14:30', content: bigContent, relevance: 'high', sourceEventSeqs: [0] },
                { timestamp: '2026-01-15 14:31', content: secondContent, relevance: 'low', sourceEventSeqs: [1] },
              ],
            }),
          },
        ],
      },
      { text: 'observed' },
      // Reflector
      {
        toolCalls: [
          {
            id: 'c2',
            name: 'record_reflections',
            arguments: JSON.stringify({
              reflections: [{ content: 'The task uses durable facts.', supportingObservationIds: [firstId] }],
            }),
          },
        ],
      },
      { text: 'reflected' },
      // Dropper: pool is over target; the low observation is the safe drop.
      {
        toolCalls: [{ id: 'c3', name: 'drop_observations', arguments: JSON.stringify({ ids: [secondId] }) }],
      },
      { text: 'dropped' },
    ])
    const runtime = new OmRuntime(
      PlainConfig({
        observeAfterTokens: 10,
        reflectAfterTokens: 10,
        observationsPoolMaxTokens: 100,
        storageDir: dir,
      }),
      { onError: () => {} },
    )

    await maybeLaunchConsolidation(ctx, runtime, fakeSession(events))

    const entries = runtime.store.entries('s1')
    expect(entries.map((entry) => entry.kind)).toEqual([
      'observations-recorded',
      'reflections-recorded',
      'observations-dropped',
    ])
    const drop = entries[2]
    if (drop.kind !== 'observations-dropped') throw new Error('unexpected')
    expect(drop.observationIds).toEqual([secondId])
  })

  it('advances coverage after a deliberate empty observer run', async () => {
    const events = longConversation(20)
    const { ctx, callCount } = fakeCtx([{ text: 'nothing worth recording' }])
    const runtime = new OmRuntime(PlainConfig({ observeAfterTokens: 10, reflectAfterTokens: 100_000, storageDir: dir }), {
      onError: () => {},
    })
    const session = fakeSession(events)

    await maybeLaunchConsolidation(ctx, runtime, session)
    expect(callCount()).toBe(1)
    expect(runtime.store.entries('s1')).toHaveLength(1)
    expect(runtime.store.entries('s1')[0]).toMatchObject({ observations: [], coversUpToSeq: events.length - 1 })

    // The scanned span is covered, so it is not scanned again.
    await maybeLaunchConsolidation(ctx, runtime, session)
    expect(callCount()).toBe(1)
  })

  it('continues past an empty first chunk and records a later chunk in one pass', async () => {
    resetSeqs()
    const events = [
      userEvent(`FIRST ${'a'.repeat(800)}`),
      userEvent(`SECOND ${'b'.repeat(800)}`),
    ]
    const { ctx, callCount, requests } = fakeCtx([
      { text: 'nothing durable in the first chunk' },
      {
        toolCalls: [{
          id: 'second', name: 'record_observations', arguments: JSON.stringify({ observations: [{
            timestamp: '2026-01-15 14:30', content: 'The second chunk was observed.', relevance: 'high', sourceEventSeqs: [1],
          }] }),
        }],
      },
      { text: 'done' },
    ])
    const runtime = new OmRuntime(
      PlainConfig({ observeAfterTokens: 10, reflectAfterTokens: 100_000, observerChunkMaxTokens: 256, storageDir: dir }),
      { onError: () => {} },
    )
    await maybeLaunchConsolidation(ctx, runtime, fakeSession(events))
    expect(callCount()).toBe(3)
    expect(JSON.stringify(requests[0].messages)).toContain('FIRST')
    expect(JSON.stringify(requests[0].messages)).not.toContain('SECOND')
    expect(JSON.stringify(requests[1].messages)).toContain('SECOND')
    expect(runtime.store.entries('s1')).toHaveLength(2)
    expect(runtime.store.entries('s1')[0]).toMatchObject({ kind: 'observations-recorded', observations: [], coversUpToSeq: 0 })
    expect(runtime.store.entries('s1')[1]).toMatchObject({ kind: 'observations-recorded', coversUpToSeq: 1 })
  })

  it('commits earlier complete chunks when a later chunk fails', async () => {
    resetSeqs()
    const events = [userEvent(`FIRST ${'a'.repeat(800)}`), userEvent(`SECOND ${'b'.repeat(800)}`)]
    const { ctx } = fakeCtx([
      {
        toolCalls: [{
          id: 'partial', name: 'record_observations', arguments: JSON.stringify({ observations: [{
            timestamp: '2026-01-15 14:30', content: 'Partial first-chunk result.', relevance: 'medium', sourceEventSeqs: [0],
          }] }),
        }],
      },
      { text: 'done' },
      { finish: 'error' },
    ])
    const runtime = new OmRuntime(
      PlainConfig({ observeAfterTokens: 10, reflectAfterTokens: 100_000, observerChunkMaxTokens: 256, storageDir: dir }),
      { onError: () => {} },
    )
    await maybeLaunchConsolidation(ctx, runtime, fakeSession(events))
    expect(runtime.store.entries('s1')).toHaveLength(1)
    expect(runtime.store.entries('s1')[0]).toMatchObject({
      kind: 'observations-recorded',
      coversUpToSeq: 0,
      observations: [{ content: 'Partial first-chunk result.' }],
    })
    expect(runtime.lastObserverError.get('s1')).toContain('boom')
  })

  it('preserves a complete chunk when the next model request times out', async () => {
    resetSeqs()
    const events = [userEvent(`FIRST ${'a'.repeat(800)}`), userEvent(`SECOND ${'b'.repeat(800)}`)]
    const { ctx } = fakeCtx([
      {
        toolCalls: [{
          id: 'partial', name: 'record_observations', arguments: JSON.stringify({ observations: [{
            timestamp: '2026-01-15 14:30', content: 'Complete first chunk.', relevance: 'medium', sourceEventSeqs: [0],
          }] }),
        }],
      },
      { text: 'done' },
    ])
    const originalStream = ctx.llm.stream
    let calls = 0
    ctx.llm.stream = async function* (options: unknown) {
      calls += 1
      if (calls === 3) await new Promise(() => {})
      else yield* originalStream(options)
    }
    const runtime = new OmRuntime(
      PlainConfig({
        observeAfterTokens: 10,
        reflectAfterTokens: 100_000,
        observerChunkMaxTokens: 256,
        modelRequestTimeoutSeconds: 0.02,
        modelRequestMaxRetries: 0,
        storageDir: dir,
      }),
      { onError: () => {} },
    )

    await maybeLaunchConsolidation(ctx, runtime, fakeSession(events))
    expect(calls).toBe(3)
    expect(runtime.store.entries('s1')).toHaveLength(1)
    expect(runtime.store.entries('s1')[0]).toMatchObject({ kind: 'observations-recorded', coversUpToSeq: 0 })
    expect(runtime.lastObserverError.get('s1')).toContain('model request exceeded its 0.02s deadline')
  })

  it('resumes at the first uncommitted chunk after a later failure', async () => {
    resetSeqs()
    const events = [userEvent(`FIRST ${'a'.repeat(800)}`), userEvent(`SECOND ${'b'.repeat(800)}`)]
    const record = (id: string, seq: number, content: string) => ({
      toolCalls: [{
        id, name: 'record_observations', arguments: JSON.stringify({ observations: [{
          timestamp: '2026-01-15 14:30', content, relevance: 'medium', sourceEventSeqs: [seq],
        }] }),
      }],
    })
    const { ctx, requests } = fakeCtx([
      record('first', 0, 'First committed chunk.'),
      { text: 'done' },
      { finish: 'error', failure: { code: 'AUTH', message: 'stop retrying' } },
      record('second', 1, 'Second chunk recovered.'),
      { text: 'done' },
    ])
    const runtime = new OmRuntime(
      PlainConfig({ observeAfterTokens: 10, reflectAfterTokens: 100_000, observerChunkMaxTokens: 256, storageDir: dir }),
      { onError: () => {} },
    )
    const session = fakeSession(events)

    await maybeLaunchConsolidation(ctx, runtime, session)
    expect(runtime.store.entries('s1')).toHaveLength(1)
    await runConsolidationNow(ctx, runtime, session)

    const entries = runtime.store.entries('s1')
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({ kind: 'observations-recorded', coversUpToSeq: 0 })
    expect(entries[1]).toMatchObject({ kind: 'observations-recorded', coversUpToSeq: 1 })
    const recoveredObserverRequest = requests[3]
    expect(JSON.stringify(recoveredObserverRequest.messages)).toContain('SECOND')
    expect(JSON.stringify(recoveredObserverRequest.messages)).not.toContain('FIRST')
  })

  it('keeps the pipeline alive when a worker stream fails', async () => {
    const events = longConversation(20)
    const { ctx, warnings } = fakeCtx([{ finish: 'error' }])
    const runtime = new OmRuntime(PlainConfig({ observeAfterTokens: 10, reflectAfterTokens: 100_000, storageDir: dir }), {
      onError: () => {},
    })

    await maybeLaunchConsolidation(ctx, runtime, fakeSession(events))
    expect(runtime.lastObserverError.get('s1')).toContain('boom')
    expect(warnings.some((m) => m.includes('observer failed'))).toBe(true)
    expect(runtime.store.entries('s1')).toHaveLength(0)
  })
  it('does not advance coverage when the observer exhausts its turn cap', async () => {
    const events = longConversation(20)
    const { ctx } = fakeCtx([{
      toolCalls: [{
        id: 'c1',
        name: 'record_observations',
        arguments: JSON.stringify({ observations: [{
          timestamp: '2026-01-15 14:30', content: 'Partial observation.', relevance: 'medium', sourceEventSeqs: [0],
        }] }),
      }],
    }])
    const runtime = new OmRuntime(
      PlainConfig({ observeAfterTokens: 10, reflectAfterTokens: 100_000, agentMaxTurns: 1, storageDir: dir }),
      { onError: () => {} },
    )

    await maybeLaunchConsolidation(ctx, runtime, fakeSession(events))

    expect(runtime.lastObserverError.get('s1')).toContain('current worker input was not committed')
    expect(runtime.store.entries('s1')).toHaveLength(0)
  })

  it('warns on consecutive empty observer runs', async () => {
    const events = longConversation(20)
    const { ctx, warnings, infos } = fakeCtx([{ text: 'nothing worth recording' }])
    const runtime = new OmRuntime(PlainConfig({ observeAfterTokens: 10, reflectAfterTokens: 100_000, storageDir: dir }), {
      onError: () => {},
    })

    await maybeLaunchConsolidation(ctx, runtime, fakeSession(events))
    expect(runtime.store.entries('s1')).toHaveLength(1)
    expect(infos.some((m) => m.includes('found nothing new'))).toBe(true)
    expect(warnings.some((m) => m.includes('consecutive runs'))).toBe(false)

    // New source after the scan watermark is a new chunk; a second
    // consecutive empty verdict escalates to a warning.
    const more = [...events, userEvent('extra source text to clear the backoff, deliberately long enough to pass the ten-token gate', events.length)]
    await maybeLaunchConsolidation(ctx, runtime, fakeSession(more))
    expect(warnings.some((m) => m.includes('2 consecutive runs'))).toBe(true)
  })

  it('reports the consecutive-failure streak in worker error debug events and warnings', async () => {
    const events = longConversation(20)
    const { ctx, warnings } = fakeCtx([{ finish: 'error' }])
    const runtime = new OmRuntime(
      PlainConfig({ observeAfterTokens: 10, reflectAfterTokens: 100_000, debugLog: true, storageDir: dir }),
      { onError: () => {} },
    )
    const session = fakeSession(events)

    await maybeLaunchConsolidation(ctx, runtime, session)
    await maybeLaunchConsolidation(ctx, runtime, session)

    expect(warnings.filter((m) => m.includes('observer failed'))).toEqual([
      expect.stringContaining('consecutive failures: 1'),
      expect.stringContaining('consecutive failures: 2'),
    ])

    // Debug-log writes are fire-and-forget; poll briefly until both land.
    const debugPath = join(dir, 'debug', 's1.ndjson')
    let streaks: number[] = []
    for (let attempt = 0; attempt < 50 && streaks.length < 2; attempt++) {
      streaks = await readFile(debugPath, 'utf8')
        .then((text) =>
          text
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { event?: string; consecutiveFailures?: number })
            .filter((entry) => entry.event === 'observer.error')
            .map((entry) => entry.consecutiveFailures ?? -1),
        )
        .catch(() => [] as number[])
      if (streaks.length < 2) await new Promise((resolve) => setTimeout(resolve, 10))
    }
    // Independent async appends can finish out of order; the warnings above assert call order.
    expect(streaks.sort()).toEqual([1, 2])
  })

  it('suspends the model override after the configured consecutive-failure streak', async () => {
    const events = longConversation(20)
    const { ctx, requests } = fakeCtx([
      { finish: 'error' },
      { finish: 'error' },
      {
        toolCalls: [
          {
            id: 'c1',
            name: 'record_observations',
            arguments: JSON.stringify({
              observations: [
                {
                  timestamp: '2026-01-15 14:30',
                  content: 'Recovered on the session model.',
                  relevance: 'medium',
                  sourceEventSeqs: [0],
                },
              ],
            }),
          },
        ],
      },
      { text: 'done' },
    ])
    const errors: string[] = []
    const runtime = new OmRuntime(
      PlainConfig({
        observeAfterTokens: 10,
        reflectAfterTokens: 100_000,
        model: { provider: 'ov', id: 'broken' },
        modelFallbackAfterFailures: 2,
        storageDir: dir,
      }),
      { onError: (m) => void errors.push(m) },
    )
    const session = fakeSession(events)

    await maybeLaunchConsolidation(ctx, runtime, session)
    await maybeLaunchConsolidation(ctx, runtime, session)
    expect(runtime.lastObserverError.get('s1')).toContain('boom')

    // Streak reached the threshold: the third run resolves the session model
    // (the fake session's routed request header is p/m) and recovers.
    await maybeLaunchConsolidation(ctx, runtime, session)

    expect(requests.map((r) => `${r.provider}/${r.model}`)).toEqual(['ov/broken', 'ov/broken', 'p/m', 'p/m'])
    expect(runtime.store.entries('s1')).toHaveLength(1)
    expect(errors.filter((m) => m.includes('suspended'))).toHaveLength(1)
  })

  it('never suspends the override when the failure threshold is 0', async () => {
    const events = longConversation(20)
    const { ctx, requests } = fakeCtx([{ finish: 'error' }])
    const runtime = new OmRuntime(
      PlainConfig({
        observeAfterTokens: 10,
        reflectAfterTokens: 100_000,
        model: { provider: 'ov', id: 'broken' },
        storageDir: dir,
      }),
      { onError: () => {} },
    )
    const session = fakeSession(events)

    await maybeLaunchConsolidation(ctx, runtime, session)
    await maybeLaunchConsolidation(ctx, runtime, session)
    await maybeLaunchConsolidation(ctx, runtime, session)

    expect(requests.map((r) => `${r.provider}/${r.model}`)).toEqual(['ov/broken', 'ov/broken', 'ov/broken'])
  })

  it('re-arms the override on an override-path success', async () => {
    const events = longConversation(20)
    const record = (seq: number) => ({
      toolCalls: [
        {
          id: `c${seq}`,
          name: 'record_observations',
          arguments: JSON.stringify({
            observations: [
              {
                timestamp: '2026-01-15 14:30',
                content: `recorded at seq ${seq}`,
                relevance: 'medium',
                sourceEventSeqs: [seq],
              },
            ],
          }),
        },
      ],
    })
    const { ctx, requests } = fakeCtx([
      { finish: 'error' },
      record(19),
      { text: 'done' },
      { finish: 'error' },
      { finish: 'error' },
      record(21),
      { text: 'done' },
    ])
    const runtime = new OmRuntime(
      PlainConfig({
        observeAfterTokens: 10,
        reflectAfterTokens: 100_000,
        model: { provider: 'ov', id: 'flaky' },
        modelFallbackAfterFailures: 2,
        storageDir: dir,
      }),
      { onError: () => {} },
    )

    // 1st run: fails (streak 1).
    await maybeLaunchConsolidation(ctx, runtime, fakeSession(events))
    // 2nd run: override succeeds and records — the streak resets.
    const events2 = [...events, userEvent('more source text after the first success, deliberately long enough to stay due', events.length)]
    await maybeLaunchConsolidation(ctx, runtime, fakeSession(events2))
    // 3rd and 4th runs fail again (streak 1, then 2 → suspension trips).
    const events3 = [...events2, userEvent('even more source text for another run, deliberately long enough to stay due again', events2.length)]
    await maybeLaunchConsolidation(ctx, runtime, fakeSession(events3))
    await maybeLaunchConsolidation(ctx, runtime, fakeSession(events3))
    // 5th run: suspended, falls back to the session model (p/m).
    await maybeLaunchConsolidation(ctx, runtime, fakeSession(events3))

    expect(requests.map((r) => `${r.provider}/${r.model}`)).toEqual([
      'ov/flaky',
      'ov/flaky',
      'ov/flaky',
      'ov/flaky',
      'ov/flaky',
      'p/m',
      'p/m',
    ])
  })
})

describe('manual consolidation run (Memory tab "run now")', () => {
  const observerTurns = [
    {
      toolCalls: [
        {
          id: 'c1',
          name: 'record_observations',
          arguments: JSON.stringify({
            observations: [
              {
                timestamp: '2026-01-15 14:30',
                content: 'User kicked off a long task.',
                relevance: 'medium',
                sourceEventSeqs: [0],
              },
            ],
          }),
        },
      ],
    },
    { text: 'done' },
    // Forced reflector finds the fresh observations but crystallizes nothing.
    { text: 'nothing to crystallize' },
  ]

  it('runs the full pipeline in passive mode, ignoring the token clocks', async () => {
    const events = longConversation(20)
    const { ctx, callCount } = fakeCtx(observerTurns)
    const runtime = new OmRuntime(
      PlainConfig({ passive: true, observeAfterTokens: 1_000_000, reflectAfterTokens: 1_000_000, storageDir: dir }),
      { onError: () => {} },
    )

    const result = await runConsolidationNow(ctx, runtime, fakeSession(events))

    expect(result).toEqual({ ran: true, succeeded: true })
    expect(callCount()).toBe(3)
    const entries = runtime.store.entries('s1')
    expect(entries.map((entry) => entry.kind)).toEqual(['observations-recorded'])
    expect(entries[0]).toMatchObject({ coversUpToSeq: events.length - 1 })
  })

  it('declines a manual run while another run owns the session slot', async () => {
    const events = longConversation(20)
    const { ctx } = fakeCtx(observerTurns)
    const runtime = new OmRuntime(PlainConfig({ observeAfterTokens: 10, storageDir: dir }), { onError: () => {} })
    const session = fakeSession(events)

    // The slot is claimed synchronously, before the pipeline's first await.
    const first = runConsolidationNow(ctx, runtime, session)
    await expect(runConsolidationNow(ctx, runtime, session)).resolves.toEqual({ ran: false })
    await expect(first).resolves.toEqual({ ran: true, succeeded: true })
    // The guard released: a later manual run executes again.
    await expect(runConsolidationNow(ctx, runtime, session)).resolves.toEqual({ ran: true, succeeded: true })
  })

  it('makes no model call over an empty backlog', async () => {
    const { ctx, callCount } = fakeCtx(observerTurns)
    const runtime = new OmRuntime(PlainConfig({ observeAfterTokens: 10, storageDir: dir }), { onError: () => {} })

    await expect(runConsolidationNow(ctx, runtime, fakeSession([]))).resolves.toEqual({ ran: true, succeeded: true })
    expect(callCount()).toBe(0)
    expect(runtime.store.entries('s1')).toHaveLength(0)
  })

  it('spends no model call when memory is already up to date', async () => {
    const events = longConversation(20)
    const { ctx, callCount } = fakeCtx(observerTurns)
    const runtime = new OmRuntime(PlainConfig({ observeAfterTokens: 10, storageDir: dir }), { onError: () => {} })
    // Ledger fully covering the session: nothing new for either stage.
    const observations = buildObservationsRecorded(
      [{ id: hashId('covered fact'), content: 'covered fact', timestamp: '2026-01-15 14:30', relevance: 'medium', sourceEventSeqs: [0], tokenCount: 10 }],
      events.length - 1,
    )
    const reflections = buildReflectionsRecorded(
      [{ id: hashId('covered conclusion'), content: 'covered conclusion', supportingObservationIds: [hashId('covered fact')], tokenCount: 10 }],
      events.length - 1,
    )
    if (!observations || !reflections) throw new Error('fixture records must build')
    await runtime.store.append('s1', observations)
    await runtime.store.append('s1', reflections)

    await expect(runConsolidationNow(ctx, runtime, fakeSession(events))).resolves.toEqual({ ran: true, succeeded: true })
    expect(callCount()).toBe(0)
    expect(runtime.store.entries('s1')).toHaveLength(2)
  })

  it('spends no second model call after an empty scan advanced coverage', async () => {
    const events = longConversation(20)
    const { ctx, callCount } = fakeCtx([{ text: 'nothing worth recording' }])
    const runtime = new OmRuntime(PlainConfig({ observeAfterTokens: 10, reflectAfterTokens: 100_000, storageDir: dir }), {
      onError: () => {},
    })
    const session = fakeSession(events)

    await maybeLaunchConsolidation(ctx, runtime, session)
    expect(callCount()).toBe(1)
    await expect(runConsolidationNow(ctx, runtime, session)).resolves.toEqual({ ran: true, succeeded: true })
    expect(callCount()).toBe(1)
    expect(runtime.store.entries('s1')).toHaveLength(1)
  })

  it('returns a non-retried worker failure for the Memory UI', async () => {
    const events = longConversation(20)
    const { ctx, callCount } = fakeCtx([{ finish: 'error', failure: { code: 'AUTH', message: 'bad key' } }])
    const runtime = new OmRuntime(PlainConfig({ observeAfterTokens: 10, storageDir: dir }), { onError: () => {} })

    const result = await runConsolidationNow(ctx, runtime, fakeSession(events))
    expect(result).toEqual({
      ran: true,
      succeeded: false,
      error: 'worker stream ended with finish kind "error" [AUTH]: bad key',
    })
    expect(callCount()).toBe(1)
  })

  it('refuses subagent sessions, which have no memory of their own', async () => {
    const events = longConversation(20)
    const { ctx, callCount } = fakeCtx(observerTurns)
    const runtime = new OmRuntime(PlainConfig({ observeAfterTokens: 10, storageDir: dir }), { onError: () => {} })
    const subagent = Object.assign(fakeSession(events), { header: { origin: 'subagent' as const } })

    await expect(runConsolidationNow(ctx, runtime, subagent)).resolves.toEqual({ ran: false })
    expect(callCount()).toBe(0)
    expect(runtime.consolidationInFlight.size).toBe(0)
  })
})

describe('consolidation scheduling', () => {
  it('coalesces an automatic trigger received during a run into a trailing pass', async () => {
    const events = longConversation(20)
    const recordTurn = (id: string, seq: number, content: string) => ({
      toolCalls: [{
        id,
        name: 'record_observations',
        arguments: JSON.stringify({ observations: [{
          timestamp: '2026-01-15 14:30', content, relevance: 'medium', sourceEventSeqs: [seq],
        }] }),
      }],
    })
    const newSeq = events.length
    const { ctx, callCount } = fakeCtx([
      recordTurn('c1', 0, 'First snapshot.'),
      { text: 'done' },
      recordTurn('c2', newSeq, 'Arrived while the first run was active.'),
      { text: 'done' },
    ])
    const runtime = new OmRuntime(
      PlainConfig({ observeAfterTokens: 10, reflectAfterTokens: 100_000, storageDir: dir }),
      { onError: () => {} },
    )
    const session = fakeSession(events)
    const originalStream = ctx.llm.stream
    let streamCalls = 0
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
    ctx.llm.stream = async function* (options: unknown) {
      streamCalls++
      if (streamCalls === 1) await firstGate
      yield* originalStream(options)
    }

    const first = maybeLaunchConsolidation(ctx, runtime, session)
    await vi.waitFor(() => expect(streamCalls).toBe(1))
    events.push(userEvent('new source that must not be stranded', newSeq))
    await maybeLaunchConsolidation(ctx, runtime, session)
    expect(runtime.consolidationPending.has('s1')).toBe(true)
    releaseFirst()
    await first

    await vi.waitFor(() => expect(callCount()).toBe(4))
    await vi.waitFor(() => expect(runtime.consolidationInFlight.size).toBe(0))
    expect(runtime.store.entries('s1').map(entry => entry.kind === 'observations-recorded' ? entry.coversUpToSeq : -1))
      .toEqual([events.length - 2, newSeq])
  })

  it('does not reschedule a failed consolidation pass in the background', async () => {
    const { ctx, callCount } = fakeCtx([{ finish: 'error', failure: { code: 'AUTH', message: 'bad key' } }])
    const runtime = new OmRuntime(
      PlainConfig({ observeAfterTokens: 10, reflectAfterTokens: 100_000, storageDir: dir }),
      { onError: () => {} },
    )
    await maybeLaunchConsolidation(ctx, runtime, fakeSession(longConversation(20)))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(callCount()).toBe(1)
    expect(runtime.store.entries('s1')).toHaveLength(0)
    expect(runtime.lastObserverError.get('s1')).toContain('AUTH')
  })

  it('releases the session without writes when a manual run is cancelled', async () => {
    const events = longConversation(20)
    const { ctx } = fakeCtx([{ text: 'unused' }])
    ctx.llm.stream = async function* () { await new Promise(() => {}) }
    const runtime = new OmRuntime(PlainConfig({ observeAfterTokens: 10, storageDir: dir }), { onError: () => {} })
    const controller = new AbortController()
    const pending = runConsolidationNow(ctx, runtime, fakeSession(events), controller.signal)
    await vi.waitFor(() => expect(runtime.consolidationInFlight.has('s1')).toBe(true))
    controller.abort(new Error('remote cancelled'))
    await expect(pending).resolves.toMatchObject({ ran: true, succeeded: false, error: expect.stringContaining('remote cancelled') })
    expect(runtime.consolidationInFlight.size).toBe(0)
    expect(runtime.store.entries('s1')).toHaveLength(0)
    expect(runtime.lastObserverError.get('s1')).toContain('remote cancelled')
  })

  it('keeps active slots owned across disposal cleanup and rejects stale releases', () => {
    const runtime = new OmRuntime(PlainConfig({ storageDir: dir }), { onError: () => {} })
    const first = runtime.claimConsolidation('s1')!
    runtime.clearSession('s1')
    expect(runtime.consolidationInFlight.has('s1')).toBe(true)
    expect(runtime.claimConsolidation('s1')).toBeUndefined()
    expect(runtime.releaseConsolidation('s1', first)).toBe(true)

    const second = runtime.claimConsolidation('s1')!
    expect(runtime.releaseConsolidation('s1', first)).toBe(false)
    expect(runtime.consolidationInFlight.has('s1')).toBe(true)
    expect(runtime.releaseConsolidation('s1', second)).toBe(true)
  })
})

describe('consolidation triggers', () => {
  it('subscribes to agent/created (agent/session-start was removed in DSH 0.1.6) and launches on creation', async () => {
    const events = longConversation(20)
    const { ctx, callCount } = fakeCtx([{ text: 'nothing worth recording' }])
    // Multi-map: a future second listener on one event must not vanish from
    // the assertion surface.
    const handlers = new Map<string, ((...args: never[]) => void)[]>()
    ctx.on = (event: string, handler: (...args: never[]) => void) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler])
      return () => {}
    }
    const runtime = new OmRuntime(PlainConfig({ observeAfterTokens: 10, storageDir: dir }), { onError: () => {} })
    ctx.effect = () => {}
    registerConsolidationTrigger(ctx as never, runtime)

    expect(handlers.has('agent/session-start')).toBe(false)
    const created = handlers.get('agent/created')
    expect(created).toHaveLength(1)
    const session = fakeSession(events)
    // The 0.1.7 serial listener contract: the handler returns undefined.
    expect(created![0]({ agent: { session } } as never)).toBeUndefined()
    // The launch is async; let the claimed in-flight slot settle, then wait
    // for the pipeline to drain so no work floats past the test.
    await vi.waitFor(() => expect(callCount()).toBeGreaterThan(0))
    await vi.waitFor(() => expect(runtime.consolidationInFlight.size).toBe(0))
  })
})
