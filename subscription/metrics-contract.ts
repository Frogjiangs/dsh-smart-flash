/** Wire types for route performance, cached input and recorded usage. */
export type LiveGroupSpeed={
  ttftMs:number
  estMs:number
  samples:number
  updatedAt:number
  ready:boolean
  tokPerSec?:number
  quality?:'ok'|'degraded'
  qualityReason?:'tps'|'ttft'
}
export type LiveGroupCache={
  /** Weighted cache-read hit ratio 0..100 across the last 20 measured main requests. */
  hitPct:number
  samples:number
  /** Missing reads in the window. When present, hitPct is a lower bound. */
  unreported?:number
  /** True only with complete reporting, samples >= 5 and hitPct < 95. */
  bleed?:boolean
}

export type SavingsRow={provider:string;read:number;saved:number;warm:number;rescued:number}
export type LiveSavings={month:SavingsRow[];week:SavingsRow[];tools?:ToolUsage[];unsaved?:'lock'|'write'}
/** Requests only, keep-warm is not in it. `input`: all that was read, `read`: the part of it from the cache.
 * `cost`: at DeepSeek's own off-peak price. Nobody was charged this. */
export type UsageCount={input:number;read:number;output:number;cost:number}
/** Without `account`: it is not in the plan any more. */
export type UsageAccount={provider:string;account?:{id:string;route:string;group:string;label:string};today:UsageCount;month:UsageCount}
/** `tool`: connected now. `gone`: every tool that was disconnected. `before`: counted before 0.9.2, so only `read` is known. */
export type ToolUsage={kind:'tool'|'dsh'|'gone'|'before';tools:string[];today:UsageCount;month:UsageCount;accounts:UsageAccount[]}
