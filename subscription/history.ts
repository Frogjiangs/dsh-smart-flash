/** Flash 1214 · 智能订阅：回放记录、按具体 provider 的历史投影与续步约束。
 *
 * The session log only ever names the logical route `smart-flash-live/flash-1214`.
 * Each successful physical response is stored as one logical envelope that names
 * the concrete DSH provider route, model, subscription route and endpoint that
 * produced it, and carries that route's own replay state untouched (pi-ai v2 for
 * Go and Ollama). The per-block half stays at the envelope's top level, so the
 * host assembler keeps it aligned with the stored blocks.
 *
 * Before a physical send the history is rewritten for that exact provider and
 * model. A logical message from the same provider (or another account in the
 * same shared-cache family) and same model gets its native replay state back
 * bound to the target; every other assistant message keeps its content and real
 * source but loses provider-private state. Native messages need the same
 * provider and model unless warming a verified physical request. Images become the
 * runtime's deterministic placeholders, because the logical model is text-only.
 *
 * Continuing an unfinished turn whose assistant steps carry tool calls or
 * reasoning needs the provider that produced them: the latest such step names the
 * required provider and model. Reasoning that no single route can replay, and
 * any simulated response, blocks the request instead of reaching a real route.
 *
 * Only a prompt (a user-role message whose source kind is `user`, or a one-shot
 * input without a source) starts a new turn. Context a producer injects as a
 * user-role message between steps (runtime-context snapshots, model-switch
 * notices, relays, plugin context) ends the provider's own turn, so reasoning
 * before it is not echoed, but it does not finish an open tool chain: the step
 * whose tool calls are still unanswered by the model keeps its provider and model.
 * No message is added, removed, reordered or rewritten by this analysis.
 */
import {
  projectImagesForTextModel,
  type AssistantMessage, type ContentBlock, type FinishReason, type ModelMessageSource,
  type ReplayEnvelope, type RequestMessage, type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { isLiveRouteId, isOfficialBalanceRoute } from './channels.ts'
import { LIVE_PROVIDER, type LiveAcquireHandover, type LiveLease, type LiveRoute } from './contracts.ts'

export const LIVE_REPLAY_KIND = 'smart-flash-live'
export const LIVE_REPLAY_VERSION = 1

export type FinishChunk = Extract<StreamChunk, { type: 'finish' }>

/** The physical source of one logical response. */
export interface LiveOrigin {
  /** Concrete DSH provider route that answered, e.g. `opencode-go`. */
  readonly provider: string
  /** Concrete model id sent to that provider. */
  readonly model: string
  readonly route: LiveRoute
  /** Opaque router endpoint id. Cross-account replay also checks its current binding. */
  readonly endpointId: string
  readonly replayEpoch?: string
}

/** Response half of the logical envelope. Lossless JSON. */
export interface LiveReplayResponse extends LiveOrigin {
  readonly kind: typeof LIVE_REPLAY_KIND
  readonly version: typeof LIVE_REPLAY_VERSION
  /** Response half of the physical envelope; present only when the physical route emitted replay state. */
  readonly inner?: { readonly response: unknown }
}

/** A validated logical envelope read back from history. */
export interface LiveReplay {
  readonly response: LiveReplayResponse
  readonly blocks?: readonly unknown[]
}

const SUCCESS: ReadonlySet<string> = new Set(['stop', 'tool-calls', 'max-tokens'])

/** Whether a finish reason is a completed response that may carry replay state. */
export function isSuccess(reason: FinishReason): boolean {
  return SUCCESS.has(reason.kind)
}

/** The isolated simulation of this package (`src/contracts.ts`): its logical route and in-process wires. */
const SIMULATION_PROVIDER = 'smart-flash'
const SIMULATION_WIRE_PREFIX = 'sf-mock-'

/** Whether `provider` belongs to the isolated simulation, whose output must never reach a real route. */
export function isSimulationProvider(provider: string): boolean {
  return provider === SIMULATION_PROVIDER || provider.startsWith(SIMULATION_WIRE_PREFIX)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

/**
 * Wrap the physical replay state of one successful response.
 * @param origin - the lease that answered.
 * @param state - the physical finish chunk's replay state, if any.
 * @returns the logical envelope stored on the logical assistant message.
 */
export function wrapLiveReplay(origin: LiveOrigin, state: ReplayEnvelope | undefined): ReplayEnvelope {
  const response: LiveReplayResponse = {
    kind: LIVE_REPLAY_KIND,
    version: LIVE_REPLAY_VERSION,
    provider: origin.provider,
    model: origin.model,
    route: origin.route,
    endpointId: origin.endpointId,
    ...origin.replayEpoch === undefined ? {} : { replayEpoch: origin.replayEpoch },
    ...state === undefined ? {} : { inner: { response: state.response } },
  }
  return state?.blocks === undefined ? { response } : { response, blocks: state.blocks }
}

/**
 * Validate a stored logical envelope. Anything malformed, from another
 * version, or naming an unknown route reads as `undefined`.
 */
export function readLiveReplay(value: unknown): LiveReplay | undefined {
  if (!isRecord(value)) return undefined
  const response = value['response']
  const blocks = value['blocks']
  if (!isRecord(response)) return undefined
  if (response['kind'] !== LIVE_REPLAY_KIND || response['version'] !== LIVE_REPLAY_VERSION) return undefined
  if (!nonEmpty(response['provider']) || !nonEmpty(response['model'])) return undefined
  if (!isLiveRouteId(response['route'])) return undefined
  if (typeof response['endpointId'] !== 'string') return undefined
  if (response['replayEpoch'] !== undefined && !nonEmpty(response['replayEpoch'])) return undefined
  if (response['inner'] !== undefined && !isRecord(response['inner'])) return undefined
  if (blocks !== undefined && !Array.isArray(blocks)) return undefined
  const read = response as unknown as LiveReplayResponse
  return blocks === undefined ? { response: read } : { response: read, blocks: blocks as readonly unknown[] }
}

/** What an assistant step needs from the route that continues it. */
type Need = 'reasoning' | 'tool'

/** Non-empty reasoning needs its own provider and model to replay; a tool call needs its own provider. */
function needOf(content: readonly ContentBlock[]): Need | undefined {
  let tool = false
  for (const block of content) {
    if (block.type === 'reasoning' && block.text.trim().length > 0) return 'reasoning'
    if (block.type === 'tool-call') tool = true
  }
  return tool ? 'tool' : undefined
}

function hasToolCall(content: readonly ContentBlock[]): boolean {
  return content.some(block => block.type === 'tool-call')
}

/**
 * Images (not offloaded) that arrived after the model last spoke, so no model has looked at them yet:
 * `prompt` when they open a new turn, `turn` when they come in the middle of one (a tool that read
 * an image, a message sent while the model was working).
 */
export function unseenImage(messages: readonly RequestMessage[]): 'prompt' | 'turn' | undefined {
  let found = false
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message === undefined) continue
    if (message.role === 'assistant') return found ? (hasToolCall(message.content) ? 'turn' : 'prompt') : undefined
    found ||= message.content.some(block => block.type === 'image' && block.offloaded !== true)
  }
  return found ? 'prompt' : undefined
}

