// @vitest-environment happy-dom
/**
 * Interaction tests for the rollback action: real DOM mounting so the click
 * path (gate → window coverage → anchor resolution → rollback call) runs.
 * ui-primitives is factory-mocked; its published lib has undeclared runtime
 * imports only the in-repo shell build provides.
 */
import { act } from 'react'
import { createElement, StrictMode, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', () => ({
  fileExtension: (name: string) => name.split('.').at(-1) ?? '',
  FileTypeIcon: () => null,
  fileSizeText: (bytes: number) => `${bytes} B`,
  // Legacy 0.1.5-rc.2 pixel-suffixed exports: the runtime fallback in
  // user-message.tsx must still find these when no weight names exist
  // (undefined = absent from the host's module table, as on 0.1.5-rc.2).
  IconCheckOutlineRegular: undefined,
  IconCopyOutlineRegular: undefined,
  IconCheckOutline16: () => createElement('span', { 'data-icon': 'check' }),
  IconCopyOutline16: () => createElement('span', { 'data-icon': 'copy' }),
  JsonBlock: () => null,
  projectUserText: (text: string) => text,
  Tooltip: (props: { children?: ReactNode }) => createElement('span', {}, props.children),
  writeClipboard: async () => true,
}))

import { OmUserMessageNodeView, type RollbackInjected } from '../src/client/user-message.tsx'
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

const t = (key: string, params?: Record<string, string | number>): string =>
  (en as Record<string, string>)[key]?.replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? '')) ?? key

function mount(options: {
  dataSeq: number
  anchorSeq?: number
  turn?: number
  content?: readonly unknown[]
  injected: Partial<RollbackInjected>
  strict?: boolean
  renderFactorySlot?: (name: string, props: Record<string, unknown>, options?: { fallback?: ReactNode }) => ReactNode
}) {
  const injected: RollbackInjected = {
    rollbackWindow: () => ({ entries: [], hasMore: false }),
    rollback: async () => {},
    notifyRollbackBlocked: () => {},
    ...options.injected,
  }
  const view = createElement(OmUserMessageNodeView, {
    node: {
      // Deliberately different from data.seq: the click must use the
      // durable event seq, not the flow-ordering anchorSeq.
      anchorSeq: options.anchorSeq ?? options.dataSeq + 1000,
      location: { kind: 'turn', turn: { turn: options.turn ?? 2 } },
      data: {
        seq: options.dataSeq,
        time: Date.parse('2026-01-15T14:30:00'),
        content: options.content ?? [{ type: 'text', text: 'restore me' }],
      },
    },
    renderMessageImages: ({ images }: { images: unknown[] }) => createElement('span', { 'data-images': images.length }, 'image preview'),
    renderFactorySlot: options.renderFactorySlot,
    openFile: () => {},
    openSkill: () => {},
    t,
    ...injected,
  } as never)
  act(() => {
    root.render(options.strict === true ? createElement(StrictMode, null, view) : view)
  })
}

function rollbackButton(): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${en['message.rollback']}"]`)
  if (!button) throw new Error('rollback button not rendered')
  return button
}

