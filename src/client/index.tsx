/**
 * dsh-observational-memory — browser half.
 *
 * Registers the plugin's bilingual dictionaries, the bundle configuration
 * card on this package's Plugins-page detail view (editing the
 * `observational-memory` settings namespace the host half serves), the Memory
 * conversation view tab right of the Trajectory tab (fed by the host's Typert
 * Remote endpoints), and a 回退 action on durable user messages via
 * `conversation.chat.user-actions`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ReactNode } from 'react'
import { ObservationalMemoryBundleConfig, ObservationalMemoryCard } from './card.tsx'
import { CARD_FIELDS, OmCardController, resolveSettingsScope } from './controller.ts'
import { en, LOCALE_NAMESPACE, zh } from './locales.ts'
import { MemoryView } from './memory.tsx'
import { OmMemoryController, type ConnectionRpcLike, type MemoryViewMode } from './memory-controller.ts'
import {
  findRollbackAnchor,
  forkRollbackSession,
  hasAttachments,
  userTextOf,
  type RollbackEventView,
} from './rollback.ts'
import { OmRollbackUserAction, type RollbackOutcome } from './user-message.tsx'

export const name = 'dsh-observational-memory-ui'
// Static injects name Cordis services (all provided on DSH 0.4.0's Web profile).
// `configForms` is omitted from the static list and resolved weakly via ctx.get
// so a minimal composition without the settings card provider still renders
// the Memory tab and rollback action instead of staying pending.
export const inject = ['slots', 'locale', 'connection', 'sessions', 'conversation']

/** The settings namespace joining the host half and this card. */
const NS = LOCALE_NAMESPACE
/** Loader entry id in cordis.patch.yml; SettingsForms keys forms by entry id. */
const ENTRY_ID = LOCALE_NAMESPACE

interface LocaleService {
  register(ns: string, dicts: Record<string, Record<string, string>>): () => void
  bind(ns: string): (key: string) => string
}

interface SlotsService {
  inject(key: string, callback: () => unknown): void
  register(
    options: {
      name: string
      key?: string
      id?: string
      order?: number
      priority?: number
      label?: string | (() => string)
      locale?: string
      children?: Record<string, unknown>
      select?: (owner: never) => unknown
      inject?: (...args: never[]) => Record<string, unknown>
    },
    component: (props: never) => ReactNode,
  ): () => void
}

interface ConnectionService {
  rpc: ConnectionRpcLike
}

/** The client Session-service slice the rollback action consumes. */
interface SessionsService {
  binding(id: string): {
    ctx: unknown
    eventSource: { getSnapshot(): { entries: readonly { event: RollbackEventView }[]; hasMore: boolean } }
  } | undefined
  retain(id: string, options: { source: string; facets?: Record<string, true> }): { ready: Promise<unknown>; release(): void }
  fork(opts: { sessionId: string; atSeq?: number; increaseTitle?: boolean; onCreated?: (childId: string) => void }): Promise<string>
  retainAgentScope(id: string): { release(): void }
  scope(id: string): unknown
  list: { getSnapshot(): { byId: Record<string, unknown> }; subscribe(listener: () => void): () => void }
}

/** The workspace navigation service (`uiWorkspace`) for selecting the child session. */
interface UiWorkspaceService {
  openSession(id: string): void
}

interface ConversationService {
  input: {
    for(scope: unknown): { setDraft(text: string): void; notify(level: 'info' | 'error', text: string): void }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    locale: LocaleService
    slots: SlotsService
    connection: ConnectionService
    conversation: ConversationService
  }
}

const dictionaries: Record<string, Record<string, string>> = { zh, en }

/** The injected face the Memory tab's slot entry composes as props. */
interface MemoryInjected {
  hooks: { memory: OmMemoryController }
  refresh: () => void
  run: () => void
  setViewMode: (mode: MemoryViewMode) => void
}

