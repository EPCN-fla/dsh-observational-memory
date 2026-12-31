/**
 * The Observational Memory card's staged form over the `observational-memory`
 * settings namespace.
 *
 * A card stages what the user types and writes it only when they save: each
 * settings write is a durable, revision-fenced document mutation, so controls
 * never commit on blur. A field shows its effective value (user layer over
 * composition layer over schema default); key presence in the user layer — not
 * a value comparison — is what marks it overridden.
 *
 * Self-contained by design: the client bundle-purity gate forbids importing
 * the shipped cards' form machinery, so this controller owns its own staging
 * and revision fencing through the bound settings scope.
 */
import { THRESHOLD_CONFIG_KEYS, thresholdOverrideKey } from '../thresholds.ts'

/** The slice of the settings scope contract this form consumes. */
export type SettingsMutation =
  | { op: 'set'; path: string[]; value: unknown }
  | { op: 'unset'; path: string[] }

export interface SettingsScopeLike {
  getSnapshot(): {
    status: 'loading' | 'ready' | 'unavailable'
    value: unknown
    base: unknown
    user: unknown
    revision: number | undefined
    writable: boolean
  }
  subscribe(listener: () => void): () => void
  set(field: string, value: unknown): Promise<void>
  unset(field: string): Promise<void>
  /** Atomic namespace write on DSH ≥0.1.7; absent on the legacy scope. */
  mutate?(ops: readonly SettingsMutation[], expectedRevision?: number): Promise<boolean>
}

/**
 * The DSH 0.4.0 configuration-form face (`ctx.configForms.get(entryId)`),
 * declared locally so the client bundle never value-imports cross-plugin
 * modules. Snapshot fields match `ConfigFormSnapshot`; `mutate` is always
 * present on DSH 0.4.0 (`ConfigForm.mutate`).
 */
export interface ConfigFormLike {
  getSnapshot(): ReturnType<SettingsScopeLike['getSnapshot']>
  subscribe(listener: () => void): () => void
  set(field: string, value: unknown): Promise<boolean>
  unset(field: string): Promise<boolean>
  mutate?(ops: readonly SettingsMutation[], expectedRevision?: number): Promise<boolean>
}

/** The DSH 0.4.0 `configForms` client service slice this plugin consumes. */
export interface ConfigFormsLike {
  get<T>(entryId: string): ConfigFormLike
}

/**
 * Resolve the settings binding WEAKLY through `configForms` (the only settings
 * transport on DSH 0.4.0). `configForms` is not in the static `inject` list so
 * a composition without it still mounts the rest of the client; `ctx.get`
 * never throws when a service is absent.
 * Returns undefined when `configForms` is not mounted.
 */
export function resolveSettingsScope(
  get: (name: string) => unknown,
  namespace: string,
): SettingsScopeLike | undefined {
  const configForms = get('configForms') as ConfigFormsLike | undefined
  if (configForms === undefined || typeof configForms.get !== 'function') return undefined
  return adaptConfigForm(configForms.get(namespace))
}

/**
 * Project a DSH ≥0.1.7 configuration form onto the settings-scope contract:
 * the acceptance boolean is dropped (a refused write folds the Host state
 * back into the mirror, which the snapshot subscription surfaces).
 */
export function adaptConfigForm(form: ConfigFormLike): SettingsScopeLike {
  return {
    getSnapshot: () => form.getSnapshot(),
    subscribe: (listener) => form.subscribe(listener),
    set: (field, value) => form.set(field, value).then(() => {}),
    unset: (field) => form.unset(field).then(() => {}),
    ...(form.mutate === undefined ? {} : { mutate: (ops: readonly SettingsMutation[], revision?: number) => form.mutate!(ops, revision) }),
  }
}

/** Minimal snapshot store the slot renderer binds as a selector hook. */
export interface SnapshotStoreLike<T> {
  getSnapshot(): T
  set(next: T): void
  subscribe(listener: () => void): () => void
}

/** One adapter-owned reasoning effort for an exact model route. */
export interface ModelCatalogEffort {
  id: string
  name: string
  description?: string
}

/** One model inside its provider group of the Host model catalog. */
export interface ModelCatalogModel {
  id: string
  name: string
  description?: string
  reasoning?: { efforts: readonly ModelCatalogEffort[]; defaultEffort?: string }
}

