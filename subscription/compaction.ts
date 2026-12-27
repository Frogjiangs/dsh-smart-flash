/** 「上下文压缩档位」 (0.2.27): the context window declared to DSH, capped by the owner's preset, and where DSH then
 * compacts. A smaller window compacts earlier, so a cache miss re-reads less of the conversation. Routing never reads it. */
import { COMPACTION_PRESET_CAPS, DEFAULT_COMPACTION_PRESET, type CompactionPreset } from './contracts.ts'

/** The least a line must offer to be used, and what is declared while no line can be read. */
export const LIVE_CONTEXT_WINDOW = 128_000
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
export function compactionTriggerTokens(window: number, dshVersion: string, outputCap = Infinity): number {
  const safe = Number.isFinite(window) && window >= LIVE_CONTEXT_WINDOW ? Math.floor(window) : LIVE_CONTEXT_WINDOW
  const cap = Number.isFinite(outputCap) && outputCap > 0 ? Math.floor(outputCap) : Infinity
  const out = Math.min(defaultOutput(safe), cap)
  return Math.floor(/^0\.[0-3]\./.test(dshVersion)
    ? Math.min(safe * 0.8, safe - out - HOST_MARGIN)
    : Math.min(safe * 0.9, safe - 32_768))
}