/**
 * Mark every image a model has already seen (any before the model last spoke) offloaded, so the route sends DSH's
 * offload note naming the saved read-only copy instead of the picture; images that came after stay as they are.
 * Each picture is then billed once: it turns into the note only at the step after the one that showed it, so everything
 * before it keeps the cached prefix.
 * @param messages - the logical request's messages (never mutated).
 * @returns the original list when nothing changes, otherwise shallow copies of the changed messages.
 */
export function offloadSeenImages(messages: readonly RequestMessage[]): readonly RequestMessage[] {
  let last = -1
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === 'assistant') { last = index; break }
  }
  if (last < 0) return messages
  let changed = false
  const out = messages.map((message, index) => {
    if (index >= last || !message.content.some(block => block.type === 'image' && block.offloaded !== true)) return message
    changed = true
    const content = message.content.map(block => block.type === 'image' && block.offloaded !== true ? { ...block, offloaded: true as const } : block)
    return { ...message, content } as RequestMessage
  })
  return changed ? out : messages
}

/**
 * Whether a user-role message is a prompt: what a person submitted (source kind
 * `user`), an explicit manual retry (`retry`) or host auto-resume (`session-auto-resume`),
 * or a one-shot input with no source. Any other kind is context a producer injected;
 * consumers fall through unknown kinds.
 */
export function isPrompt(message: RequestMessage): boolean {
  if (message.role !== 'user') return false
  const source = (message as { readonly source?: { readonly kind?: unknown } }).source
  return source === undefined || source.kind === 'user' || source.kind === 'retry' || source.kind === 'session-auto-resume'
}

/**
 * The subscription that wrote the newest answer still in this history: where its cache is. The official balance is passed
 * over, as while the plugin runs: one paid step does not move a conversation off the account that holds what came before.
 * @param messages - the logical request's messages (never mutated).
 * @param parent - for a subagent that starts with a copy of this session's turns: only what follows the first word from
 *   that session is its own. The copied answers name the parent's account, and ten of them would all queue for it.
 */
export function lastSubscription(messages: readonly RequestMessage[], parent?: string): LiveAcquireHandover['answered'] {
  const from = parent === undefined ? 0
    : messages.findIndex(m => (m as { readonly source?: { readonly senderSessionId?: unknown } }).source?.senderSessionId === parent)
  const own = from < 0 ? [] : messages.slice(from)
  for (const message of own.reverse()) {
    const origin = message.role === 'assistant' ? readLiveReplay(message.source.replayState)?.response : undefined
    if (origin && !isOfficialBalanceRoute(origin.route)) return { endpointId: origin.endpointId, provider: origin.provider, model: origin.model }
  }
  return undefined
}

