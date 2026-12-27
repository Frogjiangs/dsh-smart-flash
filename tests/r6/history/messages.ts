/** Hand-built rc.2 messages for history cases. Real constructors, frozen like the Session's own. */
import {
  createAssistantMessage, createDeveloperMessage, createSystemMessage, createToolResultMessage, createUserMessage,
  type AssistantMessage, type ContentBlock, type ReplayEnvelope, type ToolCallId, type UserMessage,
} from '@deepseek-ai/dsh-llm'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveRoute } from '../../../subscription/contracts.ts'
import { wrapLiveReplay } from '../../../subscription/history.ts'
import { GO, OLLAMA } from './fixture.ts'

export const system = (value: string) => createSystemMessage(value)
export const prompt = (value: string): UserMessage => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: value }] })
/** Producer-injected user-role context, as a context plugin, runtime context or model switch notice would add it. */
export const injected = (kind: string, value: string, extra: Record<string, unknown> = {}): UserMessage =>
  createUserMessage({ source: { kind, ...extra } as never, content: [{ type: 'text', text: value }] })
export const runtimeContext = (value: string) => injected('runtime-context', value, { form: 'snapshot', sections: [{ name: 'f02', text: value }] })
export const switchNotice = (value: string) => injected('model-selection', value, { form: 'notice', summary: 'switch' })
export const developer = (value: string) => createDeveloperMessage({ source: { kind: 'tool-registry' } as never, content: [{ type: 'text', text: value }] })
export const result = (callId: string, value: string) =>
  createToolResultMessage({ callId: callId as ToolCallId, content: [{ type: 'text', text: value }], isError: false })

export const reasoning = (value: string): ContentBlock => ({ type: 'reasoning', text: value })
export const words = (value: string): ContentBlock => ({ type: 'text', text: value })
export const call = (id: string, name = 'f02_tool', args = '{"value":"x"}'): ContentBlock =>
  ({ type: 'tool-call', id: id as ToolCallId, name, arguments: args })

/** pi-ai v2 replay state for the given blocks, as dsh-llm-pi-ai would store it. */
export function piState(route: LiveRoute, content: readonly ContentBlock[], responseId = `resp-${route}-private`): ReplayEnvelope {
  const target = route === 'go' ? GO : OLLAMA
  return {
    response: {
      kind: 'pi-ai', version: 2, api: 'openai-completions', provider: target.provider, model: target.model,
      responseId, stopReason: content.some(block => block.type === 'tool-call') ? 'toolUse' : 'stop',
    },
    blocks: content.map(block => block.type === 'reasoning'
      ? { type: 'reasoning', thinkingSignature: 'reasoning_content' }
      : { type: block.type }),
  }
}

/** One logical assistant message served by `route`, with the physical replay state wrapped (or none). */
export function live(route: LiveRoute, content: readonly ContentBlock[], options: { inner?: boolean; responseId?: string } = {}): AssistantMessage {
  const target = route === 'go' ? GO : OLLAMA
  const replayState = wrapLiveReplay(
    { provider: target.provider, model: target.model, route, endpointId: `${route}-endpoint` },
    options.inner === false ? undefined : piState(route, content, options.responseId),
  )
  return createAssistantMessage({ content: [...content], source: { provider: LIVE_PROVIDER, model: LIVE_MODEL, replayState } })
}

/** One native assistant message produced directly by a DSH provider route. */
export function native(provider: string, model: string, content: readonly ContentBlock[], replayState?: unknown): AssistantMessage {
  return createAssistantMessage({ content: [...content], source: { provider, model, ...replayState === undefined ? {} : { replayState } } })
}
