// @vitest-environment happy-dom
/**
 * Interaction tests for the settings card: real DOM mounting so the
 * mode-dependent threshold display and the provider → model → reasoning
 * effort cascade run through the controller, not a mocked projection.
 */
import { act } from 'react'
import { createElement, useSyncExternalStore } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { ObservationalMemoryCard } from '../src/client/card.tsx'
import css from '../src/client/card.module.css'
import {
  CARD_FIELDS,
  OmCardController,
  type CatalogRpcLike,
  type OmCardState,
  type SettingsScopeLike,
} from '../src/client/controller.ts'
import { en } from '../src/client/locales.ts'

declare global {
  // React 18 act environment flag.
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const t = (key: string): string => (en as Record<string, string>)[key] ?? key

function fakeScope(initial: { value?: Record<string, unknown>; user?: Record<string, unknown> }) {
  let user: Record<string, unknown> = { ...(initial.user ?? {}) }
  const listeners = new Set<() => void>()
  const scope: SettingsScopeLike = {
    getSnapshot: () => ({
      status: 'ready',
      value: { observeAfterTokens: 10_000, compactAfterTokens: 0, compactAfterTokensMode: 'calibrated', ...(initial.value ?? {}), ...user },
      base: {},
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

const CATALOG = {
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

const catalogRpc: CatalogRpcLike = {
  call: (channel, endpoint) =>
    Promise.resolve(
      endpoint === 'models/catalog'
        ? { ok: true as const, value: CATALOG }
        : { ok: false as const, error: { code: 'unknown', message: `unknown endpoint ${endpoint} on ${channel}` } },
    ),
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function mount(scope: SettingsScopeLike, initialThresholdScope?: string) {
  const controller = new OmCardController(scope, CARD_FIELDS, catalogRpc)
  const face = controller.inject()
  if (initialThresholdScope !== undefined) face.selectThresholdScope(initialThresholdScope)
  const useOmCard = <S,>(selector: (state: OmCardState) => S): S =>
    useSyncExternalStore(face.hooks.omCard.subscribe, () => selector(face.hooks.omCard.getSnapshot()))
  act(() => {
    root.render(
      createElement(ObservationalMemoryCard, {
        t,
        useOmCard,
        edit: face.edit,
        resetField: face.resetField,
        save: face.save,
        discard: face.discard,
        retryCatalog: face.retryCatalog,
        selectThresholdScope: face.selectThresholdScope,
      }),
    )
  })
  return face
}

function expand(): void {
  const header = container.querySelector<HTMLButtonElement>('button[aria-expanded]')
  expect(header).not.toBeNull()
  act(() => header!.click())
}

function select(id: string): HTMLSelectElement | null {
  return container.querySelector<HTMLSelectElement>(`select#${CSS.escape(id)}`)
}

function selectValue(el: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!
  act(() => {
    setter.call(el, value)
    el.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

function optionValues(el: HTMLSelectElement): string[] {
  return [...el.options].map((option) => option.value)
}

async function save(): Promise<void> {
  const button = [...container.querySelectorAll<HTMLButtonElement>('button')].find((el) => el.textContent === en['action.save'])
  expect(button).toBeDefined()
  await act(async () => {
    button!.click()
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
}

describe('ObservationalMemoryCard threshold display', () => {
  it('shows only the calibrated threshold in calibrated mode', async () => {
    mount(fakeScope({}))
    await flush()
    expect(container.firstElementChild?.tagName).toBe('LI')
    expand()
    expect(container.querySelector('#om-compactAfterTokens')).not.toBeNull()
    expect(container.querySelector('#om-compactAfterTokensRatio')).toBeNull()
  })

  it('keeps boolean reset controls outside the checkbox label', async () => {
    mount(fakeScope({ user: { passive: true } }))
    await flush()
    expand()
    const label = container.querySelector('label[for="om-passive"]')
    expect(label?.querySelector('button')).toBeNull()
    expect(label?.textContent).not.toContain(en['action.reset'])
    expect(label?.parentElement?.querySelector('button')).not.toBeNull()
  })

  it('shows only the ratio threshold in ratio mode', async () => {
    const scope = fakeScope({ user: { compactAfterTokensMode: 'ratio' } })
    mount(scope)
    await flush()
    expand()
    expect(container.querySelector('#om-compactAfterTokens')).toBeNull()
    expect(container.querySelector('#om-compactAfterTokensRatio')).not.toBeNull()
  })

  it('resets the mode to its visible default and unlocks a hidden invalid draft', async () => {
    const scope = fakeScope({ user: { compactAfterTokensMode: 'ratio' } })
    mount(scope)
    await flush()
    expand()

    const input = container.querySelector<HTMLInputElement>('#om-compactAfterTokensRatio')!
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    act(() => {
      setter.call(input, 'not-a-number')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const mode = select('om-compactAfterTokensMode')!
    const reset = mode.parentElement?.querySelector<HTMLButtonElement>('button')
    expect(reset).not.toBeNull()
    act(() => reset!.click())

    expect(select('om-compactAfterTokensMode')?.value).toBe('calibrated')
    expect(container.querySelector('#om-compactAfterTokens')).not.toBeNull()
    expect(container.querySelector('#om-compactAfterTokensRatio')).toBeNull()
    const saveButton = [...container.querySelectorAll<HTMLButtonElement>('button')].find((el) => el.textContent === en['action.save'])
    expect(saveButton?.disabled).toBe(false)
    await save()
    expect(scope.getSnapshot().user).toEqual({})
  })

  it('switches the displayed threshold with the mode draft and never writes the hidden one', async () => {
    const scope = fakeScope({})
    mount(scope)
    await flush()
    expand()

    // Stage a calibrated threshold, then flip the mode: the staged draft of
    // the now-hidden field must be dropped, and the save must write only the
    // mode.
    const input = container.querySelector<HTMLInputElement>('#om-compactAfterTokens')!
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    act(() => {
      setter.call(input, '5000')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    selectValue(select('om-compactAfterTokensMode')!, 'ratio')
    expect(container.querySelector('#om-compactAfterTokens')).toBeNull()
    expect(container.querySelector('#om-compactAfterTokensRatio')).not.toBeNull()

    await save()
    const user = scope.getSnapshot().user as Record<string, unknown>
    expect(user.compactAfterTokensMode).toBe('ratio')
    expect(user.compactAfterTokens).toBeUndefined()
  })
})

describe('ObservationalMemoryCard threshold model scope', () => {
  it('lists common and provider-grouped catalog models and saves a sparse override', async () => {
    const scope = fakeScope({})
    mount(scope)
    await flush()
    expand()
    const scopeSelect = select('om-thresholdScope')!
    expect(optionValues(scopeSelect)).toEqual(['', 'deepseek-official/deepseek-v4-flash', 'deepseek-official/deepseek-v4-pro', 'openai/gpt-5'])
    expect(scopeSelect.querySelectorAll('optgroup')).toHaveLength(2)
    selectValue(scopeSelect, 'openai/gpt-5')
    expect(select('om-thresholdScope')?.value).toBe('openai/gpt-5')
    expect(container.textContent).toContain(en['field.thresholdScopeModelHint'])
    const input = container.querySelector<HTMLInputElement>('#om-observeAfterTokens')!
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    act(() => {
      setter.call(input, '200')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await save()
    expect((scope.getSnapshot().user as Record<string, unknown>).thresholdOverrides).toEqual({ 'openai/gpt-5': { observeAfterTokens: 200 } })
    expect((scope.getSnapshot().user as Record<string, unknown>).observeAfterTokens).toBeUndefined()
  })

  it('retains a stored threshold route that is no longer in the live catalog', async () => {
    mount(fakeScope({ user: { thresholdOverrides: { 'retired/provider/model': { observeAfterTokens: 200 } } } }))
    await flush()
    expand()
    expect(optionValues(select('om-thresholdScope')!)).toContain('retired/provider/model')
    selectValue(select('om-thresholdScope')!, 'retired/provider/model')
    expect(select('om-thresholdScope')?.value).toBe('retired/provider/model')
    expect(container.querySelector<HTMLInputElement>('#om-observeAfterTokens')?.value).toBe('200')
    expect(container.textContent).toContain(en['state.optionUnavailable'])
  })
})

describe('ObservationalMemoryCard model cascade', () => {
  it('keeps downstream dropdowns empty until the upstream pick is made', async () => {
    mount(fakeScope({}))
    await flush()
    expand()

    const provider = select('om-model.provider')!
    const model = select('om-model.id')!
    const effort = select('om-model.reasoningEffort')!
    expect(optionValues(provider)).toEqual(['', 'deepseek-official', 'openai'])
    expect(optionValues(model)).toEqual([])
    expect(model.disabled).toBe(true)
    expect(optionValues(effort)).toEqual([])
    expect(effort.disabled).toBe(true)

    selectValue(provider, 'deepseek-official')
    expect(optionValues(select('om-model.id')!)).toEqual(['', 'deepseek-v4-flash', 'deepseek-v4-pro'])
    expect(optionValues(select('om-model.reasoningEffort')!)).toEqual([])

    selectValue(select('om-model.id')!, 'deepseek-v4-flash')
    expect(optionValues(select('om-model.reasoningEffort')!)).toEqual(['', 'off', 'high', 'max'])
  })

  it('clears downstream picks when the provider changes and saves the selected route', async () => {
    const scope = fakeScope({})
    mount(scope)
    await flush()
    expand()

    selectValue(select('om-model.provider')!, 'deepseek-official')
    selectValue(select('om-model.id')!, 'deepseek-v4-flash')
    selectValue(select('om-model.reasoningEffort')!, 'max')

    // Switching provider blanks model and effort.
    selectValue(select('om-model.provider')!, 'openai')
    expect(optionValues(select('om-model.id')!)).toEqual(['', 'gpt-5'])
    expect(select('om-model.id')!.value).toBe('')
    expect(select('om-model.reasoningEffort')!.value).toBe('')

    selectValue(select('om-model.id')!, 'gpt-5')
    await save()
    expect((scope.getSnapshot().user as Record<string, unknown>).model).toEqual({ provider: 'openai', id: 'gpt-5' })
  })

  it('clears the model override by picking the blank provider', async () => {
    const scope = fakeScope({ user: { model: { provider: 'openai', id: 'gpt-5' } } })
    mount(scope)
    await flush()
    expand()

    // A stored route outside the catalog stays selectable (and clearable).
    expect(optionValues(select('om-model.provider')!)).toContain('openai')
    selectValue(select('om-model.provider')!, '')
    await save()
    expect((scope.getSnapshot().user as Record<string, unknown>).model).toBeUndefined()
  })
})

describe('ObservationalMemoryBundleConfig (DSH ≥0.1.7 bundle page entry)', () => {
  async function mountBundle(view: 'summary' | 'page', scope = fakeScope({})) {
    const { ObservationalMemoryBundleConfig } = await import('../src/client/card.tsx')
    const controller = new OmCardController(scope, CARD_FIELDS, catalogRpc)
    const face = controller.inject()
    const useOmCard = <S,>(selector: (state: OmCardState) => S): S =>
      useSyncExternalStore(face.hooks.omCard.subscribe, () => selector(face.hooks.omCard.getSnapshot()))
    act(() => {
      root.render(
        createElement(ObservationalMemoryBundleConfig, {
          t,
          useOmCard,
          edit: face.edit,
          resetField: face.resetField,
          save: face.save,
          discard: face.discard,
          retryCatalog: face.retryCatalog,
        selectThresholdScope: face.selectThresholdScope,
          view,
        }),
      )
    })
    await flush()
  }

  it('renders the one-liner for the summary view', async () => {
    await mountBundle('summary')
    expect(container.textContent).toBe(en['card.description'])
    expect(container.querySelector('button[aria-expanded]')).toBeNull()
  })

  it('renders the page card collapsed by default and expands on demand', async () => {
    await mountBundle('page')
    const header = container.querySelector<HTMLButtonElement>('button[aria-expanded]')
    expect(header?.getAttribute('aria-expanded')).toBe('false')
    const chevron = header?.querySelector('span[aria-hidden="true"]')
    expect(chevron?.querySelector('svg')).not.toBeNull()
    expect(chevron?.classList.contains(css.chevron)).toBe(true)
    expect(chevron?.classList.contains(css.chevronOpen)).toBe(false)
    expect(container.querySelector('#om-observeAfterTokens')).toBeNull()

    expand()
    expect(header?.getAttribute('aria-expanded')).toBe('true')
    expect(chevron?.classList.contains(css.chevronOpen)).toBe(true)
    expect(container.querySelector('#om-observeAfterTokens')).not.toBeNull()
    expect(container.querySelector('#om-modelRequestTimeoutSeconds')).not.toBeNull()
    expect(container.querySelector('#om-modelRequestMaxRetries')).not.toBeNull()
    expect(container.querySelector('#om-modelRequestRetryJitterRatio')).not.toBeNull()
    expect(container.querySelector('#om-consolidationRetryBaseDelayMs')).toBeNull()
    expect(container.querySelector('#om-consolidationRetryMaxDelayMs')).toBeNull()
    expect(container.querySelector('#om-storageDir')).not.toBeNull()
  })

  it('uses page-safe semantics and exposes disclosure and dirty state', async () => {
    await mountBundle('page')
    expect(container.firstElementChild?.tagName).toBe('DIV')
    expect(container.querySelector('li')).toBeNull()
    const header = container.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    expect(header.getAttribute('aria-controls')).toBeNull()

    expand()
    const bodyId = header.getAttribute('aria-controls')
    expect(bodyId).not.toBeNull()
    expect(container.querySelector(`#${CSS.escape(bodyId!)}`)).not.toBeNull()

    const input = container.querySelector<HTMLInputElement>('#om-observeAfterTokens')!
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    act(() => {
      setter.call(input, '10001')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(header.getAttribute('aria-label')).toContain(en['state.unsaved'])
  })

  it('collapses the page card after a successful save', async () => {
    await mountBundle('page')
    expand()
    const input = container.querySelector<HTMLInputElement>('#om-observeAfterTokens')!
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    act(() => {
      setter.call(input, '10001')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await save()
    const header = container.querySelector('button[aria-expanded]')
    expect(header?.getAttribute('aria-expanded')).toBe('false')
    expect(header?.querySelector('span[aria-hidden="true"]')?.classList.contains(css.chevronOpen)).toBe(false)
    expect(container.querySelector('#om-observeAfterTokens')).toBeNull()
    expect(container.querySelector('#om-storageDir')).toBeNull()
  })

  it('keeps the page card open with its draft when a save fails', async () => {
    const base = fakeScope({})
    const failing: SettingsScopeLike = {
      ...base,
      set: async () => { throw new Error('profile storage is read-only') },
    }
    await mountBundle('page', failing)
    expand()
    const input = container.querySelector<HTMLInputElement>('#om-observeAfterTokens')!
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    act(() => {
      setter.call(input, '10001')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await save()
    expect(container.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector<HTMLInputElement>('#om-observeAfterTokens')?.value).toBe('10001')
    expect(container.textContent).toContain(en['state.saveFailed'])
  })
})
