import type {
  BillingErrorCode, BillingKind, LiveAccountMeter, LiveMeter, LiveRoute, LiveStatusKind, MeterReasonCode,
  ProjectedMeter, SmartFlashSubscriptions, SubscriptionAccount, SubscriptionProjection,
} from './bridge-v1.js'
import type { Binding, RouterProjectionPort, SlotView } from './harness-port.js'

export declare const BILLING_UNVERIFIED: BillingErrorCode

export type CapacitySlotsInput = Readonly<{
  healthyCap?: number
  occupied?: number
  userTotalLimit?: number
  sessionBusy?: boolean
}>
export type CapacitySlotsResult = Readonly<{
  lines?: number
  availableLines?: number
  slots: Readonly<{ limit: number, occupied: number, available: number }>
  busy: boolean
  officialBalanceServesT3: false
}>
export type SubscriptionProjectionInput = CapacitySlotsInput &
  Omit<SubscriptionProjection, 'meters' | 'accounts' | 'lines' | 'availableLines' | 'officialBalanceServesT3'> & {
    readonly meters: Partial<Record<LiveRoute, LiveMeter>>
    readonly accounts?: readonly LiveAccountMeter[]
  }

export function mapLeaseBillingToV1(billing: unknown): BillingKind | undefined
export function computeAvailableLinesAndSlots(input?: CapacitySlotsInput): CapacitySlotsResult
export function narrowMeterReasonCode(statusKind: LiveStatusKind | undefined, meter?: LiveMeter): MeterReasonCode | undefined
export function projectMeter(meter: LiveMeter, statusKind?: LiveStatusKind): ProjectedMeter
export function projectAccount(account: LiveAccountMeter): SubscriptionAccount
export function projectSubscription(input: SubscriptionProjectionInput):
  SubscriptionProjection & { readonly officialBalanceServesT3: false }

export interface BridgeV1Host extends Omit<SmartFlashSubscriptions, 'apiVersion' | 'project' | 'leaseBilling'> {
  /** Cached input after route and subscription policy filtering. */
  snapshot(sessionId: string): SubscriptionProjectionInput
  leaseBilling?(provider: string, model: string, sessionId: string, purpose?: string): Binding['billing'] | undefined
  /** The host applies the session's visibility limits before returning totals. */
  slots?(sessionId: string): SlotView
}
export function createBridgeV1Facade(host: BridgeV1Host): RouterProjectionPort
