import type { BillingErrorCode as HostBillingError } from '../../../../subscription/harness/harness-port.js'
import type { BillingErrorCode as BridgeBillingError, LiveView } from '../../../../subscription/harness/bridge-v1.js'
import {
  BILLING_UNVERIFIED, BRIDGE_GRANT_ERROR_CODES, createFullGatewayOptions, mapLeaseBillingToV1,
  normalizeGrantErrorCode, type GatewayOptions, type BillingKind, type GatewayCodecs, type FullGatewayCodecs,
  type ModelList, type EncodeOptions, mountCodecs, parseGatewayTarget, estimateMessagesTokens, gemini,
} from '../../../../subscription/harness/index.mjs'
import * as chat from '../../../../subscription/harness/openai-chat.mjs'
import * as messages from '../../../../subscription/harness/anthropic-messages.mjs'
import * as responses from '../../../../subscription/harness/openai-responses.mjs'

export const channelQuota: LiveView['channels'][number]['quota'] = 'mimo'
export const discoveredQuota: NonNullable<LiveView['discovered']>[number]['quota'] = 'nanogpt'
export const hostCode: HostBillingError = BILLING_UNVERIFIED
export const bridgeCode: BridgeBillingError = hostCode
export const frozenCode: 'BILLING_UNVERIFIED' = bridgeCode
export const normalized: 'INVALID_GRANT' = normalizeGrantErrorCode(BRIDGE_GRANT_ERROR_CODES[0])
export const billing: BillingKind | undefined = mapLeaseBillingToV1('official')
export const defaults: GatewayOptions = createFullGatewayOptions({ listModels: () => ['flash-1214'] })
export const explicit: GatewayOptions = createFullGatewayOptions({ chat, messages, responses })

export const rich: ModelList = ['legacy', { id: 'simple' }, {
  id: 'model', created: 12, contextWindow: 16384, maxOutputTokens: 512,
  capabilities: { wires: ['gemini', 'chat'], toolWires: ['chat'], streaming: true, json_schema: false },
  policy: { messages: { allowedBetas: ['example'] }, chat: { reasoningField: 'reasoning', responseFormats: ['json_object'] } },
}]
export const bundle: FullGatewayCodecs = createFullGatewayOptions().codecs
export const four: GatewayOptions = createFullGatewayOptions({ ...bundle, gemini }, { listModels: async () => rich })
export const core: GatewayCodecs = { chat, messages, responses }
export const options: EncodeOptions = { model: 'model', includeUsage: true, framing: 'json-array', reasoningField: 'reasoning' }
export const protocols = mountCodecs(bundle).protocols
export const optional = protocols.gemini?.encode(options)
export const required = protocols.messages.encode(options)
export const path = parseGatewayTarget('GET', '/v1/models/test')
export const estimated: number = estimateMessagesTokens({ messages: [] })
// @ts-expect-error the full overload still needs all three core codecs
createFullGatewayOptions({ chat, gemini })
