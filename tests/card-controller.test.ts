import { describe, expect, it } from 'vitest'
import {
  CARD_FIELDS,
  OmCardController,
  parseModelCatalog,
  type CatalogRpcLike,
  type SettingsScopeLike,
} from '../src/client/controller.ts'

/** In-memory settings scope mirroring the client contract's semantics. */
function fakeScope(initial: { value?: Record<string, unknown>; user?: Record<string, unknown>; base?: Record<string, unknown> }) {
  let user: Record<string, unknown> = { ...(initial.user ?? {}) }
  const listeners = new Set<() => void>()
  const scope: SettingsScopeLike = {
    getSnapshot: () => ({
      status: 'ready',
      // Resolved value: schema defaults under the user layer (key presence).
      value: { observeAfterTokens: 10_000, showWorkerNotifications: true, passive: false, ...(initial.value ?? {}), ...user },
      base: initial.base ?? {},
      user,
      revision: 1,
      writable: true,
    }),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set: async (field, value) => {
      user = { ...user, [field]: value }
      for (const listener of [...listeners]) listener()
    },
    unset: async (field) => {
      const next = { ...user }
      delete next[field]
      user = next
      for (const listener of [...listeners]) listener()
    },
  }
  return scope
}

function makeController(scope: SettingsScopeLike) {
  const controller = new OmCardController(scope, CARD_FIELDS)
  const face = controller.inject()
  return { controller, face, state: () => face.hooks.omCard.getSnapshot() }
}

describe('OmCardController save failure paths', () => {
  it('keeps drafts and flags the failure when the write rejects', async () => {
    const scope = fakeScope({})
    const failing: SettingsScopeLike = {
      ...scope,
      set: async () => {
        throw new Error('profile storage is read-only')
      },
    }
    const { face, state } = makeController(failing)
    face.edit('observeAfterTokens', '5000')
    face.save()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(state().failed).toBe(true)
    expect(state().saving).toBe(false)
    expect(state().dirty).toBe(true) // drafts kept for correction
    expect(state().fields.observeAfterTokens.text).toBe('5000')
  })

  it('flags the failure when the user layer silently refuses the write', async () => {
    const scope = fakeScope({})
    const silent: SettingsScopeLike = {
      ...scope,
      set: async () => {}, // resolves but never lands
    }
    const { face, state } = makeController(silent)
    face.edit('observeAfterTokens', '5000')
    face.save()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(state().failed).toBe(true)
    expect(state().dirty).toBe(true)
  })

  it('uses one revision-fenced atomic mutation when the Host supports it', async () => {
    const base = fakeScope({})
    const batches: unknown[] = []
    let individualWrites = 0
    const scope: SettingsScopeLike = {
      ...base,
      set: async () => { individualWrites++ },
      mutate: async (ops, revision) => {
        batches.push({ ops, revision })
        for (const op of ops) {
          if (op.op === 'set') await base.set(op.path[0], op.value)
          else await base.unset(op.path[0])
        }
        return true
      },
    }
    const { face, state } = makeController(scope)
    face.edit('observeAfterTokens', '5000')
    face.edit('passive', 'true')
    face.save()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(individualWrites).toBe(0)
    expect(batches).toEqual([{
      ops: [
        { op: 'set', path: ['observeAfterTokens'], value: 5000 },
        { op: 'set', path: ['passive'], value: true },
      ],
      revision: 1,
    }])
    expect(state().failed).toBe(false)
    expect(state().partial).toBe(false)
  })

  it('reports a partial legacy commit instead of presenting the whole batch as refused', async () => {
    const base = fakeScope({})
    const scope: SettingsScopeLike = {
      ...base,
      set: async (field, value) => {
        if (field === 'passive') throw new Error('second field refused')
        return base.set(field, value)
      },
    }
    const { face, state } = makeController(scope)
    face.edit('observeAfterTokens', '5000')
    face.edit('passive', 'true')
    face.save()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(state().failed).toBe(true)
    expect(state().partial).toBe(true)
    expect(base.getSnapshot().user).toMatchObject({ observeAfterTokens: 5000 })
  })

  it('attempts no writes on a read-only scope', async () => {
    let writes = 0
    const scope = fakeScope({})
    const readOnly: SettingsScopeLike = {
      ...scope,
      getSnapshot: () => ({ ...scope.getSnapshot(), writable: false }),
      set: async () => {
        writes += 1
      },
      unset: async () => {
        writes += 1
      },
    }
    const { face, state } = makeController(readOnly)
    face.edit('observeAfterTokens', '5000')
    face.save()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(writes).toBe(0)
    expect(state().dirty).toBe(true)
    expect(state().failed).toBe(false)
  })

  it('recovers on a later save after a rejected write', async () => {
    let failWrites = true
    const scope = fakeScope({})
    const flaky: SettingsScopeLike = {
      ...scope,
      set: async (field, value) => {
        if (failWrites) throw new Error('transient storage failure')
        return scope.set(field, value)
      },
    }
    const { face, state } = makeController(flaky)
    face.edit('observeAfterTokens', '5000')
    face.save()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(state().failed).toBe(true)
    failWrites = false
    face.save()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(state().failed).toBe(false)
    expect(state().dirty).toBe(false)
    expect((scope.getSnapshot().user as Record<string, unknown>).observeAfterTokens).toBe(5000)
  })
})

