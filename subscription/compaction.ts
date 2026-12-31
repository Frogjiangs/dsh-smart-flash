/** 「上下文压缩档位」 (0.2.27): the context window declared to DSH, capped by the owner's preset, and where DSH then
 * compacts. A smaller window compacts earlier, so a cache miss re-reads less of the conversation. Routing never reads it. */
import { COMPACTION_PRESET_CAPS, DEFAULT_COMPACTION_PRESET, LIVE_MODEL, LIVE_PROVIDER, type CompactionPreset, type LiveCompaction } from './contracts.ts'
import { LIVE_CONTEXT_WINDOW } from './channels-helpers.ts'

export { LIVE_CONTEXT_WINDOW }
/** A missing reading is not evidence of an undersized model. The prepared call is still checked. */
export const belowMinimum = (size: unknown): boolean =>
  typeof size === 'number' && Number.isFinite(size) && size > 0 && size < LIVE_CONTEXT_WINDOW
export const SMALL_WINDOW = ['这个型号的上下文窗口小于 12.8 万 token，智能订阅无法使用',
  '请到 DSH「设置 → 模型」核对窗口大小，或换一个支持该型号的账号'] as const
/** Flash 1214 rejects larger requests before generation. The progress reminder belongs to the host. */
export const LIVE_MAX_OUTPUT = 393_216
/** Baseline for smaller contexts and callers without a resolved model window. */
export const LIVE_DEFAULT_MAX_TOKENS = 65_536
/** Up to 0.3, DSH compacts a conversation into what is left after the output it reserves and this margin of its own. With
 * nothing left it cannot compact at all, nor switch a longer conversation to this model (0.2.1 to 0.2.20 declared 128,000
 * and 65,536, which left nothing). */
export const HOST_MARGIN = 65_536
/** Use the full Flash 1214 allowance on million-token windows. Keep existing smaller presets intact. */
export function defaultOutput(window: number): number {
  if (window >= 1_000_000) return LIVE_MAX_OUTPUT
  return window - HOST_MARGIN - LIVE_DEFAULT_MAX_TOKENS >= HOST_MARGIN ? LIVE_DEFAULT_MAX_TOKENS : Math.max(8_192, Math.floor(window / 8))
}


/** The smallest real window of 128k or more among the lines in use, or 128k while none can be read. */
export function lineWindowOf(windows: Iterable<number> | undefined): number {
  const known = [...windows ?? []].filter(n => n >= LIVE_CONTEXT_WINDOW)
  return known.length ? Math.min(...known) : LIVE_CONTEXT_WINDOW
}

/** The window declared for that line window and preset: never above the line window, never below 128k. */
export function declaredContextWindow(lineMin: number, preset: CompactionPreset = DEFAULT_COMPACTION_PRESET): number {
  const actual = Number.isFinite(lineMin) && lineMin >= LIVE_CONTEXT_WINDOW ? Math.floor(lineMin) : LIVE_CONTEXT_WINDOW
  const cap = COMPACTION_PRESET_CAPS[preset]
  return cap === undefined ? actual : Math.max(LIVE_CONTEXT_WINDOW, Math.min(actual, cap))
}

/** Where this DSH starts compacting for `window` (`dsh-compaction-basic` resolveCompactSpec). Up to 0.3 that is
 * `min(0.8 * W, W - defaultOutput(W) - 65,536)`. From 0.4 on it is `min(0.9 * W, W - 32,768)`: DSH no longer sets the
 * whole output aside, it asks for a shorter answer when a long conversation leaves less room. */
export function compactionTriggerTokens(window: number, dshVersion: string, outputCap = Infinity, policy?: PressurePolicy): number {
  const safe = Number.isFinite(window) && window >= LIVE_CONTEXT_WINDOW ? Math.floor(window) : LIVE_CONTEXT_WINDOW
  const cap = Number.isFinite(outputCap) && outputCap > 0 ? Math.floor(outputCap) : Infinity
  const out = Math.min(defaultOutput(safe), cap)
  const ratio = policy?.thresholdRatio ?? 0.9
  const headroom = policy?.headroomTokens ?? 32_768
  return Math.floor(/^0\.[0-3]\./.test(dshVersion)
    ? Math.min(safe * 0.8, safe - out - HOST_MARGIN)
    : Math.min(safe * ratio, safe - (headroom < safe ? headroom : 32_768)))
}

