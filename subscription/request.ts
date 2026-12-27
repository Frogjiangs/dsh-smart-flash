/** What a request says about itself, before any line is asked: whether its settings can be served, how long it is, who
 * waits for it, and which step it is. */
import { createHash } from 'node:crypto'
import type { GenerateOptions, LlmFailure, RequestMessage, ToolSchema } from '@deepseek-ai/dsh-llm'
import { LIVE_DEFAULT_MAX_TOKENS, LIVE_MAX_OUTPUT } from './compaction.ts'
import { LIVE_CODES, tell } from './failures.ts'
import { EFFORT_LEVELS } from './flash-model.ts'

/** Logical controls. Apply the paid ceiling before preparing and validating an individual attempt. */
export type Controls = { maxTokens: number; temperature?: number }

/**
 * Approve a logical request's controls: materialize the logical output cap and
 * refuse anything outside the static capability.
 * @returns the approved controls, or the refusal.
 */
export function approve(outer: GenerateOptions): Controls | LlmFailure {
  const no = (message: string): LlmFailure => ({ code: LIVE_CODES.CAPABILITY, message })
  if (outer.reasoningEffort !== undefined && !EFFORT_LEVELS.includes(String(outer.reasoningEffort))) {
    const own = ['这个模型没有你选的这一档思考强度', '请在模型菜单里重新选一档'] as const
    return tell(no(own.join('。')), { own })
  }
  if (outer.stop !== undefined) return no('stop sequences are not supported on the subscription routes')
  const maxTokens = outer.maxTokens ?? LIVE_DEFAULT_MAX_TOKENS
  if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0 || maxTokens > LIVE_MAX_OUTPUT) {
    return no(`output cap ${String(maxTokens)} is outside 1..${LIVE_MAX_OUTPUT}`)
  }
  const temperature = outer.temperature
  if (temperature !== undefined && !(Number.isFinite(temperature) && temperature >= 0 && temperature <= 2)) {
    return no(`temperature ${String(temperature)} is outside 0..2`)
  }
  return { maxTokens, ...temperature === undefined ? {} : { temperature } }
}

/** A line needs time to read the conversation before its first word: up to a million tokens since 0.2.21. Cutting off a line
 * that is still reading would start the same reading again elsewhere. About 4,000 tokens a second. */
const READ_MS_PER_CHAR = 1 / 8
/** Characters of text a request carries, without copying any of it. */
function textSize(value: unknown, depth = 0): number {
  if (typeof value === 'string') return value.length
  if (value === null || typeof value !== 'object' || depth > 6) return 0
  let n = 0
  for (const each of Array.isArray(value) ? value : Object.values(value)) n += textSize(each, depth + 1)
  return n
}
export const readingMs = (messages: readonly RequestMessage[]): number => Math.round(textSize(messages) * READ_MS_PER_CHAR)

/** Fast lower-bound token estimate for one string, sampling at most 512 code units to account for CJK density. */
function estimateTextTokens(text: string): number {
  const len = text.length
  if (len === 0) return 0
  const step = len <= 512 ? 1 : Math.floor(len / 512)
  let sampled = 0
  let wide = 0
  for (let i = 0; i < len; i += step) {
    sampled++
    if (text.charCodeAt(i) >= 0x2E80) wide++
  }
  const wideRatio = sampled > 0 ? wide / sampled : 0
  const tokensPerChar = 0.25 * (1 - wideRatio) + 0.8 * wideRatio
  return Math.ceil(len * tokensPerChar)
}

/** Fast context-size estimate (input + reserved output) used to steer long sessions away from smaller lines. */
export function estimateRequestTokens(
  messages: readonly RequestMessage[],
  tools: readonly ToolSchema[] | undefined,
  maxTokens: number,
  system?: string,
): number {
  let total = maxTokens
  if (typeof system === 'string' && system.length > 0) total += estimateTextTokens(system) + 4
  if (tools !== undefined && tools.length > 0) total += Math.ceil(JSON.stringify(tools).length / 4) + 4
  for (const message of messages) {
    total += 4
    for (const block of message.content) {
      switch (block.type) {
        case 'text':
        case 'reasoning':
          total += estimateTextTokens(block.text) + 4
          break
        case 'tool-call':
          total += estimateTextTokens(block.name) + estimateTextTokens(block.arguments) + 4
          break
        default:
          total += 24
          break
      }
    }
  }
  return total
}

/** Who opened the round: DSH itself (a goal round, a session resumed after a restart, a schedule) means nobody is
 * watching for an error. The newest of these, or of the user's own messages, decides; other notices are skipped.
 * A step after a tool ran goes on by itself too: the user who handed over a long job has usually left. Another agent's
 * message counts too (a subagent's first step), unless the user's own message came with it. */
const UNATTENDED_SOURCES: ReadonlySet<string> = new Set(['goal', 'session-auto-resume', 'schedule'])
const RELAYED_SOURCES: ReadonlySet<string> = new Set(['agent-message'])
export function isUnattended(messages: readonly RequestMessage[]): boolean {
  let relayed = false
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === 'tool') return true
    const kind = messages[i]!.role === 'user' ? messages[i]!.source?.kind : undefined
    if (kind === 'user') return false
    if (kind !== undefined && UNATTENDED_SOURCES.has(kind)) return true
    if (kind !== undefined && RELAYED_SOURCES.has(kind)) relayed = true
    else if (relayed && messages[i]!.role !== 'user') return true
  }
  return relayed
}

/** User messages that never make a step: a refreshed runtime context (a redo may add one) and a compaction checkpoint
 * (it replaces the oldest messages). */
const NOT_A_STEP: ReadonlySet<unknown> = new Set(['runtime-context', 'compact-checkpoint'])

/** What names one step across DSH's redos of it: its newest real message. A redo adds none (only a fresh runtime
 * context, a system or developer update), a compaction keeps the newest messages and puts a checkpoint before them;
 * a new step adds one (the answer, a tool result, the user's or a goal's message, the empty 「继续生成」 message), with a
 * fresh id. A one-shot input has no id: the newest id before it and a digest of the inputs after it name the step.
 * '' when no real message is left (a context-overflow compaction swallowed them): paid-steps.ts counts that step as
 * paid once its session has paid for any. */
export function stepKey(messages: readonly RequestMessage[]): string {
  let anchor = -1
  const tail: unknown[] = []
  messages.forEach((m, i) => {
    const { role, id, source, content } = m as { role?: unknown; id?: unknown; source?: { kind?: unknown }; content?: unknown }
    if (role === 'system' || role === 'developer' || (role === 'user' && NOT_A_STEP.has(source?.kind))) return
    if (typeof id === 'string' && id !== '') {
      anchor = i
      tail.length = 0
    } else tail.push([role, content])
  })
  const id = anchor < 0 ? '' : (messages[anchor] as { id: string }).id
  if (tail.length === 0) return id
  try {
    return `${id}#${createHash('sha256').update(JSON.stringify(tail)).digest('hex').slice(0, 32)}`
  } catch {
    return ''
  }
}
