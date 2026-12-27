/** 把真实的一天放进来跑，所有事同时发生；怎么模拟、按什么判，见 busy-day.ts 开头。
 * 多跑：SF_BUSY_DAYS=100（可加 SF_BUSY_FROM=1001）。只看一局的全过程：SF_BUSY_TRACE=种子。 */
import { expect, it } from 'vitest'
import { busyDay } from './busy-day.ts'

const TRACE = process.env.SF_BUSY_TRACE, FROM = Number(TRACE ?? process.env.SF_BUSY_FROM ?? 1), DAYS = TRACE ? 1 : Number(process.env.SF_BUSY_DAYS ?? 3)

it(`忙的一天（${DAYS} 个种子）：不丢、不重发、停得住、不乱付费、不超上限、不插用户的队、不挨饿、收得干净、面板说实话`, async ({ task }) => {
  const days = [], trace: string[] = []
  Object.assign(task.meta, { days, trace })
  for (let seed = FROM; seed < FROM + DAYS; seed++) days.push(await busyDay(seed, { judgeStatus: true, ...TRACE ? { trace: (line: string) => trace.push(line) } : {} }))
  const wrong = days.flatMap(d => Object.entries(d.faults).map(([k, f]) => `种子 ${d.seed} · ${k}（${f.n} 次）· ${f.first}`))
  expect(wrong, wrong.join('\n')).toEqual([])
}, 600_000)
