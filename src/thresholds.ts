import type { CompactAfterTokensMode } from './config.ts'

/** Threshold-section settings; all other configuration remains global. */
export const THRESHOLD_CONFIG_KEYS = [
  'observeAfterTokens',
  'reflectAfterTokens',
  'observerChunkMaxTokens',
  'compactAfterTokens',
  'compactAfterTokensMode',
  'compactAfterTokensRatio',
  'observationsPoolMaxTokens',
  'observationsPoolTargetTokens',
  'agentMaxTurns',
] as const

export type ThresholdConfigKey = (typeof THRESHOLD_CONFIG_KEYS)[number]

export interface ThresholdSettings {
  observeAfterTokens: number
  reflectAfterTokens: number
  observerChunkMaxTokens?: number
  compactAfterTokens: number
  compactAfterTokensMode: CompactAfterTokensMode
  compactAfterTokensRatio: number
  observationsPoolMaxTokens: number
  observationsPoolTargetTokens?: number
  agentMaxTurns: number
}

export type ThresholdOverrides = Partial<ThresholdSettings>

export interface ThresholdModelTarget {
  provider: string
  model: string
}

/** Dictionary key for one provider-qualified model route. */
export function thresholdOverrideKey(provider: string, model: string): string {
  return `${provider}/${model}`
}

/**
 * Overlay only the fields explicitly present for this model. In particular, a
 * blank/missing model field does not erase the common value: every threshold
 * falls back independently, including optional chunk and pool-target values.
 */
export function effectiveThresholds<T extends ThresholdSettings>(
  config: T & { thresholdOverrides?: Record<string, ThresholdOverrides> },
  target: ThresholdModelTarget | undefined,
): T {
  if (target === undefined || config.thresholdOverrides === undefined) return config
  const key = thresholdOverrideKey(target.provider, target.model)
  const overrides = Object.hasOwn(config.thresholdOverrides, key)
    ? Object.getOwnPropertyDescriptor(config.thresholdOverrides, key)?.value as ThresholdOverrides | undefined
    : undefined
  return overrides === undefined ? config : { ...config, ...overrides }
}
