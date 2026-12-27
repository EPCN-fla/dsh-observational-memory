import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { PlainConfig } from '../src/config.ts'
import { registerCompactionHook } from '../src/hooks/compaction.ts'
import { OmRuntime } from '../src/runtime.ts'
import { makeObservation, makeReflection } from './fixtures.ts'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'om-cut-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

type Listeners = Map<string, ((...args: any[]) => unknown)[]>

function fakeCtx(events: any[], sessionId = 's1') {
  const listeners: Listeners = new Map()
  const session = {
    id: sessionId,
    header: { origin: undefined },
    seq: events.length + 1,
    readEvents: async () => events,
  } as unknown as Session
  const ctx = {
    on: (name: string, fn: (...args: any[]) => unknown) => {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
    },
    sessions: { get: (id: string) => (id === sessionId ? session : undefined) },
    logger: { info: () => {}, warn: () => {} },
  } as unknown as Context
  return { ctx, listeners, session }
}

function userMessageEvent(seq: number, id: string, text: string) {
  return {
    seq,
    type: 'user/message',
    time: 0,
    data: { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
  }
}

async function* nativeChunks(): AsyncIterable<StreamChunk> {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text: 'native summary' }
  yield { type: 'block-end', index: 0, block: { type: 'text', text: 'native summary' } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

describe('compaction cut anchoring', () => {
  it('folds memory through the shadowed cut, not the log tip', async () => {
    // Log: two shadowed messages (m1, m2) followed by retained tail (m3, m4).
    const events = [
      userMessageEvent(0, 'm1', 'shadowed one'),
      userMessageEvent(1, 'm2', 'shadowed two'),
      userMessageEvent(2, 'm3', 'retained three'),
      userMessageEvent(3, 'm4', 'retained four'),
    ]
    const { ctx, listeners } = fakeCtx(events)
    const runtime = new OmRuntime(PlainConfig({ storageDir: dir }), { onError: () => {} })

    const shadowedObs = makeObservation({ content: 'about the shadowed region', sourceEventSeqs: [1] })
    const retainedObs = makeObservation({ content: 'about the retained tail', sourceEventSeqs: [3] })
    await runtime.store.append('s1', { kind: 'observations-recorded', observations: [shadowedObs], coversUpToSeq: 1 })
    await runtime.store.append('s1', {
      kind: 'observations-recorded',
      observations: [retainedObs],
      coversUpToSeq: 3,
    })
    registerCompactionHook(ctx, runtime)

    // The summarization request replays the shadowed region plus the engine's
    // fresh instruction message (id not in the log).
    const options = {
      provider: 'p',
      model: 'm',
      messages: [
        { id: 'm1', role: 'user', content: [{ type: 'text', text: 'shadowed one' }], source: { kind: 'user' } },
        { id: 'm2', role: 'user', content: [{ type: 'text', text: 'shadowed two' }], source: { kind: 'user' } },
        // 0.1.5 parity: the instruction row carries a fresh unmatched id.
        { id: 'instr', role: 'user', content: [{ type: 'text', text: 'COMPACTION INSTRUCTION' }] },
      ],
      purpose: 'compaction',
      sessionId: 's1',
    } as unknown as GenerateOptions

    const waterfall = listeners.get('llm/stream')![0]
    const chunks = await collect(waterfall(options, () => nativeChunks()) as AsyncIterable<StreamChunk>)
    const text = chunks
      .filter((chunk) => chunk.type === 'text-delta')
      .map((chunk) => (chunk as { text: string }).text)
      .join('')

    expect(text).toContain('about the shadowed region')
    // The retained tail stays verbatim in context; it must NOT be duplicated
    // into the memory summary.
    expect(text).not.toContain('about the retained tail')
  })

  it('skips the id-less instruction row the 0.1.7 summarizer appends', async () => {
    // DSH 0.1.7's summarizer replays the shadowed durable messages and
    // appends a fresh id-less, source-less frozen instruction row; the cut
    // must still anchor at the last replayed durable message, not the tip.
    const events = [
      userMessageEvent(0, 'm1', 'shadowed one'),
      userMessageEvent(1, 'm2', 'shadowed two'),
      userMessageEvent(2, 'm3', 'retained tail'),
    ]
    const { ctx, listeners } = fakeCtx(events)
    const runtime = new OmRuntime(PlainConfig({ storageDir: dir }), { onError: () => {} })
    const shadowedObs = makeObservation({ content: 'about the shadowed region', sourceEventSeqs: [1] })
    const retainedObs = makeObservation({ content: 'about the retained tail', sourceEventSeqs: [2] })
    await runtime.store.append('s1', { kind: 'observations-recorded', observations: [shadowedObs], coversUpToSeq: 1 })
    await runtime.store.append('s1', { kind: 'observations-recorded', observations: [retainedObs], coversUpToSeq: 2 })
    registerCompactionHook(ctx, runtime)

    const options = {
      provider: 'p',
      model: 'm',
      messages: [
        { id: 'm1', role: 'user', content: [{ type: 'text', text: 'shadowed one' }], source: { kind: 'user' } },
        { id: 'm2', role: 'user', content: [{ type: 'text', text: 'shadowed two' }], source: { kind: 'user' } },
        // The 0.1.7 wire shape: no id, no source (deepFreeze({ role, content })).
        { role: 'user', content: [{ type: 'text', text: 'COMPACTION INSTRUCTION' }] },
      ],
      purpose: 'compaction',
      sessionId: 's1',
    } as unknown as GenerateOptions

    const waterfall = listeners.get('llm/stream')![0]
    const chunks = await collect(waterfall(options, () => nativeChunks()) as AsyncIterable<StreamChunk>)
    const text = chunks
      .filter((chunk) => chunk.type === 'text-delta')
      .map((chunk) => (chunk as { text: string }).text)
      .join('')
    expect(text).toContain('about the shadowed region')
    expect(text).not.toContain('about the retained tail')
  })

  it('falls back to the log tip when no request message matches', async () => {
    const events = [userMessageEvent(0, 'm1', 'one')]
    const { ctx, listeners } = fakeCtx(events)
    const runtime = new OmRuntime(PlainConfig({ storageDir: dir }), { onError: () => {} })
    const observation = makeObservation({ content: 'tip observation', sourceEventSeqs: [0] })
    await runtime.store.append('s1', { kind: 'observations-recorded', observations: [observation], coversUpToSeq: 0 })
    registerCompactionHook(ctx, runtime)

    const options = {
      provider: 'p',
      model: 'm',
      messages: [],
      purpose: 'compaction',
      sessionId: 's1',
    } as unknown as GenerateOptions
    const waterfall = listeners.get('llm/stream')![0]
    const chunks = await collect(waterfall(options, () => nativeChunks()) as AsyncIterable<StreamChunk>)
    const text = chunks
      .filter((chunk) => chunk.type === 'text-delta')
      .map((chunk) => (chunk as { text: string }).text)
      .join('')
    expect(text).toContain('tip observation')
  })

  it('anchors visible memory to compaction/summary shadowedSeqs even when oldest nodes were omitted from the summary request', async () => {
    const events = [
      userMessageEvent(0, 'm1', 'omitted oldest'),
      userMessageEvent(1, 'm2', 'replayed middle'),
      userMessageEvent(2, 'm3', 'replayed last shadowed'),
      userMessageEvent(3, 'm4', 'unshadowed tail'),
    ]
    const { ctx, listeners } = fakeCtx(events)
    const runtime = new OmRuntime(PlainConfig({ storageDir: dir }), { onError: () => {} })
    await runtime.store.append('s1', { kind: 'observations-recorded', observations: [makeObservation({ content: 'before cut', sourceEventSeqs: [1] })], coversUpToSeq: 1 })
    registerCompactionHook(ctx, runtime)

    const options = {
      provider: 'p', model: 'm',
      messages: [
        { id: 'm2', role: 'user', content: [{ type: 'text', text: 'replayed middle' }], source: { kind: 'user' } },
        { id: 'm3', role: 'user', content: [{ type: 'text', text: 'replayed last shadowed' }], source: { kind: 'user' } },
      ],
      purpose: 'compaction', sessionId: 's1',
    } as unknown as GenerateOptions
    const waterfall = listeners.get('llm/stream')![0]
    await collect(waterfall(options, () => nativeChunks()) as AsyncIterable<StreamChunk>)
    const onEvent = listeners.get('session/event')![0]
    // m1 (seq 0) was omitted from the summary request, but the checkpoint still shadows seqs 0..2.
    onEvent({ id: 's1' }, { type: 'compaction/summary', data: { compactionId: 'k10', shadowedSeqs: [0, 1, 2], omittedSeqs: [0] } })
    onEvent({ id: 's1' }, { type: 'compaction/end', data: { compactionId: 'k10', turn: 1 } })
    await runtime.store.flush()

    const visible = runtime.store.entries('s1').at(-1)
    expect(visible?.kind).toBe('visible-memory')
    if (visible?.kind !== 'visible-memory') throw new Error('expected visible-memory')
    // Folded through seq 2 (last replayed message), covering all shadowed seqs 0..2.
    expect(visible.upToSeq).toBe(2)
    expect(visible.foldUpToSeq).toBeUndefined()
  })

  it('records both the shadowed boundary and the omitted-prefix fold boundary, without folding retained tail memory into an earlier cut', async () => {
    const events = [
      userMessageEvent(0, 'm1', 'omitted oldest'),
      userMessageEvent(1, 'm2', 'replayed first'),
      userMessageEvent(2, 'm3', 'replayed last'),
      userMessageEvent(3, 'm4', 'unshadowed tail'),
    ]
    const { ctx, listeners } = fakeCtx(events)
    const runtime = new OmRuntime(PlainConfig({ storageDir: dir }), { onError: () => {} })
    await runtime.store.append('s1', { kind: 'observations-recorded', observations: [makeObservation({ content: 'replayed observation', sourceEventSeqs: [1] })], coversUpToSeq: 1 })
    await runtime.store.append('s1', { kind: 'observations-recorded', observations: [makeObservation({ content: 'unshadowed tail observation', sourceEventSeqs: [3] })], coversUpToSeq: 3 })
    registerCompactionHook(ctx, runtime)

    // Only seqs 1 and 2 were replayed (seq 0 omitted by budget retry); seq 3 is retained tail.
    const options = {
      provider: 'p', model: 'm',
      messages: [
        { id: 'm2', role: 'user', content: [{ type: 'text', text: 'replayed first' }], source: { kind: 'user' } },
        { id: 'm3', role: 'user', content: [{ type: 'text', text: 'replayed last' }], source: { kind: 'user' } },
        { role: 'user', content: [{ type: 'text', text: 'COMPACTION INSTRUCTION' }] },
      ],
      purpose: 'compaction', sessionId: 's1',
    } as unknown as GenerateOptions
    const waterfall = listeners.get('llm/stream')![0]
    const chunks = await collect(waterfall(options, () => nativeChunks()) as AsyncIterable<StreamChunk>)
    const text = chunks.filter(c => c.type === 'text-delta').map(c => (c as { text: string }).text).join('')
    expect(text).toContain('replayed observation')
    expect(text).not.toContain('unshadowed tail observation')

    const onEvent = listeners.get('session/event')![0]
    onEvent({ id: 's1' }, { type: 'compaction/summary', data: { compactionId: 'k11', shadowedSeqs: [0, 1, 2], omittedSeqs: [0] } })
    onEvent({ id: 's1' }, { type: 'compaction/end', data: { compactionId: 'k11', turn: 1 } })
    await runtime.store.flush()

    const visible = runtime.store.entries('s1').at(-1)
    if (visible?.kind !== 'visible-memory') throw new Error('expected visible-memory')
    // lastShadowedSeq = 2 (shadowed cut); foldUpToSeq = 2 (fold cut from request).
    expect(visible.upToSeq).toBe(2)
    expect(visible.foldUpToSeq).toBeUndefined()

  })

  it('preserves foldUpToSeq separately when last shadowed seq differs from the replayed fold boundary', async () => {
    const events = [
      userMessageEvent(0, 'n1', 'omitted oldest'),
      userMessageEvent(1, 'n2', 'replayed last'),
      userMessageEvent(2, 'n3', 'retained tail'),
    ]
    const { ctx: ctx2, listeners: listeners2 } = fakeCtx(events)
    const runtime2 = new OmRuntime(PlainConfig({ storageDir: dir }), { onError: () => {} })
    await runtime2.store.append('s1', { kind: 'observations-recorded', observations: [makeObservation({ content: 'obs at seq 1', sourceEventSeqs: [1] })], coversUpToSeq: 1 })
    registerCompactionHook(ctx2, runtime2)
    await collect(listeners2.get('llm/stream')![0]({
      provider: 'p', model: 'm',
      messages: [{ id: 'n2', role: 'user', content: [{ type: 'text', text: 'replayed last' }], source: { kind: 'user' } }],
      purpose: 'compaction', sessionId: 's1',
    } as unknown as GenerateOptions, () => nativeChunks()) as AsyncIterable<StreamChunk>)
    const onEvent2 = listeners2.get('session/event')![0]
    // shadowedSeqs ends at seq 5 (surface positions can reorder across prior checkpoints),
    // whereas the fold ran through replayed message seq 1.
    onEvent2({ id: 's1' }, { type: 'compaction/summary', data: { compactionId: 'k12', shadowedSeqs: [0, 1, 5] } })
    onEvent2({ id: 's1' }, { type: 'compaction/end', data: { compactionId: 'k12', turn: 1 } })
    await runtime2.store.flush()
    const visible2 = runtime2.store.entries('s1').at(-1)
    if (visible2?.kind !== 'visible-memory') throw new Error('expected visible-memory')
    expect(visible2.upToSeq).toBe(5)
    expect(visible2.foldUpToSeq).toBe(1)
    expect(visible2.observations.map(o => o.content)).toEqual(['obs at seq 1'])
  })

  it('records visible memory with reflection support ids intact', async () => {
    const events = [userMessageEvent(0, 'm1', 'one')]
    const { ctx, listeners } = fakeCtx(events)
    const runtime = new OmRuntime(PlainConfig({ storageDir: dir, observationsPoolMaxTokens: 1 }), { onError: () => {} })
    const observation = makeObservation({ content: 'evidence', sourceEventSeqs: [0] })
    const reflection = makeReflection('durable fact', [observation.id])
    await runtime.store.append('s1', { kind: 'observations-recorded', observations: [observation], coversUpToSeq: 0 })
    await runtime.store.append('s1', { kind: 'reflections-recorded', reflections: [reflection], coversUpToSeq: 0 })
    registerCompactionHook(ctx, runtime)

    const options = {
      provider: 'p', model: 'm', messages: [], purpose: 'compaction', sessionId: 's1',
    } as unknown as GenerateOptions
    const waterfall = listeners.get('llm/stream')![0]
    await collect(waterfall(options, () => nativeChunks()) as AsyncIterable<StreamChunk>)
    const onEvent = listeners.get('session/event')![0]
    onEvent({ id: 's1' }, { type: 'compaction/summary', data: { compactionId: 'k9', shadowedSeqs: [0] } })
    onEvent({ id: 's1' }, { type: 'compaction/end', data: { compactionId: 'k9', turn: 1 } })
    await runtime.store.flush()

    const visible = runtime.store.entries('s1').at(-1)
    if (visible?.kind !== 'visible-memory') throw new Error('expected visible-memory')
    expect(visible.reflections[0].supportingObservationIds).toEqual([observation.id])
  })
})
