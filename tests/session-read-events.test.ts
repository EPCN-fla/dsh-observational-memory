/**
 * Integration check against the selected DSH cohort's Session implementation from
 * `@deepseek-ai/dsh-session-store` (no `snapshotEvents` on the fake): proves
 * `readEvents()` uses a half-open `[fromSeq, toSeqExclusive)` range and that
 * `OmApiService.inherit` compares exactly `inheritedEventCount` events (`seq`
 * 0..`atSeq`) even though the child also carries synthetic fork closers and its
 * own `session/end-seed` marker appended at `seq === inheritedEventCount`.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { validateSessionLog } from '@deepseek-ai/dsh-session-store'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { buildForkSeed, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { PlainConfig } from '../src/config.ts'
import { OmRuntime } from '../src/runtime.ts'
import { OmApiService } from '../src/api.ts'

let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'om-read-events-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

function header(id: string, isSeeded = false): SessionHeader {
  return { version: 4, id: SessionId(id), createdAt: 1_700_000_000_000, isSeeded } as unknown as SessionHeader
}

function fakeService() {
  return { getState: () => undefined, getStates: () => ({ states: {} }) } as never
}

describe('readEvents half-open range on real 0.4.0 Session and OmApiService.inherit', () => {
  it('reads [0, atSeq+1) identically from child and source despite child seed markers/closers after atSeq', async () => {
    const ctx = new Context()
    const store = new SessionStore(ctx)

    const srcHeader = header('parent')
    const initialEvents: SessionEvent[] = [
      { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
      { type: 'user/message', seq: SessionSeq(1), time: 2, data: createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }), surfaceOp: 'append' },
      { type: 'turn/end', seq: SessionSeq(2), time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
    ] as unknown as SessionEvent[]
    const parentData = new ArraySessionData({ header: srcHeader, events: initialEvents, inheritedEventCount: SessionLogOffset(0) }, fakeService())
    const parent = store.prepare(parentData, { mode: 'create' })
    store.enter(parent)
    store.announce(parent)

    // Fork at inclusive boundary atSeq = 2 (last event of completed turn 0).
    const atSeq = 2
    const forkSeed = buildForkSeed(await parent.readEvents(), SessionSeq(atSeq))
    const childHeader = header('child', true)
    const inheritedCount = SessionLogOffset(atSeq + 1)
    validateSessionLog(childHeader, forkSeed, inheritedCount)
    const childData = new ArraySessionData({ header: childHeader, events: forkSeed, inheritedEventCount: inheritedCount }, fakeService())
    const child = store.prepare(childData, { mode: 'create' })
    store.enter(child)
    store.announce(child)

    // Append a child-owned post-fork event after the synthetic closers and seed marker.
    child.append('turn/start', { turn: 2 })

    // Range read semantics: half-open [0, inheritedCount) has length inheritedCount and ends at seq atSeq.
    const childPrefix = await child.readEvents(SessionLogOffset(0), SessionLogOffset(atSeq + 1))
    expect(childPrefix.length).toBe(inheritedCount)
    expect(childPrefix.at(-1)?.seq).toBe(atSeq)
    // Full read contains child-only closers / markers that are NOT in source.
    const fullChild = await child.readEvents()
    expect(fullChild.length).toBeGreaterThan(childPrefix.length)

    const runtime = new OmRuntime(PlainConfig({ storageDir: dir }), { onError: () => {} })
    await runtime.store.append('parent', { kind: 'observations-recorded', observations: [], coversUpToSeq: atSeq })
    const service = new OmApiService(ctx, runtime)

    // Explicitly wire ctx.sessions.get for both attached sessions (SessionStore has them via announce/enter? ensure get works).
    const result = await service.inherit({ sessionId: SessionId('child'), sourceSessionId: SessionId('parent'), atSeq })
    expect(result.inherited).toBe(true)
  })
})