export function apply(ctx: Context): void {
  // Bilingual dictionaries; the locale service follows the DSH language
  // setting and re-renders locale-declaring slot entries on switch.
  ctx.effect(() => ctx.locale.register(NS, dictionaries), 'observational-memory: dictionaries')

  // Bound translator shared by the tab label thunk and rollback notices.
  const t = ctx.locale.bind(NS)

  // The settings card edits the namespace and lists the Host model catalog
  // (models/catalog over the Connection RPC channel) in its provider →
  // model → reasoning-effort dropdowns. DSH 0.4.0 serves the entry's live
  // configuration form through `configForms` (values persist into the
  // profile's cordis.patch.yml).
  const scope = resolveSettingsScope((name) => ctx.get(name), ENTRY_ID)
  const controller = scope === undefined
    ? undefined
    : new OmCardController(scope, CARD_FIELDS, ctx.connection.rpc)
  if (controller === undefined) {
    console.warn('[observational-memory] no configForms service; the configuration card is unavailable')
  }

  if (controller !== undefined) {
    const cardController = controller
    ctx.effect(() => () => cardController.dispose(), 'observational-memory: settings card')

    // The bundle's own configuration, keyed by package name and rendered on
    // this package's Plugins-page detail view. `settings.plugin.item` is not
    // declared on DSH 0.4.0, so only `plugins.bundle.config` is registered.
    ctx.slots.inject('plugins.bundle.config', () =>
      ctx.slots.register(
        {
          name: 'plugins.bundle.config',
          key: 'dsh-observational-memory',
          id: 'dsh-observational-memory-card',
          locale: NS,
          inject: () => cardController.inject() as unknown as Record<string, unknown>,
        },
        ObservationalMemoryBundleConfig as never,
      ),
    )
  }

  // Rollback action: contribute one icon button into `conversation.chat.user-actions`,
  // the additive list seat the built-in `user` chat node entry declares and
  // renders in its action row. Never shadow `conversation.chat.node` keys.
  const sessions = ctx.get('sessions') as unknown as SessionsService
  const composerNotice = (sessionId: string, level: 'info' | 'error', text: string): void => {
    const binding = sessions.binding(sessionId)
    if (binding !== undefined) {
      ctx.conversation.input.for(binding.ctx).notify(level, text)
      return
    }
    const scope = sessions.scope(sessionId)
    if (scope !== undefined) ctx.conversation.input.for(scope).notify(level, text)
  }

  const openSession = (childId: string): void => {
    const uiWorkspace = ctx.get('uiWorkspace') as UiWorkspaceService | undefined
    if (uiWorkspace !== undefined && typeof uiWorkspace.openSession === 'function') {
      uiWorkspace.openSession(childId)
      return
    }
    // Fallback without uiWorkspace: select through layout/main reference is not
    // public on sessions; retain so history stays loaded and tell the user.
    sessions.retain(childId, { source: 'mainView', facets: { conversation: true } })
  }

  const rollbackByMessageId = async (sessionId: string, messageId: string): Promise<RollbackOutcome> => {
    // Ensure the session's history window is open and loaded before resolving
    // the anchor: a user action rendered from an already-open session has it;
    // otherwise retain a reference briefly to start `Session.open()`.
    let releaseTemp: (() => void) | undefined
    let snapshot = sessions.binding(sessionId)?.eventSource.getSnapshot()
    if (!snapshot || snapshot.entries.length === 0) {
      try {
        const ref = sessions.retain(sessionId, { source: 'mainView', facets: { conversation: true } })
        releaseTemp = () => ref.release()
        await Promise.race([ref.ready, new Promise(resolve => setTimeout(resolve, 2000))])
      } catch {
        releaseTemp?.()
        releaseTemp = undefined
      }
      snapshot = sessions.binding(sessionId)?.eventSource.getSnapshot()
    }
    try {
      const entries = (snapshot?.entries ?? []).map((entry) => entry.event)
      const hasMore = snapshot?.hasMore ?? false
      const message = findUserMessage(ctx, sessionId, messageId)
      let anchor = message ? findRollbackAnchor(entries, message.seq) : undefined
      if (message && anchor === undefined && hasMore) {
        // Page older history in (bounded) before declaring the anchor missing.
        const binding = sessions.binding(sessionId)
        const sessionFace = (binding as unknown as { session?: { loadOlder?: () => Promise<void> } } | undefined)?.session
        let lastLength = entries.length
        for (let attempt = 0; attempt < 5 && anchor === undefined; attempt++) {
          if (typeof sessionFace?.loadOlder !== 'function') break
          await sessionFace.loadOlder()
          const next = sessions.binding(sessionId)?.eventSource.getSnapshot()
          const nextEntries = (next?.entries ?? []).map((entry) => entry.event)
          anchor = findRollbackAnchor(nextEntries, message.seq)
          if (!next?.hasMore || nextEntries.length === lastLength) break
          lastLength = nextEntries.length
        }
      }
      if (!message) return 'unavailable'
      if (userTextOf(message.content) === '' || hasAttachments(message.content)) return 'unavailable'
      if (anchor === undefined) {
        composerNotice(sessionId, 'info', t('message.rollbackBlocked'))
        return 'blocked'
      }

      const text = userTextOf(message.content)
      let failedStage: 'fork' | 'inherit' | 'restore' | undefined
      await forkRollbackSession(
        sessions,
        sessionId,
        anchor,
        text,
        (scope, draft) => ctx.conversation.input.for(scope).setDraft(draft),
        (failure) => { failedStage = failure },
        openSession,
        async childId => {
          const result = await ctx.connection.rpc.call('/api', 'observationalMemory/inherit', {
            args: { request: { sessionId: childId, sourceSessionId: sessionId, atSeq: anchor } },
          })
          if (!result.ok) throw new Error(result.error.message)
          const inherited = (result.value as { inherited?: unknown } | undefined)?.inherited
          if (typeof inherited !== 'boolean') throw new Error('unexpected observationalMemory/inherit response shape')
        },
        () => new Promise(resolve => setTimeout(resolve, 50)),
      )
      if (failedStage === undefined) return 'ok'
      composerNotice(
        sessionId,
        'error',
        t(failedStage === 'fork'
          ? 'message.rollbackFailed'
          : failedStage === 'inherit' ? 'message.rollbackInheritanceFailed' : 'message.rollbackRestoreFailed'),
      )
      return failedStage
    } finally {
      releaseTemp?.()
    }
  }

  const findRollbackAnchorInWindow = (sessionId: string, messageId: string): number | 'has-more' | undefined => {
    const snapshot = sessions.binding(sessionId)?.eventSource.getSnapshot()
    if (!snapshot || snapshot.entries.length === 0) return 'has-more'
    const message = findUserMessage(ctx, sessionId, messageId)
    if (!message) return undefined
    if (userTextOf(message.content) === '' || hasAttachments(message.content)) return undefined
    const anchor = findRollbackAnchor(snapshot.entries.map(entry => entry.event), message.seq)
    return anchor !== undefined ? anchor : (snapshot.hasMore ? 'has-more' : undefined)
  }

  ctx.slots.inject('conversation.chat.user-actions', () =>
    ctx.slots.register(
      {
        name: 'conversation.chat.user-actions',
        id: 'dsh-observational-memory-rollback',
        order: 10,
        locale: NS,
        inject: ((sessionId: string) => ({
          rollbackMessage: (messageId: string) => rollbackByMessageId(sessionId, messageId),
          canRollbackMessage: (messageId: string) => findRollbackAnchorInWindow(sessionId, messageId) !== undefined,
        })) as never,
      },
      OmRollbackUserAction as never,
    ),
  )

  // Memory view tab: one controller per session, built on first render of the
  // tab's inject face and reused across remounts (view switches). Controllers
  // for sessions removed from the list are evicted with it.
  const memoryControllers = new Map<string, OmMemoryController>()
  ctx.effect(() => sessions.list.subscribe(() => {
    const listed = sessions.list.getSnapshot().byId
    for (const id of [...memoryControllers.keys()]) {
      if (!(id in listed)) memoryControllers.delete(id)
    }
  }), 'observational-memory: memory controller eviction')
  ctx.slots.inject('conversation.view', () =>
    ctx.slots.register(
      {
        name: 'conversation.view',
        id: 'memory',
        order: 20,
        locale: NS,
        label: () => t('view.memory'),
        inject: ((sessionId: string): MemoryInjected => {
          let memory = memoryControllers.get(sessionId)
          if (memory === undefined) {
            memory = new OmMemoryController(ctx.connection.rpc, sessionId)
            memoryControllers.set(sessionId, memory)
          }
          return {
            hooks: { memory },
            refresh: () => void memory.refresh(),
            run: () => void memory.run(),
            setViewMode: (mode) => void memory.setViewMode(mode),
          }
        }) as never,
      },
      MemoryView as never,
    ),
  )
}

/**
 * Find the durable `user/message` event for `messageId` from the loaded window,
 * or from the Chat timeline projection when the event window is still loading.
 */
function findUserMessage(
  ctx: Context,
  sessionId: string,
  messageId: string,
): { seq: number; content: unknown } | undefined {
  const sessions = ctx.get('sessions') as unknown as SessionsService | undefined
  const entries = sessions?.binding(sessionId)?.eventSource.getSnapshot().entries ?? []
  for (const entry of entries) {
    const event = entry.event as { type?: string; seq: number; data?: { id?: unknown; content?: unknown; source?: { kind?: unknown } } }
    if (event.type === 'user/message' && String(event.data?.id) === messageId && event.data?.source?.kind === 'user') {
      return { seq: event.seq, content: event.data.content }
    }
  }
  return undefined
}