/** One provider and its model catalog. */
export interface ModelCatalogGroup {
  id: string
  name: string
  models: readonly ModelCatalogModel[]
}

/** The slice of the Connection RPC caller the model-catalog fetch consumes. */
export interface CatalogRpcLike {
  call(
    channel: '/api',
    endpoint: string,
    payload: unknown,
  ): Promise<
    | { ok: true; value: unknown }
    | { ok: false; error: { code: string; message: string } }
  >
}

/** Project the wire value of `models/catalog` into catalog groups. */
export function parseModelCatalog(value: unknown): ModelCatalogGroup[] {
  if (!value || typeof value !== 'object') return []
  const groups = (value as { groups?: unknown }).groups
  if (!Array.isArray(groups)) return []
  const parsed: ModelCatalogGroup[] = []
  for (const group of groups) {
    if (!group || typeof group !== 'object') continue
    const { id, name, models } = group as { id?: unknown; name?: unknown; models?: unknown }
    if (typeof id !== 'string' || id === '') continue
    const parsedModels: ModelCatalogModel[] = []
    if (Array.isArray(models)) {
      for (const model of models) {
        if (!model || typeof model !== 'object') continue
        const entry = model as { id?: unknown; name?: unknown; reasoning?: unknown }
        if (typeof entry.id !== 'string' || entry.id === '') continue
        let reasoning: ModelCatalogModel['reasoning']
        if (entry.reasoning && typeof entry.reasoning === 'object') {
          const efforts = (entry.reasoning as { efforts?: unknown }).efforts
          const defaultEffort = (entry.reasoning as { defaultEffort?: unknown }).defaultEffort
          if (Array.isArray(efforts)) {
            reasoning = {
              efforts: efforts.flatMap((effort) => {
                if (!effort || typeof effort !== 'object') return []
                const e = effort as { id?: unknown; name?: unknown }
                return typeof e.id === 'string' && e.id !== ''
                  ? [{ id: e.id, name: typeof e.name === 'string' && e.name !== '' ? e.name : e.id }]
                  : []
              }),
              ...(typeof defaultEffort === 'string' ? { defaultEffort } : {}),
            }
          }
        }
        parsedModels.push({
          id: entry.id,
          name: typeof entry.name === 'string' && entry.name !== '' ? entry.name : entry.id,
          ...(reasoning !== undefined ? { reasoning } : {}),
        })
      }
    }
    parsed.push({ id, name: typeof name === 'string' && name !== '' ? name : id, models: parsedModels })
  }
  return parsed
}