describe('OmCardController', () => {
  it('keeps drafts when switching common/model scopes and saves a complete sparse override', async () => {
    const scope = fakeScope({
      value: { reflectAfterTokens: 30_000 },
      user: { thresholdOverrides: { 'other/model': { reflectAfterTokens: 70_000 } } },
    })
    const { face, state } = makeController(scope)
    face.edit('observeAfterTokens', '5000')
    face.selectThresholdScope('openai/openai/gpt-5')
    expect(state().thresholdScope).toBe('openai/openai/gpt-5')
    expect(state().fields.observeAfterTokens.text).toBe('10000')
    expect(state().fields.observeAfterTokens.overridden).toBe(false)
    face.edit('observeAfterTokens', '200')
    face.selectThresholdScope('')
    expect(state().fields.observeAfterTokens.text).toBe('5000')
    face.selectThresholdScope('openai/openai/gpt-5')
    expect(state().fields.observeAfterTokens.text).toBe('200')
    face.save()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(state().failed).toBe(false)
    expect(scope.getSnapshot().user).toEqual({
      observeAfterTokens: 5000,
      thresholdOverrides: {
        'other/model': { reflectAfterTokens: 70_000 },
        'openai/openai/gpt-5': { observeAfterTokens: 200 },
      },
    })
  })

  it('compares model overrides with common drafts saved in the same batch', async () => {
    const scope = fakeScope({})
    const { face, state } = makeController(scope)
    face.edit('observeAfterTokens', '200')
    face.selectThresholdScope('p/m')
    face.edit('observeAfterTokens', '200')
    expect(state().fields.observeAfterTokens.overridden).toBe(true)
    face.save()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(state().failed).toBe(false)
    expect(state().dirty).toBe(false)
    expect(scope.getSnapshot().user).toEqual({ observeAfterTokens: 200 })
  })

  it('clears an inherited model hidden invalid draft when the common mode changes', async () => {
    const scope = fakeScope({})
    const { face, state } = makeController(scope)
    face.edit('compactAfterTokensMode', 'ratio')
    face.selectThresholdScope('p/m')
    face.edit('compactAfterTokensRatio', 'not-a-number')
    expect(state().invalid).toBe(true)
    face.selectThresholdScope('')
    face.edit('compactAfterTokensMode', 'calibrated')
    expect(state().invalid).toBe(false)
    face.save()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(scope.getSnapshot().user).toEqual({ compactAfterTokensMode: 'calibrated' })
    expect(state().dirty).toBe(false)
  })

  it('treats a reset model mode as inherited when clearing hidden invalid drafts', async () => {
    const scope = fakeScope({
      user: { compactAfterTokensMode: 'ratio', thresholdOverrides: { 'p/m': { compactAfterTokensMode: 'ratio' } } },
    })
    const { face, state } = makeController(scope)
    face.selectThresholdScope('p/m')
    face.resetField('compactAfterTokensMode')
    face.edit('compactAfterTokensRatio', 'not-a-number')
    expect(state().invalid).toBe(true)
    face.selectThresholdScope('')
    face.edit('compactAfterTokensMode', 'calibrated')
    expect(state().invalid).toBe(false)
    face.save()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(scope.getSnapshot().user).toEqual({ compactAfterTokensMode: 'calibrated', thresholdOverrides: {} })
    expect(state().dirty).toBe(false)
  })

  it('does not clear a model hidden draft protected by its own staged mode', async () => {
    const scope = fakeScope({})
    const { face, state } = makeController(scope)
    face.selectThresholdScope('p/m')
    face.edit('compactAfterTokensMode', 'ratio')
    face.edit('compactAfterTokensRatio', '0.5')
    face.selectThresholdScope('')
    face.edit('compactAfterTokensMode', 'ratio')
    face.selectThresholdScope('p/m')
    expect(state().fields.compactAfterTokensRatio.text).toBe('0.5')
    expect(state().invalid).toBe(false)
  })

  it('does not keep a redundant model override already inherited from a saved common value', async () => {
    const scope = fakeScope({ user: { observeAfterTokens: 200, thresholdOverrides: { 'p/m': { observeAfterTokens: 200 } } } })
    const { face, state } = makeController(scope)
    face.edit('observeAfterTokens', '300')
    face.selectThresholdScope('p/m')
    expect(state().fields.observeAfterTokens.text).toBe('200')
    expect(state().fields.observeAfterTokens.overridden).toBe(true)
    face.save()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(scope.getSnapshot().user).toEqual({ observeAfterTokens: 300, thresholdOverrides: { 'p/m': { observeAfterTokens: 200 } } })
  })

  it('uses a common compaction mode draft when deciding which model field to save', async () => {
    const scope = fakeScope({ user: { compactAfterTokensMode: 'calibrated' } })
    const { face, state } = makeController(scope)
    face.edit('compactAfterTokensMode', 'ratio')
    face.selectThresholdScope('p/m')
    face.edit('compactAfterTokensRatio', '0.5')
    face.save()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(state().failed).toBe(false)
    expect(scope.getSnapshot().user).toEqual({
      compactAfterTokensMode: 'ratio',
      thresholdOverrides: { 'p/m': { compactAfterTokensRatio: 0.5 } },
    })
  })

  it('removes only the selected model field when falling back to its common value', async () => {
    const scope = fakeScope({
      user: {
        observeAfterTokens: 7000,
        thresholdOverrides: { 'p/m': { observeAfterTokens: 200, reflectAfterTokens: 400 } },
      },
    })
    const { face, state } = makeController(scope)
    face.selectThresholdScope('p/m')
    face.resetField('observeAfterTokens')
    expect(state().fields.observeAfterTokens.text).toBe('7000')
    expect(state().fields.observeAfterTokens.overridden).toBe(false)
    face.save()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(scope.getSnapshot().user).toEqual({
      observeAfterTokens: 7000,
      thresholdOverrides: { 'p/m': { reflectAfterTokens: 400 } },
    })
  })

  it('uses each model scope mode to discard its hidden threshold draft', async () => {
    const scope = fakeScope({ user: { compactAfterTokensMode: 'calibrated' } })
    const { face, state } = makeController(scope)
    face.selectThresholdScope('p/m')
    face.edit('compactAfterTokensMode', 'ratio')
    face.edit('compactAfterTokens', '1')
    face.edit('compactAfterTokensRatio', '0.5')
    face.selectThresholdScope('')
    expect(state().fields.compactAfterTokensMode.text).toBe('calibrated')
    face.save()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(state().failed).toBe(false)
    expect(scope.getSnapshot().user).toEqual({
      compactAfterTokensMode: 'calibrated',
      thresholdOverrides: { 'p/m': { compactAfterTokensMode: 'ratio', compactAfterTokensRatio: 0.5 } },
    })
  })

  it('stages edits and reports dirtiness without writing', async () => {
    const { face, state } = makeController(fakeScope({}))
    expect(state().dirty).toBe(false)
    face.edit('observeAfterTokens', '5000')
    expect(state().dirty).toBe(true)
    expect(state().fields.observeAfterTokens.text).toBe('5000')
    expect(state().fields.observeAfterTokens.overridden).toBe(true)
  })

  it('marks invalid numeric drafts and blocks the save', async () => {
    const { face, state } = makeController(fakeScope({}))
    face.edit('observeAfterTokens', 'abc')
    expect(state().fields.observeAfterTokens.invalid).toBe(true)
    expect(state().invalid).toBe(true)
    face.save()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(state().dirty).toBe(true) // still staged — nothing was written
  })

  it('shows request defaults and converts legacy timing values for editing', () => {
    const defaults = makeController(fakeScope({}))
    expect(defaults.state().fields.modelRequestTimeoutSeconds.text).toBe('30')
    expect(defaults.state().fields.modelRequestMaxRetries.text).toBe('5')
    expect(defaults.state().fields.modelRequestRetryBaseDelayMs.text).toBe('500')
    expect(defaults.state().fields.modelRequestRetryMaxDelayMs.text).toBe('10000')
    expect(defaults.state().fields.modelRequestRetryJitterRatio.text).toBe('0.1')

    const legacy = makeController(fakeScope({
      value: { workerTimeoutMs: 45_000, consolidationRetryMaxAttempts: 2 },
    }))
    expect(legacy.state().fields.modelRequestTimeoutSeconds.text).toBe('45')
    expect(legacy.state().fields.modelRequestMaxRetries.text).toBe('2')
  })

  it('migrates legacy user fields on save and removes them on reset', async () => {
    const scope = fakeScope({
      user: { workerTimeoutMs: 45_000, consolidationRetryMaxAttempts: 2 },
    })
    const { face } = makeController(scope)
    face.edit('modelRequestTimeoutSeconds', '45')
    face.edit('modelRequestMaxRetries', '2')
    face.save()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(scope.getSnapshot().user).toEqual({
      modelRequestTimeoutSeconds: 45,
      modelRequestMaxRetries: 2,
    })

    face.resetField('modelRequestTimeoutSeconds')
    face.resetField('modelRequestMaxRetries')
    face.save()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(scope.getSnapshot().user).toEqual({})
  })

  it('keeps the legacy value when a non-atomic migration write is refused', async () => {
    const base = fakeScope({ user: { workerTimeoutMs: 45_000 } })
    const scope: SettingsScopeLike = {
      ...base,
      set: async (field, value) => {
        if (field === 'modelRequestTimeoutSeconds') throw new Error('modern field refused')
        return base.set(field, value)
      },
    }
    const { face, state } = makeController(scope)
    face.edit('modelRequestTimeoutSeconds', '45')
    face.save()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(scope.getSnapshot().user).toEqual({ workerTimeoutMs: 45_000 })
    expect(state().failed).toBe(true)
  })

  it('keeps the modern value authoritative when legacy cleanup fails', async () => {
    const base = fakeScope({ user: { workerTimeoutMs: 45_000 } })
    const scope: SettingsScopeLike = {
      ...base,
      unset: async (field) => {
        if (field === 'workerTimeoutMs') throw new Error('legacy field is read-only')
        return base.unset(field)
      },
    }
    const { face, state } = makeController(scope)
    face.edit('modelRequestTimeoutSeconds', '45')
    face.save()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(scope.getSnapshot().user).toEqual({
      workerTimeoutMs: 45_000,
      modelRequestTimeoutSeconds: 45,
    })
    expect(state().fields.modelRequestTimeoutSeconds.text).toBe('45')
    expect(state().failed).toBe(true)
  })

  it('rejects invalid model-request timing and retry drafts before any Host write', async () => {
    const scope = fakeScope({})
    const { face, state } = makeController(scope)
    face.edit('modelRequestTimeoutSeconds', '0')
    face.edit('modelRequestMaxRetries', '-1')
    face.edit('modelRequestTimeoutSeconds', '2147483.648')
    expect(state().fields.modelRequestTimeoutSeconds.invalid).toBe(true)
    expect(state().fields.modelRequestMaxRetries.invalid).toBe(true)
    face.save()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(scope.getSnapshot().user).toEqual({})
  })

  it('saves retry backoff and jitter independently of model threshold scopes', async () => {
    const scope = fakeScope({})
    const { face, state } = makeController(scope)
    face.selectThresholdScope('p/m')
    face.edit('modelRequestRetryBaseDelayMs', '100')
    face.edit('modelRequestRetryMaxDelayMs', '5000')
    face.edit('modelRequestRetryJitterRatio', '0')
    expect(state().invalid).toBe(false)
    expect(state().fields.observeAfterTokens.text).toBe('10000')
    face.edit('modelRequestRetryJitterRatio', '1.1')
    expect(state().invalid).toBe(true)
    face.edit('modelRequestRetryJitterRatio', '0')
    face.save()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(scope.getSnapshot().user).toEqual({
      modelRequestRetryBaseDelayMs: 100,
      modelRequestRetryMaxDelayMs: 5000,
      modelRequestRetryJitterRatio: 0,
    })
    expect(scope.getSnapshot().user).not.toHaveProperty('thresholdOverrides')
  })

  it('rejects fractional integer fields before any Host write but allows ratios', async () => {
    const scope = fakeScope({})
    const { face, state } = makeController(scope)
    face.edit('observeAfterTokens', '1.5')
    expect(state().fields.observeAfterTokens.invalid).toBe(true)
    expect(state().invalid).toBe(true)
    face.edit('compactAfterTokensRatio', '0.5')
    expect(state().fields.compactAfterTokensRatio.invalid).toBe(false)
    face.save()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(scope.getSnapshot().user).toEqual({})
  })

  it('writes staged values on save and clears staging after acceptance', async () => {
    const scope = fakeScope({})
    const { face, state } = makeController(scope)
    face.edit('observeAfterTokens', '5000')
    face.edit('passive', 'true')
    face.edit('modelRequestTimeoutSeconds', '45')
    face.edit('modelRequestMaxRetries', '0')
    face.save()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(state().dirty).toBe(false)
    expect(state().failed).toBe(false)
    expect(scope.getSnapshot().user as Record<string, unknown>).toMatchObject({
      observeAfterTokens: 5000,
      passive: true,
      modelRequestTimeoutSeconds: 45,
      modelRequestMaxRetries: 0,
    })
  })

  it('converges when every staged draft is a no-op', async () => {
    // Retyping the effective value (or resetting a non-overridden field)
    // stages a draft that produces zero writes; the save must still clear
    // the staging instead of leaving the dirty badge up forever.
    const scope = fakeScope({ user: { observeAfterTokens: 5000 } })
    const { face, state } = makeController(scope)
    face.edit('observeAfterTokens', '5000')
    expect(state().dirty).toBe(true)
    face.save()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(state().dirty).toBe(false)
    expect(state().failed).toBe(false)
    expect((scope.getSnapshot().user as Record<string, unknown>).observeAfterTokens).toBe(5000)
  })

  it('writes the model override as one object and clears it when blanked', async () => {
    const scope = fakeScope({})
    const { face, state } = makeController(scope)
    face.edit('model.provider', 'openrouter')
    face.edit('model.id', 'google/gemma-4-31b-it')
    face.edit('model.reasoningEffort', 'low')
    face.save()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect((scope.getSnapshot().user as Record<string, unknown>).model).toEqual({
      provider: 'openrouter',
      id: 'google/gemma-4-31b-it',
      reasoningEffort: 'low',
    })

    face.edit('model.provider', '')
    face.edit('model.id', '')
    face.save()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect((scope.getSnapshot().user as Record<string, unknown>).model).toBeUndefined()
  })

  it('accepts a saved model route even when the Host reorders its keys', async () => {
    const base = fakeScope({})
    const scope: SettingsScopeLike = {
      ...base,
      set: async (field, value) => {
        if (field === 'model' && value && typeof value === 'object') {
          const model = value as { provider: string; id: string; reasoningEffort?: string }
          return base.set(field, {
            reasoningEffort: model.reasoningEffort,
            id: model.id,
            provider: model.provider,
          })
        }
        return base.set(field, value)
      },
    }
    const { face, state } = makeController(scope)
    face.edit('model.provider', 'openai')
    face.edit('model.id', 'gpt-5')
    face.edit('model.reasoningEffort', 'high')
    face.save()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(state().failed).toBe(false)
    expect(state().dirty).toBe(false)
    expect(scope.getSnapshot().user).toEqual({
      model: { reasoningEffort: 'high', id: 'gpt-5', provider: 'openai' },
    })
  })

  it('reset stages a clear that removes the user-layer override', async () => {
    const scope = fakeScope({ user: { observeAfterTokens: 5000 } })
    const { face, state } = makeController(scope)
    expect(state().fields.observeAfterTokens.text).toBe('5000')
    expect(state().fields.observeAfterTokens.overridden).toBe(true)
    face.resetField('observeAfterTokens')
    face.save()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect((scope.getSnapshot().user as Record<string, unknown>).observeAfterTokens).toBeUndefined()
    // Effective value falls back to the resolved default.
    expect(state().fields.observeAfterTokens.text).toBe('10000')
  })

  it('discard drops staged edits', () => {
    const { face, state } = makeController(fakeScope({}))
    face.edit('observeAfterTokens', '5000')
    face.discard()
    expect(state().dirty).toBe(false)
    expect(state().fields.observeAfterTokens.text).toBe('10000')
  })

  it('drops the staged draft of the threshold field a mode switch hides', async () => {
    const scope = fakeScope({ value: { compactAfterTokensMode: 'calibrated' } })
    const { face, state } = makeController(scope)
    face.edit('compactAfterTokens', '5000')
    expect(state().dirty).toBe(true)
    face.edit('compactAfterTokensMode', 'ratio')
    // The calibrated draft is gone; only the mode edit remains staged.
    expect(state().fields.compactAfterTokens.text).toBe('')
    face.save()
    await new Promise((resolve) => setTimeout(resolve, 10))
    const user = scope.getSnapshot().user as Record<string, unknown>
    expect(user.compactAfterTokensMode).toBe('ratio')
    expect(user.compactAfterTokens).toBeUndefined()
  })

  it('drops a hidden invalid threshold draft when resetting the mode', async () => {
    const scope = fakeScope({ user: { compactAfterTokensMode: 'ratio' } })
    const { face, state } = makeController(scope)
    face.edit('compactAfterTokensRatio', 'not-a-number')
    expect(state().invalid).toBe(true)

    face.resetField('compactAfterTokensMode')
    expect(state().invalid).toBe(false)
    expect(state().fields.compactAfterTokensRatio.text).toBe('')
    face.save()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(state().failed).toBe(false)
    expect(state().dirty).toBe(false)
    expect(scope.getSnapshot().user).toEqual({})
  })

  it('never writes a staged draft of the threshold field the current mode hides', async () => {
    // Calibrated mode is in effect; a compactAfterTokensRatio draft staged
    // against it (e.g. pasted state) must not be written.
    const scope = fakeScope({ value: { compactAfterTokensMode: 'calibrated' } })
    const { face, state } = makeController(scope)
    face.edit('compactAfterTokensRatio', '0.5')
    face.save()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect((scope.getSnapshot().user as Record<string, unknown>).compactAfterTokensRatio).toBeUndefined()
  })

  it('blanks the downstream model drafts when the provider changes', () => {
    const { face, state } = makeController(fakeScope({}))
    face.edit('model.provider', 'openai')
    face.edit('model.id', 'gpt-5')
    face.edit('model.reasoningEffort', 'high')
    face.edit('model.provider', 'deepseek-official')
    expect(state().fields['model.provider'].text).toBe('deepseek-official')
    expect(state().fields['model.id'].text).toBe('')
    expect(state().fields['model.reasoningEffort'].text).toBe('')
  })

  it('blanks the reasoning-effort draft when the model changes', () => {
    const { face, state } = makeController(fakeScope({}))
    face.edit('model.provider', 'deepseek-official')
    face.edit('model.id', 'deepseek-v4-flash')
    face.edit('model.reasoningEffort', 'max')
    face.edit('model.id', 'deepseek-v4-pro')
    expect(state().fields['model.reasoningEffort'].text).toBe('')
  })

  it('clears the model override when the provider is blanked', async () => {
    const scope = fakeScope({ user: { model: { provider: 'openai', id: 'gpt-5', reasoningEffort: 'high' } } })
    const { face, state } = makeController(scope)
    expect(state().fields['model.provider'].text).toBe('openai')
    face.edit('model.provider', '')
    expect(state().fields['model.id'].text).toBe('')
    face.save()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect((scope.getSnapshot().user as Record<string, unknown>).model).toBeUndefined()
  })
})

