/** Manual models for MiMo, Qianfan and Bailian accounts whose local catalog omits Flash 1214.
 * The router decides eligibility separately. Report only the next action that could help. */
import { DEFAULT_REGISTRY, modelKey } from './channels.ts'
import type { None } from './choose.ts'
import type { LiveStatus } from './contracts.ts'
import { READ_REFUSED } from './line-health.ts'
import type { Line, LinesState } from './lines-state.ts'
import { catalogSubscriptionPlanOf, isUnverifiablePlan } from './profiles/builtin.ts'
import { readHold } from './quota-adapters/read-hold.mjs'

/** `add`: DSH has none of the plan's models. `fault`: its key or account was refused, which comes first. `choose`: one is ticked. */
type ManualStep = NonNullable<LiveStatus['manual']> | 'fault' | 'consent'

/** Undefined for another model, another plan, or an account whose entry in DSH does not fit the plan. */
export function manualStep(state: LinesState, line: Line, model: string | undefined): ManualStep | undefined {
  const { route } = line.ep, plan = DEFAULT_REGISTRY.get(route)?.catalog
  if (model !== undefined || !plan || (plan.flash1214Ids.length > 0 && plan.overageConsent !== 'bailian-personal-plan')
    || !catalogSubscriptionPlanOf(route)?.joinable
    || state.problem(line) !== 'MODEL_NOT_CONFIGURED') return
  const ticked = (state.d.models?.() ?? []).some(id => state.problem(line, id) === undefined)
  if (!ticked) {
    // A bad URL, empty catalog or typo alone does not make a Bailian account manual-only.
    let allAbsent = true
    const available = plan.supportedModelIds.some(id => {
      const problem = state.problem(line, modelKey(id))
      if (problem !== 'MODEL_ABSENT') allAbsent = false
      return problem === undefined
    })
    if (!available) return !plan.flash1214Ids.length && allAbsent ? 'add' : undefined
  }
  const why = line.meter?.readFailed ? line.meter.reason ?? '' : '', refused = line.answered ? undefined : READ_REFUSED[why]
  const quota = state.d.registry.get(route)?.quota
  if (line.acct.paused || readHold(why, quota) || (refused && (refused === 'key' || quota !== 'none'))) return 'fault'
  return state.needsConsent(line) ? 'consent' : ticked ? 'choose' : 'tick'
}

/** A missing 1214 can mean "pick a different model" or "this plan cannot be used at all".
 * Let holdOf explain these cases. Keep real model failures on other accounts. */
export function withoutManual(state: LinesState, none: None, model: string | undefined): None {
  if (none.why !== 'paused') return none
  const lines = none.lines.filter(({ id, paused }) => {
    const line = paused === 'model' ? state.lines.get(id) : undefined
    return !line || (!isUnverifiablePlan(line.ep.route) && !manualStep(state, line, model))
  })
  return lines.length ? { ...none, lines } : { why: 'off' }
}

const NO_FLASH = '当前账号用不了 Flash 1214，请手动选择模型'
/** What the chat says (panel-view.ts). DSH lists the same models once more under the account itself: those skip Smart Flash. */
export const MANUAL_WORDS = {
  choose: [NO_FLASH, '请在输入栏的模型菜单里，选「智能订阅」下面你勾选过的模型，再发一次'],
  tick: [NO_FLASH, '请点输入栏的闪电，到「管理线路和账号」的「模型菜单里放哪些」勾选一个，再到模型菜单的「智能订阅」下面选它'],
  consent: ['订阅账号还没确认，确认后还要手动选模型', '请点输入栏的闪电，到「管理线路和账号」勾上它的确认，再勾选要用的模型，然后到模型菜单的「智能订阅」下面选它'],
  add: ['开着的套餐不能用 Flash 1214，DSH 里也没有它的其他模型', '请到 DSH「设置 → 模型」给这个账号加上套餐支持的模型，再到「管理线路和账号」勾选'],
} as const satisfies Readonly<Record<Exclude<ManualStep, 'fault'>, readonly [string, string]>>