/** A tiny useSyncExternalStore-shaped snapshot store (sync flush). */
function createStore<T>(init: T): SnapshotStoreLike<T> {
  let current = init
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => current,
    set(next: T) {
      current = next
      for (const listener of [...listeners]) listener()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export type FieldKind = 'number' | 'text' | 'boolean' | 'choice'

export interface FieldDef {
  /** Top-level settings field, or a dotted `model.*` sub-field. */
  key: string
  kind: FieldKind
  /** Minimum accepted value for numeric fields. */
  min?: number
  /** Maximum accepted value for numeric fields. */
  max?: number
  /** Require an integer, matching the Host schema's step(1) fields. */
  integer?: boolean
  /** Treat min/max as exclusive bounds (e.g. a ratio strictly inside (0, 1)). */
  exclusive?: boolean
  /** Accepted values for choice fields. */
  options?: readonly string[]
}

/** One field as the card renders it. */
export interface FieldState {
  /** Draft text (`'true'/'false'` for booleans). */
  text: string
  /** Whether saving would leave a user-layer entry for this field. */
  overridden: boolean
  /** Whether the draft is not a value this field accepts, blocking the save. */
  invalid: boolean
}

/** Card-level state. */
export interface CardShellState {
  available: boolean
  writable: boolean
  dirty: boolean
  invalid: boolean
  saving: boolean
  failed: boolean
  /** At least one legacy write landed before the batch failed. */
  partial: boolean
}

export interface OmCardState extends CardShellState {
  fields: Record<string, FieldState>
  /** Host model-catalog request state behind the model dropdowns. */
  catalogStatus: 'idle' | 'loading' | 'ready' | 'error'
  /** Common ('') or the provider/model route whose thresholds are being edited. */
  thresholdScope: string
  /** Provider groups of the loaded model catalog; empty until ready. */
  catalog: readonly ModelCatalogGroup[]
  /** Stored model-scoped routes, including those removed from the live catalog. */
  thresholdScopes: readonly string[]
}

/** The actions the card's slot entry injects. */
export interface OmCardActions {
  edit(field: string, text: string): void
  selectThresholdScope(scope: string): void
  resetField(field: string): void
  save(): void
  discard(): void
  /** Reload the Host model catalog behind the model dropdowns. */
  retryCatalog(): void
}

export interface OmCardFace extends OmCardActions {
  hooks: {
    omCard: SnapshotStoreLike<OmCardState>
  }
}

type StagedEdit = { field: string; scope: string; text: string; clear: boolean }

/** Compare the Host-normalized model route by value, not object key order. */
function sameModelRoute(stored: unknown, expected: unknown): boolean {
  if (!stored || typeof stored !== 'object' || !expected || typeof expected !== 'object') return false
  const actual = stored as Record<string, unknown>
  const wanted = expected as Record<string, unknown>
  return actual.provider === wanted.provider
    && actual.id === wanted.id
    && actual.reasoningEffort === wanted.reasoningEffort
}

const MODEL_KEYS = ['model.provider', 'model.id', 'model.reasoningEffort'] as const

/** Every field the card edits, in display order. */
export const CARD_FIELDS: FieldDef[] = [
  { key: 'observeAfterTokens', kind: 'number', integer: true, min: 1 },
  { key: 'reflectAfterTokens', kind: 'number', integer: true, min: 1 },
  { key: 'observerChunkMaxTokens', kind: 'number', integer: true, min: 256 },
  { key: 'compactAfterTokens', kind: 'number', integer: true, min: 0 },
  { key: 'compactAfterTokensMode', kind: 'choice', options: ['calibrated', 'ratio'] },
  { key: 'compactAfterTokensRatio', kind: 'number', min: 0, max: 1, exclusive: true },
  { key: 'observationsPoolMaxTokens', kind: 'number', integer: true, min: 1 },
  { key: 'observationsPoolTargetTokens', kind: 'number', integer: true, min: 1 },
  { key: 'agentMaxTurns', kind: 'number', integer: true, min: 1 },
  { key: 'modelRequestTimeoutSeconds', kind: 'number', min: 0.001, max: 2_147_483.647 },
  { key: 'modelRequestMaxRetries', kind: 'number', integer: true, min: 0 },
  { key: 'modelRequestRetryBaseDelayMs', kind: 'number', integer: true, min: 0 },
  { key: 'modelRequestRetryMaxDelayMs', kind: 'number', integer: true, min: 0 },
  { key: 'modelRequestRetryJitterRatio', kind: 'number', min: 0, max: 1 },
  { key: 'passive', kind: 'boolean' },
  { key: 'showWorkerNotifications', kind: 'boolean' },
  { key: 'debugLog', kind: 'boolean' },
  { key: 'storageDir', kind: 'text' },
  { key: 'model.provider', kind: 'text' },
  { key: 'model.id', kind: 'text' },
  { key: 'model.reasoningEffort', kind: 'text' },
  { key: 'modelFallbackAfterFailures', kind: 'number', integer: true, min: 0 },
]

function readPath(source: unknown, key: string): unknown {
  if (!source || typeof source !== 'object') return undefined
  const parts = key.split('.')
  let current: unknown = source
  for (const part of parts) {
    if (!current || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

function hasPath(source: unknown, key: string): boolean {
  if (!source || typeof source !== 'object') return false
  const parts = key.split('.')
  let current: unknown = source
  for (const part of parts) {
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, part)) return false
    current = (current as Record<string, unknown>)[part]
  }
  return true
}

function readTimingValue(source: unknown, key: string): unknown {
  const direct = readPath(source, key)
  if (direct !== undefined) return direct
  if (key === 'modelRequestTimeoutSeconds') {
    const legacy = readPath(source, 'workerTimeoutMs')
    return typeof legacy === 'number' ? legacy / 1000 : 30
  }
  if (key === 'modelRequestMaxRetries') {
    const legacy = readPath(source, 'consolidationRetryMaxAttempts')
    return typeof legacy === 'number' ? legacy : 5
  }
  if (key === 'modelRequestRetryBaseDelayMs') {
    const legacy = readPath(source, 'consolidationRetryBaseDelayMs')
    return typeof legacy === 'number' ? legacy : 500
  }
  if (key === 'modelRequestRetryMaxDelayMs') {
    const legacy = readPath(source, 'consolidationRetryMaxDelayMs')
    return typeof legacy === 'number' ? legacy : 10_000
  }
  if (key === 'modelRequestRetryJitterRatio') return 0.1
  return undefined
}

/** Shared client guard matching resolveConfig's cross-field timer rule. */
export function retryDelayRangeInvalid(base: unknown, maximum: unknown): boolean {
  const baseValue = typeof base === 'number' ? base : 500
  const maximumValue = typeof maximum === 'number' ? maximum : 10_000
  return Number.isFinite(baseValue) && Number.isFinite(maximumValue) && maximumValue < baseValue
}

/** Effective model-scope value: explicit override, otherwise the common value. */
function scopedRoute(source: unknown, scope: string): Record<string, unknown> {
  const overrides = readPath(source, 'thresholdOverrides')
  if (overrides === undefined || typeof overrides !== 'object') return {}
  const route = Object.getOwnPropertyDescriptor(overrides, scope)?.value
  return route !== undefined && typeof route === 'object' && !Array.isArray(route) ? route as Record<string, unknown> : {}
}

function readScopedValue(source: unknown, scope: string, key: string): unknown {
  return Object.hasOwn(scopedRoute(source, scope), key)
    ? Object.getOwnPropertyDescriptor(scopedRoute(source, scope), key)?.value
    : readPath(source, key)
}

function storedScopedValue(source: unknown, scope: string, key: string): unknown {
  return Object.hasOwn(scopedRoute(source, scope), key)
    ? Object.getOwnPropertyDescriptor(scopedRoute(source, scope), key)?.value
    : readPath(source, key)
}

export class OmCardController {
  private readonly specs = new Map<string, FieldDef>()
  private readonly staged = new Map<string, StagedEdit>()
  private saving = false
  private failed = false
  private partial = false
  private catalogStatus: OmCardState['catalogStatus'] = 'idle'
  private catalog: readonly ModelCatalogGroup[] = []
  private thresholdScope = ''
  /** Bumps on every issued catalog request so a late response never wins. */
  private catalogGeneration = 0
  private disposed = false
  private readonly store: SnapshotStoreLike<OmCardState>
  private readonly unsubscribeScope: () => void

  constructor(
    private readonly scope: SettingsScopeLike,
    fields: FieldDef[],
    private readonly rpc?: CatalogRpcLike,
  ) {
    for (const field of fields) this.specs.set(field.key, field)
    this.store = createStore(this.projection())
    this.unsubscribeScope = scope.subscribe(() => this.publish())
    // The model dropdowns need the Host catalog; fetch it once up front so
    // expanding the card never waits on the wire.
    if (rpc !== undefined) void this.loadCatalog()
  }

  /**
   * Release the scope subscription. On DSH ≥0.1.7 the underlying form is
   * provider-owned and shared, so an undisposed controller leaks a listener
   * into it on every unload/HMR; the plugin's ctx.effect calls this.
   */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.catalogGeneration += 1
    this.unsubscribeScope()
  }

  inject(): OmCardFace {
    return {
      hooks: { omCard: this.store },
      edit: (field, text) => this.editField(field, text),
      selectThresholdScope: (scope) => {
        this.thresholdScope = scope
        this.publish()
      },
      resetField: (field) => this.stage(field, { text: '', clear: true }),
      save: () => void this.save(),
      discard: () => {
        if (this.staged.size === 0 && !this.failed) return
        this.staged.clear()
        this.failed = false
        this.partial = false
        this.publish()
      },
      retryCatalog: () => void this.loadCatalog(),
    }
  }

  /**
   * Stage one edit plus the cascade it implies:
   *
   * - Switching the compaction-threshold mode drops the staged draft of the
   *   threshold field the new mode hides, so a save can never write a
   *   parameter the mode makes inert.
   * - Changing the model provider blanks the staged model ID and reasoning
   *   effort (a route under the previous provider is meaningless under the
   *   new one); changing the model blanks the effort.
   */
  private editField(field: string, text: string): void {
    const scope = this.isThreshold(field) ? this.thresholdScope : ''
    this.staged.set(this.stageKey(field, scope), { field, scope, text, clear: false })
    if (field === 'compactAfterTokensMode') this.clearHiddenThresholdDrafts(scope, text)
    if (field === 'model.provider') {
      this.staged.set('model.id', { field: 'model.id', scope: '', text: '', clear: false })
      this.staged.set('model.reasoningEffort', { field: 'model.reasoningEffort', scope: '', text: '', clear: false })
    }
    if (field === 'model.id') {
      this.staged.set('model.reasoningEffort', { field: 'model.reasoningEffort', scope: '', text: '', clear: false })
    }
    this.failed = false
    this.partial = false
    this.publish()
  }

  private async loadCatalog(): Promise<void> {
    if (this.disposed || this.rpc === undefined || this.catalogStatus === 'loading') return
    const generation = ++this.catalogGeneration
    this.catalogStatus = 'loading'
    this.publish()
    let result: Awaited<ReturnType<CatalogRpcLike['call']>>
    try {
      result = await this.rpc.call('/api', 'models/catalog', { args: {} })
    } catch {
      // The RPC caller throws on transport failure (only business failures
      // arrive as {ok:false}). Without this catch the status would freeze at
      // 'loading' — and the guard above would brick retryCatalog() forever.
      if (generation !== this.catalogGeneration) return
      this.catalogStatus = 'error'
      this.publish()
      return
    }
    if (generation !== this.catalogGeneration) return
    if (result.ok) {
      this.catalog = parseModelCatalog(result.value)
      this.catalogStatus = 'ready'
    } else {
      this.catalogStatus = 'error'
    }
    this.publish()
  }

  /**
   * The threshold field the current mode draft hides. A save must not write
   * it: only the parameter the selected mode shows is effective.
   */
  private hiddenThresholdField(scope = this.thresholdScope, commonSnapshot?: unknown): string {
    const stagedMode = this.staged.get(this.stageKey('compactAfterTokensMode', scope))
    const mode = stagedMode === undefined
      ? this.format(this.readValue('compactAfterTokensMode', scope, commonSnapshot), 'compactAfterTokensMode')
      : stagedMode.clear
        // A model-scope reset falls back to the effective common setting.
        ? scope === ''
          ? this.format(this.readBase('compactAfterTokensMode'), 'compactAfterTokensMode')
          : this.format(this.readValue('compactAfterTokensMode', scope, commonSnapshot), 'compactAfterTokensMode')
        : stagedMode.text.trim()
    return mode === 'ratio' ? 'compactAfterTokens' : 'compactAfterTokensRatio'
  }

  /** Clear the parameter a changed mode hides in every scope inheriting it. */
  private clearHiddenThresholdDrafts(scope: string, modeText: string): void {
    const hidden = modeText.trim() === 'ratio' ? 'compactAfterTokens' : 'compactAfterTokensRatio'
    this.staged.delete(this.stageKey(hidden, scope))
    if (scope !== '') return
    for (const [key, edit] of this.staged) {
      if (edit.scope === '' || edit.field === 'compactAfterTokensMode') continue
      const modelMode = this.staged.get(this.stageKey('compactAfterTokensMode', edit.scope))
      if (edit.field === hidden && (modelMode === undefined || modelMode.clear)) this.staged.delete(key)
    }
  }

  private projection(): OmCardState {
    const snapshot = this.scope.getSnapshot()
    const fields: Record<string, FieldState> = {}
    for (const key of this.specs.keys()) fields[key] = this.fieldState(key)
    const delayOrderInvalid = retryDelayRangeInvalid(
      this.fieldState('modelRequestRetryBaseDelayMs').text === '' ? 0 : Number(this.fieldState('modelRequestRetryBaseDelayMs').text),
      this.fieldState('modelRequestRetryMaxDelayMs').text === '' ? 10_000 : Number(this.fieldState('modelRequestRetryMaxDelayMs').text),
    )
    if (delayOrderInvalid) {
      for (const key of ['modelRequestRetryBaseDelayMs', 'modelRequestRetryMaxDelayMs']) fields[key] = { ...fields[key], invalid: true }
    }
    return {
      available: snapshot.status === 'ready',
      writable: snapshot.writable,
      dirty: this.staged.size > 0,
      invalid: delayOrderInvalid || [...this.staged.values()].some(edit => !edit.clear && this.writeKind(edit.field, edit.text) === undefined),
      saving: this.saving,
      failed: this.failed,
      partial: this.partial,
      fields,
      catalogStatus: this.catalogStatus,
      catalog: this.catalog,
      thresholdScope: this.thresholdScope,
      thresholdScopes: Object.keys(readPath(this.scope.getSnapshot().value, 'thresholdOverrides') as Record<string, unknown> | undefined ?? {}).sort(),
    }
  }

  private fieldState(key: string): FieldState {
    const scope = this.isThreshold(key) ? this.thresholdScope : ''
    const staged = this.staged.get(this.stageKey(key, scope))
    if (staged === undefined) {
      return { text: this.format(this.readValue(key, scope), key), overridden: this.hasUserValue(key, scope), invalid: false }
    }
    if (staged.clear) {
      return {
        text: scope === '' ? staged.text : this.format(this.readCommonValue(key), key),
        overridden: false,
        invalid: false,
      }
    }
    return { text: staged.text, overridden: this.writeKind(key, staged.text) === 'set', invalid: this.writeKind(key, staged.text) === undefined }
  }

  private format(value: unknown, key: string): string {
    const spec = this.specs.get(key)
    if (spec?.kind === 'boolean') return value === true ? 'true' : 'false'
    if (typeof value === 'number') return String(value)
    if (typeof value === 'string') return value
    return ''
  }

  /** The write a draft performs: 'set', 'clear', or undefined when invalid. */
  private writeKind(key: string, text: string): 'set' | 'clear' | undefined {
    const spec = this.specs.get(key)
    const trimmed = text.trim()
    if (spec?.kind === 'boolean') {
      if (trimmed === 'true' || trimmed === 'false') return 'set'
      return undefined
    }
    if (trimmed === '') return 'clear'
    if (spec?.kind === 'number') {
      const parsed = Number(trimmed)
      if (!Number.isFinite(parsed) || (spec.integer === true && !Number.isInteger(parsed))) return undefined
      if (spec.min !== undefined && (spec.exclusive ? parsed <= spec.min : parsed < spec.min)) return undefined
      if (spec.max !== undefined && (spec.exclusive === true ? parsed >= spec.max : parsed > spec.max)) return undefined
      return 'set'
    }
    if (spec?.kind === 'choice') {
      return spec.options?.includes(trimmed) === true ? 'set' : undefined
    }
    return 'set'
  }

  private stage(key: string, edit: Pick<StagedEdit, 'text' | 'clear'>): void {
    // Staging an unchanged-at-clear value is still staged: the reset badge
    // previews the save rather than reporting stored state.
    const scope = this.isThreshold(key) ? this.thresholdScope : ''
    this.staged.set(this.stageKey(key, scope), { ...edit, field: key, scope })
    // Reset is a mode change too: drop the draft hidden by the base-layer
    // mode, otherwise an invisible invalid ratio/threshold can block Save.
    if (key === 'compactAfterTokensMode') this.clearHiddenThresholdDrafts(scope, this.format(this.readBase(key), key))
    this.failed = false
    this.partial = false
    this.publish()
  }

  private readValue(key: string, scope = '', commonSnapshot?: unknown): unknown {
    const source = this.scope.getSnapshot().value
    return scope === '' ? readTimingValue(source, key) : readScopedValue(commonSnapshot ?? source, scope, key)
  }

  private readCommonValue(key: string): unknown {
    const staged = this.staged.get(this.stageKey(key, ''))
    if (staged === undefined) return this.readValue(key)
    if (staged.clear) return this.format(this.readBase(key), key)
    const kind = this.writeKind(key, staged.text)
    if (kind === undefined || kind === 'clear') return undefined
    const spec = this.specs.get(key)
    return spec?.kind === 'number' ? Number(staged.text.trim()) : staged.text.trim()
  }

  private readBase(key: string): unknown {
    const scope = this.isThreshold(key) ? this.thresholdScope : ''
    const source = this.scope.getSnapshot().base
    return scope === '' ? readTimingValue(source, key) : readScopedValue(source, scope, key)
  }

  private isThreshold(key: string): boolean {
    return (THRESHOLD_CONFIG_KEYS as readonly string[]).includes(key)
  }

  private stageKey(key: string, scope: string): string {
    return scope === '' ? key : `${key}@${scope}`
  }

  private hasUserValue(key: string, scope: string): boolean {
    const user = this.scope.getSnapshot().user
    return scope === '' ? hasPath(user, key) : Object.hasOwn(scopedRoute(user, scope), key)
  }

  /** Read an actual dictionary route without splitting provider/model slashes. */
  private routeValue(source: unknown, scope: string): Record<string, unknown> {
    return { ...scopedRoute(source, scope) }
  }

  private publish(): void {
    this.store.set(this.projection())
  }

  /** Resolve the model object a save would write, or 'clear', or undefined when invalid. */
  private plannedModel(): { provider: string; id: string; reasoningEffort?: string } | 'clear' | undefined {
    const read = (key: string): string => {
      const staged = this.staged.get(key)
      if (staged) return staged.clear ? '' : staged.text.trim()
      return this.format(this.readValue(key), key).trim()
    }
    const provider = read('model.provider')
    const id = read('model.id')
    const reasoningEffort = read('model.reasoningEffort')
    if (provider === '' && id === '') return 'clear'
    if (provider === '' || id === '') return undefined
    return reasoningEffort === '' ? { provider, id } : { provider, id, reasoningEffort }
  }

  private async save(): Promise<void> {
    if (this.saving) return
    const snapshot = this.scope.getSnapshot()
    if (!snapshot.writable) return

    // Plan writes; any invalid draft blocks the whole save instead of being dropped.
    const plannedDelay = (key: string, fallback: number): number => {
      const staged = [...this.staged.values()].find(edit => edit.scope === '' && edit.field === key)
      if (staged === undefined) {
        const value = this.readValue(key)
        return typeof value === 'number' ? value : fallback
      }
      if (staged.clear) {
        const base = this.readBase(key)
        return typeof base === 'number' ? base : fallback
      }
      return this.writeKind(key, staged.text) === 'set' ? Number(staged.text) : Number.NaN
    }
    if (plannedDelay('modelRequestRetryMaxDelayMs', 10_000) < plannedDelay('modelRequestRetryBaseDelayMs', 500)) return
    const writes: { field: string; value: unknown }[] = []
    const clears: string[] = []
    const hiddenThreshold = this.hiddenThresholdField('')

    for (const [key, staged] of this.staged) {
      if (MODEL_KEYS.includes(staged.field as (typeof MODEL_KEYS)[number])) continue
      if (staged.scope !== '') continue
      const field = staged.field
      const legacyKey = field === 'modelRequestTimeoutSeconds'
        ? 'workerTimeoutMs'
        : field === 'modelRequestMaxRetries'
          ? 'consolidationRetryMaxAttempts'
          : field === 'modelRequestRetryBaseDelayMs'
            ? 'consolidationRetryBaseDelayMs'
            : field === 'modelRequestRetryMaxDelayMs'
              ? 'consolidationRetryMaxDelayMs'
              : undefined
      const migratingLegacy = legacyKey !== undefined && hasPath(snapshot.user, legacyKey)
      if (migratingLegacy) clears.push(legacyKey)
      // Only the threshold parameter the selected mode shows is effective;
      // a draft of the hidden one is never written.
      if (field === hiddenThreshold) continue
      if (staged.clear) {
        if (hasPath(snapshot.user, field)) clears.push(field)
        continue
      }
      const trimmed = staged.text.trim()
      const kind = this.writeKind(field, staged.text)
      if (kind !== 'clear' && trimmed === this.format(this.readValue(field), field).trim() && !migratingLegacy) continue
      if (kind === undefined) return
      if (kind === 'clear') clears.push(field)
      else {
        const spec = this.specs.get(field)
        writes.push({ field, value: spec?.kind === 'boolean' ? trimmed === 'true' : spec?.kind === 'number' ? Number(trimmed) : trimmed })
      }
    }

    const commonDraftSnapshot = {
      ...snapshot.value as Record<string, unknown>,
      ...Object.fromEntries(writes.filter(write => this.isThreshold(write.field)).map(write => [write.field, write.value])),
      ...Object.fromEntries(clears.filter(key => this.isThreshold(key)).map(key => [key, undefined])),
    }
    const overrideScopes = [...new Set([...this.staged.values()].map(edit => edit.scope).filter(scope => scope !== ''))]
    let overridesChanged = false
    const nextOverrides = { ...(readPath(snapshot.user, 'thresholdOverrides') as Record<string, unknown> | undefined) }
    for (const scope of overrideScopes) {
      const next = this.routeValue(snapshot.user, scope)
      const hidden = this.hiddenThresholdField(scope, commonDraftSnapshot)
      for (const staged of this.staged.values()) {
        if (staged.scope !== scope) continue
        const key = staged.field
        const kind = this.writeKind(key, staged.text)
        if (kind === undefined) return
        if (key === hidden) continue
        if (staged.clear || kind === 'clear') {
          if (Object.hasOwn(next, key)) {
            delete next[key]
            overridesChanged = true
          }
          continue
        }
        const trimmed = staged.text.trim()
        // Effective value after the common part of this same save: a new
        // override equal to the incoming common value is genuinely redundant.
        if (trimmed === this.format(storedScopedValue(commonDraftSnapshot, scope, key), key).trim()) continue
        const spec = this.specs.get(key)
        next[key] = spec?.kind === 'number' ? Number(trimmed) : trimmed
        overridesChanged = true
      }
      if (Object.keys(next).length === 0) delete nextOverrides[scope]
      else nextOverrides[scope] = next
    }
    if (overridesChanged) writes.push({ field: 'thresholdOverrides', value: nextOverrides })

    const modelTouched = MODEL_KEYS.some((key) => this.staged.has(key))
    if (modelTouched) {
      const model = this.plannedModel()
      if (model === undefined) return
      if (model === 'clear') {
        if (hasPath(snapshot.user, 'model')) clears.push('model')
      } else {
        writes.push({ field: 'model', value: model })
      }
    }

    if (writes.length === 0 && clears.length === 0) {
      // Every staged draft turned out a valid no-op (an unchanged value, or
      // a reset of a field that has no user-layer entry): converge — clear
      // the drafts instead of leaving the unsaved badge up with a dead save.
      this.staged.clear()
      this.publish()
      return
    }

    this.saving = true
    this.failed = false
    this.partial = false
    this.publish()
    try {
      if (this.scope.mutate !== undefined) {
        const ops: SettingsMutation[] = [
          ...clears.map((key): SettingsMutation => ({ op: 'unset', path: [key] })),
          ...writes.map((write): SettingsMutation => ({ op: 'set', path: [write.field], value: write.value })),
        ]
        // One Host validation + revision fence: no earlier field can commit
        // when a later field is refused.
        await this.scope.mutate(ops, snapshot.revision)
      } else {
        // Writes precede unsets on the non-atomic path. In particular, a
        // refused modern timing write must not delete the legacy value first;
        // if legacy cleanup fails after a successful write, the new value wins.
        for (const write of writes) await this.scope.set(write.field, write.value)
        for (const key of clears) await this.scope.unset(key)
      }
    } catch {
      // Re-read below: a legacy failure may be partial, and a transport
      // failure can happen after the Host actually accepted the batch.
    }
    // The Host is the only authority on acceptance: re-read the user layer
    // even after a rejection so partial legacy commits are reported honestly.
    const user = this.scope.getSnapshot().user
    let matched = 0
    for (const key of clears) {
      if (!hasPath(user, key)) matched += 1
    }
    for (const write of writes) {
      const stored = readPath(user, write.field)
      const matches = write.field === 'model'
        ? sameModelRoute(stored, write.value)
        : JSON.stringify(stored) === JSON.stringify(write.value)
      if (matches) matched += 1
    }
    const landed = matched === clears.length + writes.length
    if (landed) this.staged.clear()
    this.saving = false
    this.failed = !landed
    this.partial = !landed && matched > 0
    this.publish()
  }
}
