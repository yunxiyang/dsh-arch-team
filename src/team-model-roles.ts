/** Professional roles whose LLM route follows the commander. */
export const TEAM_MODEL_FOLLOWERS = [
  'arch-team-explorer',
  'arch-team-searcher',
  'arch-team-executor',
  'arch-team-reviewer',
  'arch-team-operator',
] as const

export function presetFollowsCommanderModel(preset: unknown): boolean {
  return typeof preset === 'string' && (TEAM_MODEL_FOLLOWERS as readonly string[]).includes(preset)
}
