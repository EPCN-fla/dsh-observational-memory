import type { Observation, Reflection } from './types.ts'

/**
 * Deterministic, model-facing usage instructions prepended to every rendered
 * memory block. Kept in English: this text is model-facing canonical
 * instructions, not user-facing UI copy.
 */
const CONTEXT_USAGE_INSTRUCTIONS = `These are condensed memories from earlier in this session.

- Reflections: stable, long-lived facts about the user, project, decisions, and constraints. Reflection lines include ids in brackets.
- Observations: timestamped events from the conversation history, in chronological order. Observation lines include ids in brackets.

Treat these as past records. When entries conflict, the most recent observation reflects the latest known state. Work that prior observations describe as completed should not be redone unless the user explicitly asks to revisit it.

If the current preset offers recall and exact source context is needed, use the recall tool with the relevant observation or reflection id. This is especially useful when a reflection materially affects a decision or is too compressed to continue confidently. Do not use recall as broad search or inject raw source unless it is needed.`

export function observationToSummaryLine(observation: Observation): string {
  return `[${observation.id}] ${observation.timestamp} [${observation.relevance}] ${observation.content}`
}

export function reflectionToSummaryLine(reflection: Reflection): string {
  return `[${reflection.id}] ${reflection.content}`
}

/**
 * Render the memory block made visible to the agent. Returns an empty string
 * when there is nothing to show, so callers can delegate to the native path.
 * The renderer never rewrites memory content.
 */
export function renderSummary(reflections: Reflection[], observations: Observation[]): string {
  if (reflections.length === 0 && observations.length === 0) return ''

  const parts: string[] = [CONTEXT_USAGE_INSTRUCTIONS]
  if (reflections.length > 0) {
    parts.push(`## Reflections\n${reflections.map(reflectionToSummaryLine).join('\n')}`)
  }
  if (observations.length > 0) {
    parts.push(`## Observations\n${observations.map(observationToSummaryLine).join('\n')}`)
  }
  return parts.join('\n\n')
}
