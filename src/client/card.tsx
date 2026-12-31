/**
 * The Observational Memory settings card: the configuration form on this
 * package's Plugins-page detail view (DSH ≥0.1.7), or one expandable card
 * under Settings → Plugins → Plugin configuration on DSH 0.1.5. Owns its
 * chrome and controls (the bundle-purity gate forbids importing the shipped
 * cards' components).
 */
import { useEffect, useId, useRef, useState } from 'react'
import type { LocaleKey } from './locales.ts'
import type { OmCardFace, OmCardState } from './controller.ts'
import css from './card.module.css'

export type Translate = (key: LocaleKey) => string

/** The official ic_ds_chevron_down_outline_14 icon (verbatim path). */
function ChevronIcon(props: { open: boolean }) {
  return (
    <span className={props.open ? `${css.chevron} ${css.chevronOpen}` : css.chevron} aria-hidden="true">
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path
          d="M11.8486 5.5L11.4238 5.92383L8.69727 8.65137C8.44157 8.90706 8.21562 9.13382 8.01172 9.29785C7.79912 9.46883 7.55595 9.61756 7.25 9.66602C7.08435 9.69222 6.91565 9.69222 6.75 9.66602C6.44405 9.61756 6.20088 9.46883 5.98828 9.29785C5.78438 9.13382 5.55843 8.90706 5.30273 8.65137L2.57617 5.92383L2.15137 5.5L3 4.65137L3.42383 5.07617L6.15137 7.80273C6.42595 8.07732 6.59876 8.24849 6.74023 8.3623C6.87291 8.46904 6.92272 8.47813 6.9375 8.48047C6.97895 8.48703 7.02105 8.48703 7.0625 8.48047C7.07728 8.47813 7.12709 8.46904 7.25977 8.3623C7.40124 8.24849 7.57405 8.07732 7.84863 7.80273L10.5762 5.07617L11 4.65137L11.8486 5.5Z"
          fill="currentColor"
        />
      </svg>
    </span>
  )
}

/** Props the slot renderer composes for the card. */
export interface ObservationalMemoryCardProps {
  /** List item in the legacy settings list; a div on the plugin detail page. */
  as?: 'li' | 'div'
  t: Translate
  /** Selector hook synthesized from the inject face's `hooks.omCard` store. */
  useOmCard: <S>(selector: (state: OmCardState) => S) => S
  edit: OmCardFace['edit']
  resetField: OmCardFace['resetField']
  save: OmCardFace['save']
  discard: OmCardFace['discard']
  retryCatalog: OmCardFace['retryCatalog']
  selectThresholdScope: OmCardFace['selectThresholdScope']
}

interface NumberFieldDef {
  key: string
  labelKey: LocaleKey
  hintKey: LocaleKey
}

/** Number fields rendered above the compaction-threshold mode switch. */
const TOP_NUMBER_FIELDS: NumberFieldDef[] = [
  { key: 'observeAfterTokens', labelKey: 'field.observeAfterTokens', hintKey: 'field.observeAfterTokensHint' },
  { key: 'reflectAfterTokens', labelKey: 'field.reflectAfterTokens', hintKey: 'field.reflectAfterTokensHint' },
  { key: 'observerChunkMaxTokens', labelKey: 'field.observerChunkMaxTokens', hintKey: 'field.observerChunkMaxTokensHint' },
]

/** Number fields rendered below the mode-dependent compaction threshold. */
const BOTTOM_NUMBER_FIELDS: NumberFieldDef[] = [
  { key: 'observationsPoolMaxTokens', labelKey: 'field.observationsPoolMaxTokens', hintKey: 'field.observationsPoolMaxTokensHint' },
  { key: 'observationsPoolTargetTokens', labelKey: 'field.observationsPoolTargetTokens', hintKey: 'field.observationsPoolTargetTokensHint' },
  { key: 'agentMaxTurns', labelKey: 'field.agentMaxTurns', hintKey: 'field.agentMaxTurnsHint' },
]

/** The threshold field each compaction-threshold mode shows; the other is inert. */
const MODE_THRESHOLD_FIELD: Record<string, NumberFieldDef> = {
  calibrated: { key: 'compactAfterTokens', labelKey: 'field.compactAfterTokens', hintKey: 'field.compactAfterTokensHint' },
  ratio: { key: 'compactAfterTokensRatio', labelKey: 'field.compactAfterTokensRatio', hintKey: 'field.compactAfterTokensRatioHint' },
}