describe('OmUserMessageNodeView rollback click', () => {
  it('renders consecutive messages and rollback through a deferred missing-factory outlet', async () => {
    // The real host returns a React element immediately; only that element's
    // later render discovers the missing definition. Checking the immediate
    // return for null cannot detect this case.
    const MissingFactory = ({ fallback }: { fallback?: ReactNode }) => fallback ?? null
    const renderFactorySlot = (_name: string, _props: Record<string, unknown>, options?: { fallback?: ReactNode }) =>
      createElement(MissingFactory, { fallback: options?.fallback })
    const rollback = vi.fn()
    for (const text of ['first visible message', 'second visible message']) {
      mount({
        dataSeq: 11,
        content: [{ type: 'text', text }],
        injected: { rollback, rollbackWindow: () => ({ entries: [{ seq: 3, type: 'turn/end' }], hasMore: false }) },
        renderFactorySlot,
      })
      expect(container.textContent).toContain(text)
      expect(container.querySelectorAll('button[aria-label="Copy"]')).toHaveLength(1)
      await act(async () => { rollbackButton().click(); await Promise.resolve() })
      expect(rollback).toHaveBeenLastCalledWith(3, text)
    }
    expect(rollback).toHaveBeenCalledTimes(2)
    mount({
      dataSeq: 11,
      content: [{ type: 'image', attachment: { ref: 'image-1' } }],
      injected: {},
      renderFactorySlot,
    })
    expect(container.querySelector('[data-images="1"]')?.textContent).toBe('image preview')
    expect(rollbackButton().getAttribute('aria-disabled')).toBe('true')
  })

  it('forks at the last turn/end before the durable message seq', async () => {
    const calls: [number, string][] = []
    mount({
      dataSeq: 11,
      injected: {
        rollback: async (anchor, text) => { calls.push([anchor, text]) },
        rollbackWindow: () => ({
          entries: [{ seq: 0, type: 'turn/start' }, { seq: 3, type: 'turn/end' }, { seq: 10, type: 'turn/start' }],
          hasMore: false,
        }),
      },
    })
    await act(async () => { rollbackButton().click(); await Promise.resolve() })
    expect(calls).toEqual([[3, 'restore me']])
  })

  it('notifies instead of forking when the window lacks the prefix', () => {
    const calls: unknown[] = []
    let blocked = 0
    mount({
      dataSeq: 41,
      injected: {
        rollback: async (...args) => { calls.push(args) },
        notifyRollbackBlocked: () => { blocked += 1 },
        rollbackWindow: () => ({ entries: [{ seq: 20, type: 'turn/start' }], hasMore: true }),
      },
    })
    act(() => { rollbackButton().click() })
    expect(calls).toEqual([])
    expect(blocked).toBe(1)
  })

  it('forks even when older pages stay unloaded (tail-anchored window)', async () => {
    // Regression: the window of any long session has hasMore=true; an anchor
    // inside the loaded tail must still resolve (no blocked notice).
    const calls: [number, string][] = []
    let blocked = 0
    mount({
      dataSeq: 61,
      injected: {
        rollback: async (anchor, text) => { calls.push([anchor, text]) },
        notifyRollbackBlocked: () => { blocked += 1 },
        rollbackWindow: () => ({
          entries: [{ seq: 50, type: 'turn/start' }, { seq: 53, type: 'turn/end' }, { seq: 60, type: 'turn/start' }],
          hasMore: true,
        }),
      },
    })
    await act(async () => { rollbackButton().click(); await Promise.resolve() })
    expect(calls).toEqual([[53, 'restore me']])
    expect(blocked).toBe(0)
  })

  it('coalesces repeated clicks while one fork is in flight', async () => {
    let settle!: () => void
    const rollback = vi.fn(() => new Promise<void>(resolve => { settle = resolve }))
    mount({ dataSeq: 11, injected: { rollback, rollbackWindow: () => ({ entries: [{ seq: 3, type: 'turn/end' }], hasMore: false }) } })
    act(() => { rollbackButton().click() })
    act(() => { rollbackButton().click() })
    expect(rollback).toHaveBeenCalledTimes(1)
    expect(rollbackButton().getAttribute('aria-disabled')).toBe('true')
    await act(async () => {
      settle()
      await Promise.resolve()
    })
    expect(rollbackButton().getAttribute('aria-disabled')).toBeNull()
  })

  it('does not fire when disabled (first turn)', () => {
    const calls: unknown[] = []
    mount({ dataSeq: 1, turn: 0, injected: { rollback: async (...args) => { calls.push(args) } } })
    expect(rollbackButton().getAttribute('aria-disabled')).toBe('true')
    act(() => { rollbackButton().click() })
    expect(calls).toEqual([])
  })
})

describe('OmUserMessageNodeView StrictMode', () => {
  it('resets rollback pending after the effect replay', async () => {
    let settle!: () => void
    const rollback = vi.fn(() => new Promise<void>(resolve => { settle = resolve }))
    mount({
      dataSeq: 11,
      strict: true,
      injected: {
        rollback,
        rollbackWindow: () => ({ entries: [{ seq: 3, type: 'turn/end' }], hasMore: false }),
      },
    })

    act(() => { rollbackButton().click() })
    expect(rollback).toHaveBeenCalledTimes(1)
    expect(rollbackButton().getAttribute('aria-disabled')).toBe('true')
    await act(async () => {
      settle()
      await Promise.resolve()
    })
    expect(rollbackButton().getAttribute('aria-disabled')).toBeNull()
  })
})