const CATALOG = {
  default: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
  routableProviders: ['deepseek-official'],
  groups: [
    {
      id: 'deepseek-official',
      name: 'DeepSeek',
      models: [
        {
          id: 'deepseek-v4-flash',
          name: 'DeepSeek-V4-Flash',
          reasoning: {
            efforts: [
              { id: 'off', name: 'Off' },
              { id: 'high', name: 'High' },
              { id: 'max', name: 'Max' },
            ],
            defaultEffort: 'high',
          },
        },
        { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
      ],
    },
    { id: 'openai', name: 'OpenAI', models: [{ id: 'gpt-5', name: 'GPT-5' }] },
  ],
  failures: [],
}

function fakeCatalogRpc(result: { ok: boolean }): CatalogRpcLike & { calls: number } {
  const rpc = {
    calls: 0,
    call: (() => {
      rpc.calls += 1
      return Promise.resolve(
        result.ok
          ? { ok: true as const, value: CATALOG }
          : { ok: false as const, error: { code: 'unavailable', message: 'boom' } },
      )
    }) as CatalogRpcLike['call'],
  }
  return rpc
}

describe('OmCardController model catalog', () => {
  it('loads the catalog through models/catalog and exposes the groups', async () => {
    const rpc = fakeCatalogRpc({ ok: true })
    const { face, state } = makeControllerWithRpc(fakeScope({}), rpc)
    expect(state().catalogStatus).toBe('loading')
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(rpc.calls).toBe(1)
    expect(state().catalogStatus).toBe('ready')
    expect(state().catalog.map((group) => group.id)).toEqual(['deepseek-official', 'openai'])
    const deepseek = state().catalog[0]
    expect(deepseek.models.map((model) => model.id)).toEqual(['deepseek-v4-flash', 'deepseek-v4-pro'])
    expect(deepseek.models[0].reasoning?.efforts.map((effort) => effort.id)).toEqual(['off', 'high', 'max'])
    expect(face.hooks.omCard.getSnapshot().catalogStatus).toBe('ready')
  })

  it('reports an error and recovers on retry', async () => {
    const rpc = fakeCatalogRpc({ ok: false })
    const { face, state } = makeControllerWithRpc(fakeScope({}), rpc)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(state().catalogStatus).toBe('error')
    face.retryCatalog()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(rpc.calls).toBe(2)
    expect(state().catalogStatus).toBe('error')
  })

  it('surfaces a transport-level RPC throw as error instead of freezing at loading', async () => {
    // The RPC caller throws on transport failure; a frozen 'loading' status
    // would make retryCatalog() a permanent no-op (the regression).
    const rpc: CatalogRpcLike & { calls: number } = {
      calls: 0,
      call: (() => {
        rpc.calls += 1
        return Promise.reject(new Error('connection lost'))
      }) as CatalogRpcLike['call'],
    }
    const { face, state } = makeControllerWithRpc(fakeScope({}), rpc)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(state().catalogStatus).toBe('error')
    face.retryCatalog()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(rpc.calls).toBe(2)
    expect(state().catalogStatus).toBe('error')
  })
})

function makeControllerWithRpc(scope: SettingsScopeLike, rpc: CatalogRpcLike) {
  const controller = new OmCardController(scope, CARD_FIELDS, rpc)
  const face = controller.inject()
  return { controller, face, state: () => face.hooks.omCard.getSnapshot() }
}

describe('parseModelCatalog', () => {
  it('drops malformed entries and fills display-name fallbacks', () => {
    const parsed = parseModelCatalog({
      groups: [
        null,
        { id: '', name: 'x', models: [] },
        {
          id: 'p1',
          models: [
            'nope',
            { id: 'm1' },
            { id: 'm2', name: '', reasoning: { efforts: [{ id: 'low' }, { name: 'x' }, null] } },
          ],
        },
      ],
    })
    expect(parsed).toEqual([
      {
        id: 'p1',
        name: 'p1',
        models: [
          { id: 'm1', name: 'm1' },
          { id: 'm2', name: 'm2', reasoning: { efforts: [{ id: 'low', name: 'low' }] } },
        ],
      },
    ])
  })

  it('returns an empty catalog for non-catalog values', () => {
    expect(parseModelCatalog(undefined)).toEqual([])
    expect(parseModelCatalog({})).toEqual([])
    expect(parseModelCatalog({ groups: 'nope' })).toEqual([])
  })
})

describe('adaptConfigForm (DSH ≥0.1.7 configuration forms)', () => {
  it('projects snapshots and drops the write-acceptance boolean', async () => {
    const { adaptConfigForm } = await import('../src/client/controller.ts')
    const listeners = new Set<() => void>()
    let accepted: unknown[] = []
    const form = {
      getSnapshot: () => ({
        status: 'ready' as const,
        value: { passive: false },
        base: {},
        user: {},
        revision: 7,
        writable: true,
        mode: 'host' as const,
      }),
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      set: async (field: string, value: unknown) => {
        accepted = [field, value]
        return true
      },
      unset: async (field: string) => {
        accepted = [field]
        return false
      },
    }
    const scope = adaptConfigForm(form)
    expect(scope.getSnapshot().revision).toBe(7)
    expect(scope.getSnapshot().writable).toBe(true)
    await expect(scope.set('passive', true)).resolves.toBeUndefined()
    expect(accepted).toEqual(['passive', true])
    // A refused write still resolves; the Host state folds back via the mirror.
    await expect(scope.unset('passive')).resolves.toBeUndefined()
    expect(accepted).toEqual(['passive'])
  })
})

describe('resolveSettingsScope (configForms on DSH 0.4.0)', () => {
  it('binds through configForms.get(entryId)', async () => {
    const { resolveSettingsScope } = await import('../src/client/controller.ts')
    const form = {
      getSnapshot: () => ({ status: 'ready' as const, value: {}, base: {}, user: {}, revision: 1, writable: true }),
      subscribe: () => () => {},
      set: async () => true,
      unset: async () => true,
      mutate: async () => true,
    }
    const seen: string[] = []
    const scope = resolveSettingsScope((name) => {
      if (name !== 'configForms') return undefined
      return { get: (entryId: string) => { seen.push(entryId); return form } }
    }, 'observational-memory')
    expect(seen).toEqual(['observational-memory'])
    expect(scope).toBeDefined()
    expect(scope!.getSnapshot().revision).toBe(1)
  })

  it('never falls back to the removed legacy settingsScope service', async () => {
    const { resolveSettingsScope } = await import('../src/client/controller.ts')
    const legacy = fakeScope({})
    const scope = resolveSettingsScope(
      (name) => name === 'settingsScope' ? { bind: () => legacy } : undefined,
      'observational-memory',
    )
    expect(scope).toBeUndefined()
  })

  it('returns undefined when configForms is not mounted (no throw)', async () => {
    const { resolveSettingsScope } = await import('../src/client/controller.ts')
    expect(resolveSettingsScope(() => undefined, 'observational-memory')).toBeUndefined()
  })
})

describe('OmCardController disposal', () => {
  it('dispose() releases the scope subscription', async () => {
    const { OmCardController } = await import('../src/client/controller.ts')
    const scope = fakeScope({})
    const controller = new OmCardController(scope, CARD_FIELDS)
    controller.dispose()
    // A second dispose is safe, and no error surfaces from a post-dispose write.
    controller.dispose()
    await expect(scope.set('passive', true)).resolves.toBeUndefined()
  })

  it('invalidates in-flight catalog work and rejects retries after disposal', async () => {
    let release!: (value: unknown) => void
    const gate = new Promise((resolve) => { release = resolve })
    let calls = 0
    const rpc: CatalogRpcLike = {
      call: () => {
        calls += 1
        return gate as never
      },
    }
    const { controller, face } = makeControllerWithRpc(fakeScope({}), rpc)
    let publications = 0
    face.hooks.omCard.subscribe(() => { publications += 1 })
    controller.dispose()
    face.retryCatalog()
    expect(calls).toBe(1)

    release({ ok: true, value: CATALOG })
    await Promise.resolve()
    await Promise.resolve()
    expect(publications).toBe(0)
    expect(calls).toBe(1)
  })
})