/** `keeps`: DSH drops nothing under these settings, or what it drops depends on another model's window. */
type PressurePolicy = { thresholdRatio?: number; headroomTokens?: number; minSummaryTokens?: number; keeps?: boolean }
function pressurePolicy(value: unknown): PressurePolicy {
  if (!value || typeof value !== 'object') return {}
  const { thresholdRatio, headroomTokens, minSummaryTokens } = value as PressurePolicy
  const { auto, retainTail, maxTokens, maxSummaryOmissions, maxPressureFailures, summarizationProvider } = value as Record<string, unknown>
  return {
    ...typeof minSummaryTokens === 'number' && Number.isSafeInteger(minSummaryTokens) && minSummaryTokens > 0 ? { minSummaryTokens } : {},
    ...auto === false || retainTail === true || maxTokens !== undefined || maxSummaryOmissions === 0 || maxPressureFailures !== undefined || summarizationProvider ? { keeps: true } : {},
    ...typeof thresholdRatio === 'number' && thresholdRatio > 0 && thresholdRatio <= 1 ? { thresholdRatio } : {},
    ...typeof headroomTokens === 'number' && Number.isSafeInteger(headroomTokens) && headroomTokens >= 0 ? { headroomTokens } : {},
  }
}

/** What a summary request can hold: the window without the room DSH wants for the summary (16,384 tokens and a quarter of the
 * room as margin, output-cap.ts inputBudget) and without its instruction. */
export function summaryInputTokens(window: number, policy?: PressurePolicy): number | undefined {
  const min = policy?.minSummaryTokens ?? 16_384
  return policy?.keeps ? undefined : window - (min <= 98_304 ? Math.ceil(min * 4 / 3) : min + 32_768) - 175
}

type Sections = readonly { ns: unknown; value?: unknown }[]
interface CompactionHost {
  settings: { describe(options: { redactSecrets: true }): Sections }
  on(event: 'settings/document-updated', listener: (ns: unknown) => void, options?: { global: boolean }): unknown
}

/** Project the host's 0.4 pressure limits on the panel. Cache only the two numeric settings, never the settings document. */
export function createCompactionProjection(ctx: CompactionHost, version: string) {
  const enabled = version.startsWith('0.4.')
  let policies: Map<string, PressurePolicy> | undefined
  const invalidate = () => { policies = undefined }
  if (enabled) {
    ctx.on('settings/document-updated', ns => { if (String(ns) === 'compaction-basic') invalidate() })
    ctx.on('loader/volatile-update' as never, invalidate, { global: true })
  }
  function capture(sections: Sections) {
    const value = sections.find(row => String(row.ns) === 'compaction-basic')?.value
    const base = pressurePolicy(value)
    const overrides = (value as { modelPolicies?: unknown } | undefined)?.modelPolicies
    const next = new Map([['', base]])
    if (Array.isArray(overrides)) for (const row of overrides) {
      if (row?.provider === LIVE_PROVIDER && typeof row.model === 'string' && row.model) {
        next.set(row.model, { ...base, ...pressurePolicy(row) })
      }
    }
    policies = next
    return next
  }
  function project(status: LiveCompaction, model: string = LIVE_MODEL): LiveCompaction {
    if (!enabled) return status
    try {
      // A compaction-only change may invalidate this map without invalidating the providers.
      const current = policies ?? capture(ctx.settings.describe({ redactSecrets: true }))
      const policy = current.get(model) ?? current.get('')
      const summaryTokens = summaryInputTokens(status.declaredWindow, policy)
      return { ...status, triggerTokens: compactionTriggerTokens(status.declaredWindow, version, undefined, policy), ...summaryTokens === undefined ? {} : { summaryTokens } }
    } catch { return status }
  }
  return Object.assign(project, { capture: enabled ? capture : undefined })
}