const MODE_FIELD: { key: string; labelKey: LocaleKey; hintKey: LocaleKey; options: readonly string[] } = {
  key: 'compactAfterTokensMode',
  labelKey: 'field.compactAfterTokensMode',
  hintKey: 'field.compactAfterTokensModeHint',
  options: ['calibrated', 'ratio'],
}

const ADVANCED_NUMBER_FIELDS: NumberFieldDef[] = [
  { key: 'modelRequestTimeoutSeconds', labelKey: 'field.modelRequestTimeoutSeconds', hintKey: 'field.modelRequestTimeoutSecondsHint' },
  { key: 'modelRequestMaxRetries', labelKey: 'field.modelRequestMaxRetries', hintKey: 'field.modelRequestMaxRetriesHint' },
  { key: 'modelRequestRetryBaseDelayMs', labelKey: 'field.modelRequestRetryBaseDelayMs', hintKey: 'field.modelRequestRetryBaseDelayMsHint' },
  { key: 'modelRequestRetryMaxDelayMs', labelKey: 'field.modelRequestRetryMaxDelayMs', hintKey: 'field.modelRequestRetryMaxDelayMsHint' },
  { key: 'modelRequestRetryJitterRatio', labelKey: 'field.modelRequestRetryJitterRatio', hintKey: 'field.modelRequestRetryJitterRatioHint' },
]

const BOOLEAN_FIELDS: { key: string; labelKey: LocaleKey; hintKey: LocaleKey }[] = [
  { key: 'passive', labelKey: 'field.passive', hintKey: 'field.passiveHint' },
  { key: 'showWorkerNotifications', labelKey: 'field.showWorkerNotifications', hintKey: 'field.showWorkerNotificationsHint' },
  { key: 'debugLog', labelKey: 'field.debugLog', hintKey: 'field.debugLogHint' },
]

function ValueField(props: {
  id: string
  label: string
  hint: string
  text: string
  overridden: boolean
  invalid: boolean
  overriddenLabel: string
  resetLabel: string
  invalidLabel: string
  disabled: boolean
  onEdit: (text: string) => void
  onReset: () => void
}) {
  return (
    <div className={css.field}>
      <div className={css.head}>
        <label className={css.label} htmlFor={props.id}>{props.label}</label>
        {props.overridden ? (
          <span className={css.badges}>
            <span className={css.tag}>{props.overriddenLabel}</span>
            <button type="button" className={css.reset} disabled={props.disabled} onClick={props.onReset}>
              {props.resetLabel}
            </button>
          </span>
        ) : null}
      </div>
      <input
        id={props.id}
        className={props.invalid ? css.inputInvalid : css.input}
        type="text"
        value={props.text}
        disabled={props.disabled}
        aria-invalid={props.invalid || undefined}
        onChange={(event) => props.onEdit(event.target.value)}
      />
      <p className={props.invalid ? css.invalid : css.hint}>{props.invalid ? props.invalidLabel : props.hint}</p>
    </div>
  )
}

function ChoiceField(props: {
  id: string
  label: string
  hint: string
  text: string
  options: readonly string[]
  overridden: boolean
  overriddenLabel: string
  resetLabel: string
  disabled: boolean
  onEdit: (text: string) => void
  onReset: () => void
}) {
  return (
    <div className={css.field}>
      <div className={css.head}>
        <label className={css.label} htmlFor={props.id}>{props.label}</label>
        {props.overridden ? (
          <span className={css.badges}>
            <span className={css.tag}>{props.overriddenLabel}</span>
            <button type="button" className={css.reset} disabled={props.disabled} onClick={props.onReset}>
              {props.resetLabel}
            </button>
          </span>
        ) : null}
      </div>
      <select
        id={props.id}
        className={css.input}
        value={props.text}
        disabled={props.disabled}
        onChange={(event) => props.onEdit(event.target.value)}
      >
        {props.options.map((option) => (
          <option key={option} value={option}>{option}</option>
        ))}
      </select>
      <p className={css.hint}>{props.hint}</p>
    </div>
  )
}

function ToggleField(props: {
  id: string
  label: string
  hint: string
  checked: boolean
  overridden: boolean
  overriddenLabel: string
  resetLabel: string
  disabled: boolean
  onEdit: (checked: boolean) => void
  onReset: () => void
}) {
  return (
    <div className={css.fieldRow}>
      <input
        id={props.id}
        className={css.checkbox}
        type="checkbox"
        checked={props.checked}
        disabled={props.disabled}
        onChange={(event) => props.onEdit(event.target.checked)}
      />
      <div className={css.rowText}>
        <div className={css.head}>
          <label className={css.label} htmlFor={props.id}>{props.label}</label>
          {props.overridden ? (
            <span className={css.badges}>
              <span className={css.tagInline}>{props.overriddenLabel}</span>
              <button type="button" className={css.reset} disabled={props.disabled} onClick={props.onReset}>
                {props.resetLabel}
              </button>
            </span>
          ) : null}
        </div>
        <p className={css.hint}>{props.hint}</p>
      </div>
    </div>
  )
}

