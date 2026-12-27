/**
 * Host-generation wiring of apply() on DSH 0.4.0: configuration lives in the
 * entry's volatile Config fields and the plugin claims the custom Plugins-page
 * card through `ctx.settings.configure({ auto: false })`.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import * as entry from '../src/index.ts'

const { apply } = entry

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'om-wiring-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

interface Wiring {
  configured: { presentation: { auto?: boolean }; owner: unknown }[]
  effects: { callback: () => unknown; description?: string }[]
}

/** Minimal apply()-shaped context; the settings service is supplied per case. */
function fakeCtx(settings: unknown): { ctx: Context; wiring: Wiring } {
  const wiring: Wiring = { configured: [], effects: [] }
  const fiber = { label: 'test-fiber' }
  const settingsCtx = {
    settings,
    fiber: { label: 'settings-inject-fiber' },
    effect: (callback: () => unknown, description?: string) => {
      wiring.effects.push({ callback, description })
      return () => {}
    },
  }
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    fiber,
    inject: (services: string[], callback: (child: unknown) => void) => {
      expect(services).toEqual(['settings'])
      callback(settingsCtx)
    },
    on: () => () => {},
    effect: () => () => {},
    get: () => undefined,
    tools: { register: () => {} },
    plugin: () => () => {},
  } as unknown as Context
  return { ctx, wiring }
}

describe('apply settings wiring (DSH 0.4.0)', () => {
  it('exports only the Loader-owned runtime entry values', () => {
    expect(Object.keys(entry).sort()).toEqual(['Config', 'apply', 'inject', 'name'])
  })

  it('claims the custom Plugins page through settings.configure({ auto: false })', () => {
    const calls: { presentation: { auto?: boolean }; owner: unknown }[] = []
    const { ctx, wiring } = fakeCtx({
      configure: (presentation: { auto?: boolean }, owner: unknown) => {
        calls.push({ presentation, owner })
        return () => {}
      },
    })
    const installSection = () => { throw new Error('legacy installSection must never be called') }
    ;(ctx as unknown as Record<string, unknown>).installSection = installSection
    expect(() => apply(ctx, { storageDir: dir })).not.toThrow()
    // The presentation claim is registered as an effect on the settings child context.
    expect(wiring.effects).toHaveLength(1)
    expect(calls).toHaveLength(0)
    wiring.effects[0]!.callback()
    expect(calls).toEqual([{ presentation: { auto: false }, owner: ctx.fiber }])
  })
})