/** The concrete route that produced one assistant message, and whether its native replay state survives. */
interface Origin {
  readonly provider: string
  readonly model: string
  readonly replayable: boolean
}

function originOf(message: AssistantMessage): Origin | undefined {
  const source = message.source
  if (source.provider === LIVE_PROVIDER) {
    const record = readLiveReplay(source.replayState)
    if (record === undefined) return undefined
    return { provider: record.response.provider, model: record.response.model, replayable: record.response.inner !== undefined }
  }
  return { provider: source.provider, model: source.model, replayable: source.replayState !== undefined }
}

/** The concrete route an unfinished turn must continue on. */
export interface HistoryPin {
  readonly provider: string
  readonly model: string
  /** Index of the latest assistant step of the unfinished turn that carries reasoning or tool calls. */
  readonly index: number
  readonly need: Need
}

/** What the logical history requires before any physical send. */
export interface HistoryNeeds {
  /** Present when the unfinished turn must continue on the provider and model that produced it. */
  readonly pin?: HistoryPin
  /** Why no physical route may receive this history; nothing must be sent. */
  readonly blocked?: string
}

/**
 * Read what the logical history requires from the next physical send.
 *
 * Simulated responses anywhere in the history block the request. The provider's
 * turn starts after the last user-role message; its latest assistant step with
 * tool calls or reasoning pins the provider and model that produced it.
 *
 * When that turn holds no such step and only injected context (see
 * {@link isPrompt}) separates the end of the history from an assistant step
 * whose tool calls the model has not answered yet, the tool chain is still
 * open: its latest step with a route record pins its provider and model. A
 * completed answer (an assistant message without tool calls) closes the chain,
 * and a prompt ends the search.
 * @param messages - the logical request's messages (never mutated).
 */
export function analyzeHistory(messages: readonly RequestMessage[]): HistoryNeeds {
  for (const [index, message] of messages.entries()) {
    if (message.role !== 'assistant') continue
    const physical = message.source.provider === LIVE_PROVIDER
      ? readLiveReplay(message.source.replayState)?.response.provider
      : message.source.provider
    if (physical !== undefined && isSimulationProvider(physical)) {
      return { blocked: `message ${index} is a simulated response from "${physical}"; simulated history never reaches a subscription route, start a new session` }
    }
  }
  let pin: HistoryPin | undefined
  /** Still inside the provider's turn: no user-role message lies between here and the end. */
  let inTurn = true
  /** No completed answer lies between here and the end. */
  let open = true
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message === undefined) continue
    if (message.role === 'user') {
      if (isPrompt(message)) break
      inTurn = false
      if (!open) break
      continue
    }
    if (message.role !== 'assistant') continue
    const tool = hasToolCall(message.content)
    let need: Need | undefined
    if (inTurn) {
      need = needOf(message.content)
    } else if (tool) {
      // Behind injected context the provider echoes no reasoning; the unanswered tool calls still bind.
      need = 'tool'
    } else {
      break
    }
    if (!tool) open = false
    if (need === undefined) continue
    const origin = originOf(message)
    if (origin === undefined) {
      if (need === 'reasoning') {
        return { blocked: `message ${index}: the reasoning of the unfinished turn has no readable route record, so no route can replay it` }
      }
      // A tool call without a route record replays as provider-neutral content anywhere.
      continue
    }
    if (need === 'reasoning' && !origin.replayable) {
      return { blocked: `message ${index}: the reasoning of the unfinished turn has no replay state for ${origin.provider}/${origin.model}` }
    }
    pin = { provider: origin.provider, model: origin.model, index, need }
    break
  }
  if (pin === undefined) return {}
  // On openai-completions, earlier steps from another route (e.g. after mid-turn failover) have
  // their foreign replay state stripped by projectLiveHistory while keeping tool calls/results intact.
  // Keep pinning the latest step so the turn stays on its current route without deadlocking Step N+1.
  return { pin }
}

/** History rewritten for one concrete provider and model. */
export interface HistoryProjection {
  readonly messages: readonly RequestMessage[]
  /** Logical assistant messages whose native replay state was restored for the target. */
  readonly restored: number
  /** Assistant messages whose provider-private replay state was removed. */
  readonly stripped: number
  readonly origins?: readonly LiveOrigin[]
}

function withSource(message: AssistantMessage, source: ModelMessageSource): AssistantMessage {
  return Object.freeze({ ...message, source: Object.freeze(source) })
}

