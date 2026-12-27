/**
 * dsh-observational-memory — host half.
 *
 * Background memory workers (observer → reflector → dropper) distill the
 * session into a plugin-owned per-session ledger while the agent works; when
 * DSH compacts, the rendered memory projection answers the summarization call
 * (no model round-trip). The `recall` tool recovers exact source evidence
 * behind any memory id.
 *
 * Configuration lives in the plugin entry's volatile Config fields (edited on
 * the Plugins page and persisted into the profile's `cordis.patch.yml` by
 * DSH's `SettingsForms` service). This release supports only DSH `0.4.0-rc.1`.
 */
import type { Context } from '@deepseek-ai/cordis'
// Type-only: service merges for ctx.settings / ctx.agents / ctx.llm / ctx.sessions.
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session'
import { Config } from './config.ts'
import { OmRuntime } from './runtime.ts'
import { OmApiService } from './api.ts'
import { registerCompactionHook } from './hooks/compaction.ts'
import { registerConsolidationTrigger } from './hooks/consolidation.ts'
import { registerCompactionTrigger } from './hooks/proactive.ts'
import { registerRecallTool } from './tools/recall.ts'

export const name = 'observational-memory'
export const inject = ['llm', 'tools', 'sessions', 'agents']

export { Config }
export type { Config as ConfigShape } from './config.ts'

export function apply(ctx: Context, config: Config): void {
  const runtime = new OmRuntime(config, {
    onError: (message) => ctx.logger.warn(message),
  })

  // Live-config source: the composition entry's volatile fields are refs
  // whose get() tracks profile edits, so polling this source sees them;
  // trigger points poll through runtime.refreshConfig() (the loader's
  // volatile-update signal is internal to the owning fiber).
  const source = (): Config => config
  runtime.bindConfigSource(source)
  // Claim the custom Plugins-page configuration card (the browser half renders
  // `plugins.bundle.config`) so the host does not also auto-generate a page.
  ctx.inject(['settings'], (settingsCtx) => {
    settingsCtx.effect(() => settingsCtx.settings.configure({ auto: false }, ctx.fiber))
  })

  registerConsolidationTrigger(ctx, runtime)
  registerCompactionHook(ctx, runtime)
  registerCompactionTrigger(ctx, runtime)
  registerRecallTool(ctx, runtime)

  // Typert Remote endpoints feeding the browser Memory tab (`/om:status`,
  // `/om:view` and debug-log tails). With no API Gateway mounted (headless
  // runs) the service simply never gets called.
  ctx.plugin(OmApiService, runtime)
}
