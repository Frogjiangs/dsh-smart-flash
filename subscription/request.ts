/** What a request says about itself, before any line is asked: whether its settings can be served, how long it is, who
 * waits for it, and which step it is. */
import { createHash } from 'node:crypto'
import type { GenerateOptions, LlmFailure, RequestMessage, ToolSchema } from '@deepseek-ai/dsh-llm'
import { LIVE_DEFAULT_MAX_TOKENS, LIVE_MAX_OUTPUT } from './compaction.ts'
import { LIVE_CODES, tell } from './failures.ts'
import { estimateTextTokens } from './estimate-text.mjs'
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

/** Measure once for two separate decisions. Affinity and peak pricing use our language-aware estimate.
 * DSH 0.3/0.4 reserve 4,096 tokens, count 3.5 characters per token per message and can clamp the reply to
 * a single token. Budget images only for models that receive them, including their short text label. */
export function measureRequest(
  messages: readonly RequestMessage[], tools: readonly ToolSchema[] | undefined, system: string | undefined, output: number,
) {
  const tokens = (chars: number) => Math.ceil(chars / 3.5)
  const toolChars = tools?.length ? JSON.stringify(tools).length : 0
  let inputTokens = (system ? estimateTextTokens(system) + 4 : 0) + (toolChars ? Math.ceil(toolChars / 4) + 4 : 0)
  let text = 4_096 + Math.min(output, 8_192) + tokens(system?.length ?? 0) + tokens(toolChars), pictures = 0
  for (const message of messages) {
    inputTokens += 4
    let chars = 0
    for (const block of message.content) {
      switch (block.type) {
        case 'text':
        case 'reasoning':
          chars += block.text.length
          inputTokens += estimateTextTokens(block.text) + 4
          break
        case 'tool-call':
          chars += block.name.length + block.arguments.length
          inputTokens += estimateTextTokens(block.name) + estimateTextTokens(block.arguments) + 4
          break
        default:
          if (block.type === 'image') pictures += tokens(5_000)
          inputTokens += 24
      }
    }
    text += tokens(chars)
  }
  return { inputTokens, roomyContext: { text, pictures } }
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