type ReplayTarget = Pick<LiveLease, 'provider' | 'model' | 'canReplayFrom' | 'canReplaySame'> & { readonly route?: LiveRoute; readonly endpointId?: string }

/**
 * Rewrite the logical history for one concrete provider and model without
 * touching content. Same provider (or another account in the same shared-cache
 * family) and same model: replay state is preserved and bound to the target.
 * Any other assistant message keeps its content and real source, never another
 * provider's private state.
 * @param messages - the logical request's messages (never mutated).
 * @param target - the leased provider route and model about to be sent.
 * @param options - `keepImages` preserves image inputs. Only a warm snapshot of a successful request supplies `warmOrigin`.
 */
export function projectLiveHistory(
  messages: readonly RequestMessage[],
  target: ReplayTarget,
  options?: { readonly keepImages?: boolean; readonly warmOrigin?: LiveOrigin },
): HistoryProjection {
  let restored = 0, stripped = 0
  // Check every pi-ai identity before rebinding it, resolving each (mode, endpoint, provider, epoch) once per projection.
  const verified = new Map<string, boolean>(), origins = new Map<string, LiveOrigin>()
  const keyOf = (o: LiveOrigin, same: boolean) => JSON.stringify([same ? 1 : 0, o.endpointId, o.provider, o.replayEpoch ?? null])
  const allow = (o: LiveOrigin, same: boolean): boolean => {
    const fn = same ? target.canReplaySame : target.canReplayFrom; if (!fn) return same
    const k = keyOf(o, same), hit = verified.get(k); if (hit !== undefined) return hit
    const ok = fn(o) === true; verified.set(k, ok); return ok
  }
  const note = (o: LiveOrigin) => {
    const k = keyOf(o, false)
    if (!origins.has(k)) origins.set(k, { endpointId: o.endpointId, provider: o.provider, model: o.model, route: o.route, ...o.replayEpoch === undefined ? {} : { replayEpoch: o.replayEpoch } })
  }
  function rebind(response: unknown, origin: LiveOrigin) {
    if (!isRecord(response) || response.kind !== 'pi-ai' || response.version !== 2 || response.api !== 'openai-completions'
      || response.provider !== origin.provider || response.model !== origin.model
      || origin.model !== target.model || origin.route !== target.route || !allow(origin, false)) return undefined
    return Object.freeze({ ...response, provider: target.provider })
  }
  const projected = messages.map((message): RequestMessage => {
    if (message.role !== 'assistant') return message
    const source = message.source
    if (source.provider === LIVE_PROVIDER) {
      const record = readLiveReplay(source.replayState)
      const inner = record?.response.inner
      if (record !== undefined && inner !== undefined && record.response.model === target.model
        && (target.route === undefined || record.response.route === target.route)) {
        const same = record.response.provider === target.provider
        const bound = same ? undefined : rebind(inner.response, record.response)
        if (same ? allow(record.response, true) : bound !== undefined) {
          restored++; note(record.response)
          const response = same ? inner.response : bound
          const replayState: ReplayEnvelope = record.blocks === undefined ? { response } : { response, blocks: record.blocks }
          return withSource(message, { kind: 'model', provider: target.provider, model: target.model, replayState })
        }
      }
      if (source.replayState !== undefined) stripped++
      return withSource(message, { kind: 'model', provider: record?.response.provider ?? source.provider, model: record?.response.model ?? source.model })
    }
    // Only a successful warm snapshot identifies the original endpoint of already projected messages.
    if (source.replayState === undefined) return message
    if (source.model === target.model && source.provider === target.provider) {
      const own = target.route === undefined ? undefined : { endpointId: target.endpointId ?? '', provider: source.provider, model: source.model, route: target.route }
      if (!own || allow(own, true)) { if (own) note(own); return message }
    }
    const origin = options?.warmOrigin, raw = source.replayState
    if (origin && origin.provider === source.provider && origin.model === source.model && isRecord(raw)) {
      const response = rebind(raw.response, origin)
      if (response) return withSource(message, { kind: 'model', provider: target.provider, model: target.model,
        replayState: Object.freeze({ ...raw, response }) })
    }
    stripped++
    return withSource(message, { kind: 'model', provider: source.provider, model: source.model })
  })
  return {
    messages: Object.freeze([...(options?.keepImages === true ? projected : projectImagesForTextModel(projected))]),
    restored, stripped, ...origins.size ? { origins: [...origins.values()] } : {},
  }
}

/**
 * Rewrite one physical terminal chunk for the logical stream: a successful
 * finish carries the logical envelope, any other finish carries none.
 */
export function liveFinish(chunk: FinishChunk, origin: LiveOrigin): FinishChunk {
  const { replayState, ...rest } = chunk
  return isSuccess(chunk.reason) ? { ...rest, replayState: wrapLiveReplay(origin, replayState) } : rest
}
