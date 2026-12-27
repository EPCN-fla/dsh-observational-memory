import { describe, expect, it } from 'vitest'
import { MEMORY_RUN_SKIPPED, OmMemoryController, type ConnectionRpcLike } from '../src/client/memory-controller.ts'

type Handler = (request: Record<string, unknown>) => unknown

/** Fake RPC caller dispatching by endpoint; throws on unexpected endpoints. */
function fakeRpc(handlers: Record<string, Handler>): ConnectionRpcLike & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    async call(_channel, endpoint, payload) {
      calls.push(endpoint)
      const handler = handlers[endpoint]
      if (handler === undefined) return { ok: false, error: { code: 'test/unknown', message: `unknown endpoint ${endpoint}` } }
      const request = (payload as { args: { request: Record<string, unknown> } }).args.request
      return { ok: true, value: await handler(request) }
    },
  }
}

describe('OmMemoryController', () => {
  it('pulls status, view and logs on refresh', async () => {
    const rpc = fakeRpc({
      'observationalMemory/status': () => ({ text: 'STATUS' }),
      'observationalMemory/view': () => ({ text: 'VIEW' }),
      'observationalMemory/logs': () => ({ enabled: true, text: 'LOGS' }),
    })
    const controller = new OmMemoryController(rpc, 'session-1')
    await controller.refresh()
    const state = controller.getSnapshot()
    expect(state.phase).toBe('ready')
    expect(state.statusText).toBe('STATUS')
    expect(state.viewText).toBe('VIEW')
    expect(state.logsEnabled).toBe(true)
    expect(state.logsText).toBe('LOGS')
    expect(state.error).toBeUndefined()
    expect(state.refreshedAt).toBeTypeOf('number')
    expect(rpc.calls).toEqual([
      'observationalMemory/status',
      'observationalMemory/view',
      'observationalMemory/logs',
    ])
  })

  it('keeps working sections on a partial failure and reports the error', async () => {
    const rpc = fakeRpc({
      'observationalMemory/status': () => ({ text: 'STATUS' }),
      'observationalMemory/logs': () => ({ enabled: false, text: '' }),
    })
    const controller = new OmMemoryController(rpc, 'session-1')
    await controller.refresh()
    const state = controller.getSnapshot()
    expect(state.phase).toBe('ready')
    expect(state.statusText).toBe('STATUS')
    expect(state.error).toContain('unknown endpoint observationalMemory/view')
    expect(state.failedAction).toBe('refresh')
  })

  it('switches the view mode and refetches only the view section', async () => {
    const rpc = fakeRpc({
      'observationalMemory/view': (request) => ({ text: `VIEW:${String(request.mode)}` }),
    })
    const controller = new OmMemoryController(rpc, 'session-1')
    await controller.setViewMode('full')
    expect(controller.getSnapshot().phase).toBe('ready')
    expect(controller.getSnapshot().viewMode).toBe('full')
    expect(controller.getSnapshot().viewText).toBe('VIEW:full')
    expect(rpc.calls).toEqual(['observationalMemory/view'])
  })

  it('leaves the loading phase when a mode switch supersedes the initial refresh', async () => {
    let releaseInitial!: () => void
    const initialGate = new Promise<void>((resolve) => { releaseInitial = resolve })
    const rpc: ConnectionRpcLike = {
      async call(_channel, endpoint, payload) {
        const request = (payload as { args: { request: Record<string, unknown> } }).args.request
        if (endpoint === 'observationalMemory/view' && request.mode === 'full') {
          return { ok: true, value: { text: 'VIEW:full' } }
        }
        await initialGate
        return {
          ok: true,
          value: endpoint === 'observationalMemory/logs'
            ? { enabled: true, text: 'LOGS:initial' }
            : { text: `INITIAL:${endpoint}` },
        }
      },
    }
    const controller = new OmMemoryController(rpc, 'session-1')
    const initialRefresh = controller.refresh()
    await controller.setViewMode('full')

    expect(controller.getSnapshot()).toMatchObject({
      phase: 'ready',
      viewMode: 'full',
      viewText: 'VIEW:full',
      refreshing: false,
    })
    releaseInitial()
    await initialRefresh
    // The superseded refresh must not overwrite the newer view or re-open
    // the loading/refreshing state after its late response arrives.
    expect(controller.getSnapshot()).toMatchObject({
      phase: 'ready',
      viewMode: 'full',
      viewText: 'VIEW:full',
      refreshing: false,
    })
  })

  it('keeps the previous mode label over its content until the new scope lands', async () => {
    // A mode flip shown above the previous scope's text would misrepresent
    // the scope; the label only flips once its own content arrives.
    let resolveView: ((value: unknown) => void) | undefined
    const rpc = fakeRpc({
      'observationalMemory/view': () => new Promise((resolve) => {
        resolveView = resolve
      }),
    })
    const controller = new OmMemoryController(rpc, 'session-1')
    const switching = controller.setViewMode('full')
    expect(controller.getSnapshot().viewMode).toBe('visible')
    expect(controller.getSnapshot().refreshing).toBe(true)
    resolveView?.({ text: 'VIEW:full' })
    await switching
    expect(controller.getSnapshot().viewMode).toBe('full')
    expect(controller.getSnapshot().viewText).toBe('VIEW:full')
  })

  it('runs a manual consolidation on the host, then re-pulls the reports', async () => {
    const rpc = fakeRpc({
      'observationalMemory/run': () => ({ ran: true }),
      'observationalMemory/status': () => ({ text: 'STATUS' }),
      'observationalMemory/view': () => ({ text: 'VIEW' }),
      'observationalMemory/logs': () => ({ enabled: false, text: '' }),
    })
    const controller = new OmMemoryController(rpc, 'session-1')
    await controller.run()
    const state = controller.getSnapshot()
    expect(state.running).toBe(false)
    expect(state.error).toBeUndefined()
    expect(state.statusText).toBe('STATUS')
    expect(rpc.calls).toEqual([
      'observationalMemory/run',
      'observationalMemory/status',
      'observationalMemory/view',
      'observationalMemory/logs',
    ])
  })

  it('refreshes committed reports and surfaces a terminal worker failure', async () => {
    const rpc = fakeRpc({
      'observationalMemory/run': () => ({
        ran: true,
        succeeded: false,
        error: 'worker stream ended with finish kind "error" [AUTH]: bad key',
      }),
      'observationalMemory/status': () => ({ text: 'STATUS WITH AUTH ERROR' }),
      'observationalMemory/view': () => ({ text: 'COMMITTED CHUNKS' }),
      'observationalMemory/logs': () => ({ enabled: false, text: '' }),
    })
    const controller = new OmMemoryController(rpc, 'session-1')
    await controller.run()
    expect(controller.getSnapshot()).toMatchObject({
      running: false,
      statusText: 'STATUS WITH AUTH ERROR',
      viewText: 'COMMITTED CHUNKS',
      error: 'worker stream ended with finish kind "error" [AUTH]: bad key',
      failedAction: 'run',
    })
    expect(rpc.calls).toEqual([
      'observationalMemory/run',
      'observationalMemory/status',
      'observationalMemory/view',
      'observationalMemory/logs',
    ])
  })

  it('reports a host-declined run without refreshing as though it succeeded', async () => {
    const rpc = fakeRpc({ 'observationalMemory/run': () => ({ ran: false }) })
    const controller = new OmMemoryController(rpc, 'session-1')
    await controller.run()
    expect(controller.getSnapshot().running).toBe(false)
    expect(controller.getSnapshot().error).toBe(MEMORY_RUN_SKIPPED)
    expect(controller.getSnapshot().failedAction).toBe('run')
    expect(rpc.calls).toEqual(['observationalMemory/run'])
  })

  it('flags the run as in flight until the host settles', async () => {
    let release: (value: unknown) => void = () => {}
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const rpc: ConnectionRpcLike = {
      async call(_channel, endpoint) {
        if (endpoint === 'observationalMemory/run') return (await gate) as never
        return { ok: true, value: { text: '', enabled: false } }
      },
    }
    const controller = new OmMemoryController(rpc, 'session-1')
    const pending = controller.run()
    expect(controller.getSnapshot().running).toBe(true)
    release({ ok: true, value: { ran: true } })
    await pending
    expect(controller.getSnapshot().running).toBe(false)
  })

  it('surfaces a failed run and keeps showing the previous reports', async () => {
    const rpc: ConnectionRpcLike = {
      async call(_channel, endpoint) {
        if (endpoint === 'observationalMemory/run') {
          return { ok: false, error: { code: 'test/boom', message: 'run exploded' } }
        }
        return { ok: true, value: { text: `fresh:${endpoint}`, enabled: false } }
      },
    }
    const controller = new OmMemoryController(rpc, 'session-1')
    await controller.run()
    const state = controller.getSnapshot()
    expect(state.running).toBe(false)
    expect(state.error).toBe('run exploded')
    expect(state.failedAction).toBe('run')
    expect(state.statusText).toBe('fresh:observationalMemory/status')
  })

  it('clears the running flag when a refresh interleaves the run', async () => {
    let releaseRun: (value: unknown) => void = () => {}
    const runGate = new Promise((resolve) => {
      releaseRun = resolve
    })
    const rpc: ConnectionRpcLike = {
      async call(_channel, endpoint) {
        if (endpoint === 'observationalMemory/run') return (await runGate) as never
        return { ok: true, value: { text: `fresh:${endpoint}`, enabled: false } }
      },
    }
    const controller = new OmMemoryController(rpc, 'session-1')
    const run = controller.run()
    const refresh = controller.refresh()
    releaseRun({ ok: true, value: { ran: true } })
    await Promise.all([run, refresh])
    // Regression: the refresh bumped the request generation mid-run; the
    // run's flag flip must not be generation-guarded, or it never fires.
    expect(controller.getSnapshot().running).toBe(false)
    expect(controller.getSnapshot().viewText).toBe('fresh:observationalMemory/view')
  })

  it('drops a stale response issued before a newer refresh', async () => {
    let release: (value: unknown) => void = () => {}
    const gate = new Promise((resolve) => {
      release = resolve
    })
    let calls = 0
    const rpc: ConnectionRpcLike = {
      async call(_channel, endpoint) {
        calls += 1
        if (endpoint === 'observationalMemory/view' && calls === 1) {
          return { ok: true, value: (await gate) as never }
        }
        return { ok: true, value: { text: `fresh:${endpoint}`, enabled: false } }
      },
    }
    const controller = new OmMemoryController(rpc, 'session-1')
    const stale = controller.refresh()
    const second = controller.refresh()
    release({ text: 'STALE' })
    await Promise.all([stale, second])
    expect(controller.getSnapshot().viewText).toBe('fresh:observationalMemory/view')
  })
})
