/** Provider schedules and model coverage in the bundled catalog. */
import { getCatalogProfile, type PeakRule } from './catalog-0615.mjs'

export interface Rule {
  readonly zone: string
  readonly models: readonly string[]
  /** UTC, end exclusive. No hours: one rate all day. */
  readonly hours: readonly PeakRule[]
  readonly busy: number
  readonly calm: number
  /** Weekends too. Otherwise Monday to Friday. */
  readonly daily?: boolean
  /** True means confirmed off-peak on Chinese statutory holidays. */
  readonly holidays?: true | 'unconfirmed'
}

export const CHINA = 'Asia/Shanghai'
const UTC = 'UTC'

function double(id: string, zone: string, more: Partial<Rule> = {}): Rule {
  const plan = getCatalogProfile(id)!
  return { zone, models: plan.flash1214Ids, hours: plan.peakRules, busy: 2, calm: 1, ...more }
}
const flat = (zone: string, models: readonly string[]): Rule => ({ zone, models, hours: [], busy: 1, calm: 1 })
const each = (ids: readonly string[], rules: (id: string) => readonly Rule[]) => ids.map(id => [id, rules(id)] as const)

const BAILIAN_DEEPSEEK = ['deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash:1214', 'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash',
  'deepseek-v4-pro', 'deepseek-v4-pro-0813', 'deepseek-v4-flash-0731']

export const RULES: ReadonlyMap<string, readonly Rule[]> = new Map([
  // Weekdays by the UTC week. None of the three makes an exception for holidays.
  ...each(['opencode-go', 'command-code', 'ollama-cloud'], id => [double(id, UTC)]),
  // Step 5 doubles as well, but only DeepSeek is let off on public holidays. Some older CN subscriptions keep Step 5 at 1x.
  ...each(['stepfun-step-plan-cn', 'stepfun-step-plan-global'], id => [
    double(id, CHINA, { holidays: true }), double(id, CHINA, { models: ['step-5'] })]),
  // DeepSeek only. MiniMax has an off-peak offer for its own models too, whose hours are not on file.
  ...each(['minimax-m-plan-global'], id => [double(id, UTC, { holidays: true })]),
  // The CN archive supports the regular hours, not a region-specific holiday waiver.
  ...each(['minimax-m-plan-cn'], id => [double(id, UTC)]),
  // Credits. "Monday to Friday", with no word on holidays. The other models have one price all day.
  ...each(['tencent-tokenhub-personal'], id => [double(id, CHINA, { holidays: 'unconfirmed' }),
    flat(CHINA, ['hy4-flash', 'glm-5.4', 'kimi-k3.1-pro', 'minimax-m4', 'mimo-v2.6-flash', 'step-5'])]),
  // Personal and team plans, both regions. The night discount on some Qwen models is not on file.
  ...each(['qwen-token-plan-individual', 'qwen-token-plan-individual-cn', 'qwen-token-plan', 'qwen-token-plan-cn',
    'qwen-bailian-token-global', 'qwen-bailian-token-cn'], id => [double(id, CHINA, { models: BAILIAN_DEEPSEEK, holidays: true })]),
  // 0.8x from 00:00 to 08:00 in China, every day, for the whole plan.
  ...each(['mimo-cn-personal', 'mimo-sgp', 'mimo-ams'], id => [
    { zone: CHINA, models: getCatalogProfile(id)!.supportedModelIds, hours: [[0, 16]], busy: 1, calm: 0.8, daily: true }]),
  // "All six forms count toward your subscription at 1x, including during peak hours." The dated IDs are not among the six.
  ...each(['nanogpt-subscription'], id => [flat(UTC, getCatalogProfile(id)!.supportedModelIds.filter(m => m.includes('v4-flash-latest')))]),
])
