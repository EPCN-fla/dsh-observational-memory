/**
 * Render smoke tests for the DSH 0.4.0 `conversation.chat.user-actions`
 * rollback action entry.
 */
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', () => ({
  IconBranchOutlineRegular: () => createElement('span', { 'data-icon': 'branch' }),
  Tooltip: (props: { children?: ReactNode }) => createElement('span', null, props.children),
}))

import { OmRollbackUserAction } from '../src/client/user-message.tsx'
import { en, zh } from '../src/client/locales.ts'

function render(options: {
  messageId?: string
  locale?: Record<string, string>
  rollbackMessage?: (id: string) => Promise<'ok' | 'unavailable' | 'blocked' | 'fork' | 'inherit' | 'restore'>
  canRollbackMessage?: (id: string) => boolean
} = {}) {
  const locale = options.locale ?? (en as Record<string, string>)
  return renderToStaticMarkup(
    createElement(OmRollbackUserAction, {
      messageId: options.messageId ?? 'msg-1',
      rollbackMessage: options.rollbackMessage ?? (async () => 'ok'),
      ...(options.canRollbackMessage === undefined ? {} : { canRollbackMessage: options.canRollbackMessage }),
      t: (key: string) => locale[key] ?? key,
    }),
  )
}

describe('OmRollbackUserAction', () => {
  it('renders an available rollback button for a durable user message', () => {
    const html = render()
    expect(html).toContain(`aria-label="${en['message.rollback']}"`)
    expect(html).not.toContain('data-unavailable=""')
  })

  it('renders Chinese copy from the zh dictionary', () => {
    expect(render({ locale: zh as Record<string, string> })).toContain('aria-label="回退"')
  })

  it('respects synchronous canRollbackMessage pre-check (e.g. first-turn message)', () => {
    const html = render({ canRollbackMessage: () => false })
    expect(html).toContain('data-unavailable="true"')
  })

  it('renders disabled when messageId is absent or no handler is injected', () => {
    expect(render({ messageId: '' })).toContain('data-unavailable')
    const html = renderToStaticMarkup(
      createElement(OmRollbackUserAction, {
        messageId: 'm1',
        t: (key: string) => (en as Record<string, string>)[key] ?? key,
      }),
    )
    expect(html).toContain('data-unavailable')
  })
})