/** One option of a model-cascade dropdown. */
interface SelectOption {
  value: string
  label: string
}

/**
 * Keep the currently stored value selectable even when the live catalog no
 * longer advertises it, so a vanished route is shown (and clearable) rather
 * than silently dropped from the draft.
 */
function withCurrent(options: readonly SelectOption[], current: string, unavailableLabel: string): SelectOption[] {
  if (current !== '' && !options.some((option) => option.value === current)) {
    return [...options, { value: current, label: `${current} (${unavailableLabel})` }]
  }
  return [...options]
}

function named(id: string, name: string): string {
  return name === id ? id : `${name} (${id})`
}

/** One dropdown of the provider → model → reasoning-effort cascade. */
function ModelSelect(props: {
  id: string
  label: string
  value: string
  options: readonly SelectOption[]
  disabled: boolean
  invalid?: boolean
  onEdit: (value: string) => void
}) {
  return (
    <div className={css.modelField}>
      <label className={css.label} htmlFor={props.id}>{props.label}</label>
      <select
        id={props.id}
        className={props.invalid === true ? css.inputInvalid : css.input}
        value={props.value}
        disabled={props.disabled}
        aria-invalid={props.invalid === true || undefined}
        onChange={(event) => props.onEdit(event.target.value)}
      >
        {props.options.map((option) => (
          <option key={option.value === '' ? '__blank__' : option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
    </div>
  )
}

export function ObservationalMemoryCard(props: ObservationalMemoryCardProps) {
  const { t } = props
  const state = props.useOmCard((snapshot) => snapshot)
  const [open, setOpen] = useState(false)
  const bodyId = useId()
  const Root = props.as ?? 'li'
  const expanded = open
  const saveRequested = useRef(false)

  // Collapse only after a Host-confirmed save; a failed write keeps its
  // diagnostics and drafts visible for correction.
  useEffect(() => {
    if (!saveRequested.current || state.saving) return
    if (state.failed) {
      saveRequested.current = false
      return
    }
    // A scope notification can publish an intermediate dirty state. Keep the
    // request armed until the Host-confirmed write clears the staged drafts.
    if (state.dirty) return
    saveRequested.current = false
    setOpen(false)
  }, [state.dirty, state.failed, state.saving])

  if (!state.available) return null

  // Inputs stay locked while a save is in flight: the successful save clears
  // the staged drafts, and anything typed into an enabled field mid-flight
  // would be silently wiped with them.
  const disabled = !state.writable || state.saving
  const modelInvalid =
    (state.fields['model.provider']?.text.trim() === '') !== (state.fields['model.id']?.text.trim() === '')
  const blocked = !state.dirty || state.invalid || state.saving || modelInvalid
  const requestSave = (): void => {
    // React may batch the saving and completion snapshots, so observing
    // `saving` in an effect is not a reliable save-start signal.
    saveRequested.current = true
    props.save()
  }

  // Only the threshold parameter the selected mode shows is rendered (and
  // effective); the other stays hidden whatever it is set to.
  const thresholdMode = state.fields.compactAfterTokensMode?.text === 'ratio' ? 'ratio' : 'calibrated'
  const thresholdField = MODE_THRESHOLD_FIELD[thresholdMode]

  const renderNumberField = (field: NumberFieldDef) => (
    <ValueField
      key={field.key}
      id={`om-${field.key}`}
      label={t(field.labelKey)}
      hint={t(field.hintKey)}
      overriddenLabel={t('state.overridden')}
      resetLabel={t(state.thresholdScope === '' ? 'action.reset' : 'action.resetThresholdOverride')}
      invalidLabel={t(field.key === 'compactAfterTokensRatio'
        ? 'state.invalidRatio'
        : field.key === 'modelRequestRetryJitterRatio'
          ? 'state.invalidJitter'
          : (field.key === 'modelRequestRetryBaseDelayMs' || field.key === 'modelRequestRetryMaxDelayMs')
            ? 'state.invalidRetryDelayOrder'
            : 'state.invalidNumber')}
      disabled={disabled}
      {...state.fields[field.key]}
      onEdit={(text) => props.edit(field.key, text)}
      onReset={() => props.resetField(field.key)}
    />
  )

  // Provider → model → reasoning-effort cascade over the Host model catalog:
  // a downstream dropdown stays empty while its upstream pick is unset.
  const providerText = state.fields['model.provider']?.text ?? ''
  const modelText = state.fields['model.id']?.text ?? ''
  const effortText = state.fields['model.reasoningEffort']?.text ?? ''
  const group = state.catalog.find((entry) => entry.id === providerText)
  const modelEntry = group?.models.find((entry) => entry.id === modelText)
  const unavailableLabel = t('state.optionUnavailable')
  const providerOptions = withCurrent(
    [
      { value: '', label: t('field.modelFollowSession') },
      ...state.catalog.map((entry) => ({ value: entry.id, label: named(entry.id, entry.name) })),
    ],
    providerText,
    unavailableLabel,
  )
  const modelOptions = providerText === ''
    ? []
    : withCurrent(
      [
        { value: '', label: t('field.modelSelect') },
        ...(group?.models ?? []).map((entry) => ({ value: entry.id, label: named(entry.id, entry.name) })),
      ],
      modelText,
      unavailableLabel,
    )
  const effortOptions = modelText === ''
    ? []
    : withCurrent(
      [
        { value: '', label: t('field.modelEffortDefault') },
        ...(modelEntry?.reasoning?.efforts ?? []).map((entry) => ({ value: entry.id, label: named(entry.id, entry.name) })),
      ],
      effortText,
      unavailableLabel,
    )

  return (
    <Root className={expanded ? `${css.card} ${css.cardOpen}` : css.card}>
      <button
        type="button"
        className={css.header}
        aria-expanded={open}
        aria-label={`${t(open ? 'state.collapse' : 'state.expand')}: ${t('card.title')}${state.dirty ? `; ${t('state.unsaved')}` : ''}`}
        aria-controls={open ? bodyId : undefined}
        onClick={() => setOpen(!open)}
      >
        <span className={css.headText}>
          <span className={css.name}>{t('card.title')}</span>
          <span className={css.description}>{t('card.description')}</span>
        </span>
        {state.dirty ? <span className={css.tag}>{t('state.unsaved')}</span> : null}
        <ChevronIcon open={open} />
      </button>
      {expanded ? (
        <div id={bodyId} className={css.body}>
          {!state.writable ? <p className={css.readOnly} role="status">{t('state.readOnly')}</p> : null}

          <h4 className={css.section}>{t('section.thresholds')}</h4>
          <div className={css.scopeField}>
            <label className={css.label} htmlFor="om-thresholdScope">{t('field.thresholdScope')}</label>
            <select
              id="om-thresholdScope"
              className={css.input}
              value={state.thresholdScope}
              disabled={disabled}
              onChange={(event) => props.selectThresholdScope(event.target.value)}
            >
              <option value="">{t('field.thresholdScopeCommon')}</option>
              {state.catalog.map(provider => (
                <optgroup key={provider.id} label={named(provider.id, provider.name)}>
                  {provider.models.map(model => {
                    const value = `${provider.id}/${model.id}`
                    return <option key={value} value={value}>{named(model.id, model.name)}</option>
                  })}
                </optgroup>
              ))}
              {state.thresholdScopes.filter(scope => !state.catalog.some(provider => provider.models.some(model => `${provider.id}/${model.id}` === scope))).map(scope => (
                <option key={scope} value={scope}>{scope} ({unavailableLabel})</option>
              ))}
              {!state.thresholdScopes.includes(state.thresholdScope) ? withCurrent([], state.thresholdScope, unavailableLabel).map(option => (
                <option key={option.value} value={option.value}>{option.label}</option>
              )) : null}
            </select>
            <p className={css.hint}>{t(state.thresholdScope === '' ? 'field.thresholdScopeCommonHint' : 'field.thresholdScopeModelHint')}</p>
            {state.catalogStatus === 'loading' ? <p className={css.hint}>{t('state.catalogLoading')}</p> : null}
            {state.catalogStatus === 'error' ? (
              <p className={css.invalid}>
                {t('state.catalogFailed')}{' '}
                <button type="button" className={css.reset} disabled={disabled} onClick={props.retryCatalog}>
                  {t('action.retry')}
                </button>
              </p>
            ) : null}
          </div>
          {TOP_NUMBER_FIELDS.map(renderNumberField)}
          <ChoiceField
            id={`om-${MODE_FIELD.key}`}
            label={t(MODE_FIELD.labelKey)}
            hint={t(MODE_FIELD.hintKey)}
            options={MODE_FIELD.options}
            overriddenLabel={t('state.overridden')}
            resetLabel={t(state.thresholdScope === '' ? 'action.reset' : 'action.resetThresholdOverride')}
            disabled={disabled}
            text={thresholdMode}
            overridden={state.fields[MODE_FIELD.key]?.overridden ?? false}
            onEdit={(text) => props.edit(MODE_FIELD.key, text)}
            onReset={() => props.resetField(MODE_FIELD.key)}
          />
          {renderNumberField(thresholdField)}
          {BOTTOM_NUMBER_FIELDS.map(renderNumberField)}

          <h4 className={css.section}>{t('section.model')}</h4>
          <p className={css.hint}>{t('field.modelHint')}</p>
          {state.catalogStatus === 'loading' ? <p className={css.hint}>{t('state.catalogLoading')}</p> : null}
          {state.catalogStatus === 'error' ? (
            <p className={css.invalid}>
              {t('state.catalogFailed')}{' '}
              <button type="button" className={css.reset} disabled={disabled} onClick={props.retryCatalog}>
                {t('action.retry')}
              </button>
            </p>
          ) : null}
          <div className={css.modelRow}>
            <ModelSelect
              id="om-model.provider"
              label={t('field.modelProvider')}
              value={providerText}
              options={providerOptions}
              disabled={disabled}
              invalid={modelInvalid}
              onEdit={(value) => props.edit('model.provider', value)}
            />
            <ModelSelect
              id="om-model.id"
              label={t('field.modelId')}
              value={modelText}
              options={modelOptions}
              disabled={disabled || providerText === ''}
              invalid={modelInvalid}
              onEdit={(value) => props.edit('model.id', value)}
            />
            <ModelSelect
              id="om-model.reasoningEffort"
              label={t('field.modelReasoningEffort')}
              value={effortText}
              options={effortOptions}
              disabled={disabled || modelText === ''}
              onEdit={(value) => props.edit('model.reasoningEffort', value)}
            />
          </div>
          {modelInvalid ? <p className={css.invalid}>{t('state.invalidModel')}</p> : null}
          {renderNumberField({
            key: 'modelFallbackAfterFailures',
            labelKey: 'field.modelFallbackAfterFailures',
            hintKey: 'field.modelFallbackAfterFailuresHint',
          })}

          <h4 className={css.section}>{t('section.advanced')}</h4>
          {ADVANCED_NUMBER_FIELDS.map(renderNumberField)}
          {BOOLEAN_FIELDS.map((field) => (
            <ToggleField
              key={field.key}
              id={`om-${field.key}`}
              label={t(field.labelKey)}
              hint={t(field.hintKey)}
              checked={state.fields[field.key]?.text === 'true'}
              overridden={state.fields[field.key]?.overridden ?? false}
              overriddenLabel={t('state.overridden')}
              resetLabel={t('action.reset')}
              disabled={disabled}
              onEdit={(checked) => props.edit(field.key, String(checked))}
              onReset={() => props.resetField(field.key)}
            />
          ))}
          <ValueField
            id="om-storageDir"
            label={t('field.storageDir')}
            hint={t('field.storageDirHint')}
            overriddenLabel={t('state.overridden')}
            resetLabel={t('action.reset')}
            invalidLabel={t('state.invalidNumber')}
            disabled={disabled}
            {...state.fields.storageDir}
            onEdit={(text) => props.edit('storageDir', text)}
            onReset={() => props.resetField('storageDir')}
          />

          <div className={css.footer}>
            {state.failed ? <p className={css.failed} role="status">{t(state.partial ? 'state.savePartial' : 'state.saveFailed')}</p> : null}
            <button
              type="button"
              className={css.discard}
              disabled={!state.dirty || state.saving}
              onClick={props.discard}
            >
              {t('action.discard')}
            </button>
            <button type="button" className={css.save} disabled={disabled || blocked} onClick={requestSave}>
              {t(state.saving ? 'action.saving' : 'action.save')}
            </button>
          </div>
        </div>
      ) : null}
    </Root>
  )
}

/**
 * The DSH ≥0.1.7 plugin-manager bundle-configuration entry: the bundle's own
 * page renders it between the description and the rows, always with
 * `view: 'page'` (`summary` is the contract-shared one-liner fallback).
 * Older hosts never declare the slot, so this component is only ever
 * rendered there.
 */
export function ObservationalMemoryBundleConfig(props: ObservationalMemoryCardProps & { view: 'summary' | 'page' }) {
  if (props.view === 'summary') return <>{props.t('card.description')}</>
  return <ObservationalMemoryCard {...props} as="div" />
}
