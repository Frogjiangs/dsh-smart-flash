// Compile with --noEmit --strict --module NodeNext --moduleResolution NodeNext.
import type {
  LiveAccountMeter,
  MeterReasonCode,
  ProjectedMeter,
  SmartFlashSubscriptions,
  SubscriptionAccount,
  SubscriptionProjection,
  UpstreamPublicCode,
} from '../../../../subscription/harness/bridge-v1.js'
import type { Continuation, CoreWire, Event, GatewayWire, Turn, TurnMessage, Wire } from '../../../../subscription/harness/harness-port.js'
import type { LoopErrorCode, PeerContext, PeerEnvelopeErrorCode } from '../../../../subscription/harness/anti-loop.mjs'
import {
  computeAvailableLinesAndSlots,
  mapLeaseBillingToV1,
  narrowMeterReasonCode,
  projectAccount,
  projectMeter,
  projectSubscription,
} from '../../../../subscription/harness/bridge-v1-facade.mjs'

// An exact SubscriptionProjection literal, plus callers that still pass a boolean.
const restricted: SubscriptionProjection = {
  pick: 'auto',
  meters: {},
  availableLines: 0,
  workRoutesRestricted: true,
  subscriptionRoutes: [],
  lastFailureCode: 'CONTEXT_TOO_LONG',
}
const legacyCompat: SubscriptionProjection = {
  pick: 'auto',
  meters: { go: { eligible: false, checkedAt: 10, meterReasonCode: 'QUOTA_EXHAUSTED' } },
  officialBalanceServesT3: true,
  accounts: [{
    route: 'go', group: 'g1', label: 'A1', endpointIds: ['ep-1'],
    limit: 2, limitSource: 'official', inFlight: 0, usable: true,
    meterReasonCode: 'METER_UNAVAILABLE',
    meter: { eligible: false, checkedAt: 10, readFailed: true, meterReasonCode: 'METER_UNAVAILABLE' },
  }],
}
const allMeterCodes: readonly MeterReasonCode[] = [
  'METER_UNAVAILABLE', 'AUTH_INVALID', 'QUOTA_EXHAUSTED', 'MODEL_NOT_FOUND', 'UNSUPPORTED_QUOTA_KIND',
]
const ctxTooLong: UpstreamPublicCode = 'CONTEXT_TOO_LONG'
const acctCheck: SubscriptionAccount = legacyCompat.accounts![0]!
const meterCheck: ProjectedMeter = acctCheck.meter!
const rawAcct: LiveAccountMeter = {
  route: 'go', group: 'g1', label: 'A1', endpointIds: ['ep-1'],
  limit: 2, limitSource: 'official', inFlight: 0, usable: true,
}
const projected = projectSubscription({
  pick: 'auto', meters: {}, accounts: [rawAcct], healthyCap: 2, occupied: 2, sessionBusy: false,
}) satisfies SubscriptionProjection
const servesT3: false = projected.officialBalanceServesT3
const billing: ReturnType<NonNullable<SmartFlashSubscriptions['leaseBilling']>> = mapLeaseBillingToV1('official')
const cap = computeAvailableLinesAndSlots({ healthyCap: 2, occupied: 2, sessionBusy: false })
const reason: MeterReasonCode | undefined = narrowMeterReasonCode('rate', rawAcct.meter)
const pMeter: ProjectedMeter = projectMeter({ eligible: true, checkedAt: 1 }, 'ok')
const pAcct: SubscriptionAccount = projectAccount(rawAcct)

// Resolved history precedes the new message. The reference is independent of the history.
const history: readonly TurnMessage[] = [{ role: 'assistant', blocks: [{ kind: 'text', value: 'prior' }] }]
const turnWithControls: Turn = {
  requestId: 'r1',
  session: { id: 's', scope: 'sc', generation: 1, source: 'gateway', unattended: false, background: false, subscriptionOnly: true },
  step: 'st1', model: 'm', wire: 'responses', deadline: 0, tools: [],
  messages: [...history, { role: 'user', blocks: [{ kind: 'text', value: 'more' }] }],
  controls: { previousResponseId: 'r0', stream: true },
  continuation: { ref: 'cont_ref_1' },
}
const ref: Continuation | undefined = turnWithControls.continuation
const previousId: string | undefined = turnWithControls.controls?.previousResponseId
const native: Turn = {
  ...turnWithControls, wire: 'messages', continuation: 'cont_ref_2', continuationRef: 'cont_ref_2',
  previousResponseHistory: history,
  controls: { anthropicVersion: '2023-06-01', anthropicBeta: 'prompt-caching-2024-07-31', cacheControl: { type: 'ephemeral' } },
}
const nativeArrayBeta: Turn = {
  ...turnWithControls, wire: 'messages',
  controls: { anthropicVersion: '2023-06-01', anthropicBeta: ['prompt-caching-2024-07-31'], cacheControl: true },
}
const minimalTurn: Turn = {
  requestId: 'r2', session: turnWithControls.session, step: 'st2', model: 'm', wire: 'chat',
  deadline: 0, tools: [], messages: [],
}
const version: string | undefined = native.controls?.anthropicVersion
const beta: string | readonly string[] | undefined = native.controls?.anthropicBeta
const finishes: readonly Event[] = [
  { kind: 'finish', reason: 'stop', stopSequence: 'END' },
  { kind: 'finish', reason: 'stop', stopSequence: null },
  { kind: 'finish', reason: 'stop' },
]

// P2-02: Bridge-aligned PeerEnvelopeErrorCode & PeerContext.nowMs.
const peerCodes: readonly PeerEnvelopeErrorCode[] = [
  'INVALID_ENVELOPE', 'ENVELOPE_ORIGIN_MISMATCH', 'ENVELOPE_SENDER_MISMATCH',
  'ENVELOPE_HOP_MISMATCH', 'BRIDGE_LOOP', 'HOP_LIMIT', 'ENVELOPE_EXPIRED',
]
const loopCode: LoopErrorCode = peerCodes[0]!
const peerCtx: PeerContext = {
  senderId: 'A', receiverId: 'B', nowMs: 1000,
  grant: { grantId: 'g', generation: 1, workspaceRef: 'w', deadline: 2000 },
}

export {
  restricted, legacyCompat, allMeterCodes, ctxTooLong, meterCheck, projected, servesT3, billing,
  cap, reason, pMeter, pAcct, finishes, turnWithControls, nativeArrayBeta, minimalTurn,
  loopCode, peerCtx, ref, previousId, version, beta,
}

export const coreWires: CoreWire[] = ['chat', 'responses', 'messages']
export const gatewayWires: GatewayWire[] = [...coreWires, 'gemini']
export const allWires: Record<Wire, number> = { chat: 1, responses: 2, messages: 3, gemini: 4 }
export const geminiTurn: Turn = { ...minimalTurn, wire: 'gemini' }
// @ts-expect-error the text-only core has no Gemini fallback
const notCore: CoreWire = 'gemini'
