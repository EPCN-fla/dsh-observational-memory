// @vitest-environment happy-dom
/**
 * Interaction tests for the `conversation.chat.user-actions` rollback button:
 * click delegates by durable messageId, de-bounces concurrent clicks, and
 * disables permanently when the host reports the message cannot roll back.
 */
import { act } from 'react'
import { createElement, StrictMode, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', () => ({
  IconBranchOutlineRegular: () => createElement('span', { 'data-icon': 'branch' }),
  Tooltip: (props: { children?: ReactNode }) => createElement('span', null, props.children),
}))

import { OmRollbackUserAction, type RollbackOutcome } from '../src/client/user-message.tsx'
import { en } from '../src/client/locales.ts'

declare global {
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

function mount(options: {
  messageId?: string
  rollbackMessage: (id: string) => Promise<RollbackOutcome>
  strict?: boolean
}) {
  const view = createElement(OmRollbackUserAction, {
    messageId: options.messageId ?? 'm-1',
    rollbackMessage: options.rollbackMessage,
    t,
  })
  act(() => {
    root.render(options.strict === true ? createElement(StrictMode, null, view) : view)
  })
}

function button(): HTMLButtonElement {
  const el = container.querySelector<HTMLButtonElement>(`button[aria-label="${en['message.rollback']}"]`)
  if (!el) throw new Error('rollback button not rendered')
  return el
}

describe('OmRollbackUserAction click', () => {
  it('calls rollbackMessage with the durable messageId once per click', async () => {
    const rollbackMessage = vi.fn(async (_id: string) => 'ok' as const)
    mount({ messageId: 'msg-42', rollbackMessage })
    await act(async () => {
      button().click()
      await Promise.resolve()
    })
    expect(rollbackMessage).toHaveBeenCalledTimes(1)
    expect(rollbackMessage).toHaveBeenCalledWith('msg-42')
    expect(button().getAttribute('data-unavailable')).toBeNull()
  })

  it('de-bounces concurrent clicks while pending', async () => {
    let settle!: () => void
    const rollbackMessage = vi.fn(() => new Promise<RollbackOutcome>(resolve => { settle = () => resolve('ok') }))
    mount({ rollbackMessage })
    act(() => { button().click(); button().click() })
    expect(rollbackMessage).toHaveBeenCalledTimes(1)
    expect(button().getAttribute('data-unavailable')).toBe('true')
    await act(async () => { settle(); await Promise.resolve() })
    expect(button().getAttribute('data-unavailable')).toBeNull()
  })

  it('disables permanently when outcome is unavailable', async () => {
    mount({ rollbackMessage: async () => 'unavailable' })
    await act(async () => {
      button().click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(button().getAttribute('data-unavailable')).toBe('true')
    expect(container.textContent).toContain(en['message.rollbackUnavailable'])
  })

  it('resets pending after StrictMode effect replay', async () => {
    const rollbackMessage = vi.fn(async () => 'ok' as const)
    mount({ rollbackMessage, strict: true })
    await act(async () => {
      button().click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(button().getAttribute('data-unavailable')).toBeNull()
  })
})
