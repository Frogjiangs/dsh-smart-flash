import { consentMeterAllows } from './consent-meter.ts'
import type { LiveMeter } from '../contracts.ts'
import type { GatewayWire, ModelDescriptor, WirePolicy } from '../harness/gateway-server.mjs'
import type { Profile, Target } from '../native.mjs'
import { getCatalogProfile, type CatalogProfile } from './catalog-0615.mjs'

export const FLASH_PUBLIC = 'deepseek-v4.1-flash-1214'

const GATEWAY_OPT_IN_ROUTES = new Set([
  'nanogpt-subscription',
  'mimo-cn-personal',
  'mimo-sgp',
  'mimo-ams',
  'stepfun-step-plan-cn',
  'stepfun-step-plan-global',
  'chutes-subscription',
  'venice-subscription',
  'minimax-m-plan-cn',
  'minimax-m-plan-global',
  'tencent-tokenhub-personal',
  'qwen-token-plan-individual',
  'qwen-token-plan-individual-cn',
  'baidu-qianfan-token-personal',
  'zenmux-builder',
])

/** Products eligible for the local gateway. Mixed plans still require explicit owner overage confirmation. */
export function gatewayProduct(route: string) {
  const product = getCatalogProfile(route)
  if (product && (route === 'go' || route === 'ollama'
    || (product.id === route && GATEWAY_OPT_IN_ROUTES.has(route)))) return product
}

export function gatewayQuota(product: CatalogProfile, meter: LiveMeter | undefined, allow: boolean, now: number) {
  if (product.meterMode === 'none') {
    return product.billingBoundary === 'hard-stop'
      || (product.billingBoundary === 'mixed' && Boolean(product.overageConsent) && allow)
  }
  if (!meter?.eligible || meter.readFailed || meter.stale || !Number.isFinite(meter.checkedAt)
    || now < meter.checkedAt || now - meter.checkedAt > 120_000) return false
  if (meter.proof && !(meter.proof.state === 'active' && meter.proof.spendPolicy === 'subscription-only'
    && Number.isFinite(meter.proof.validUntil) && meter.proof.validUntil > now)) return false
  if (product.billingBoundary === 'requires-proof' && !meter.proof) return false
  if (product.billingBoundary === 'mixed') {
    if (!allow || (!product.core && !product.overageConsent) || (product.core && product.overageWarning)) return false
    const raw = meter as LiveMeter & { spendPolicy?: string; allowOverage?: boolean; allowBalance?: boolean }
    if (raw.allowOverage || raw.allowBalance || (raw.spendPolicy && !['unknown', 'subscription-only', 'balance-denied'].includes(raw.spendPolicy))) return false
    if (meter.includedUsd !== undefined && (!Number.isFinite(meter.includedUsd) || meter.includedUsd < (product.minUsdWarn ?? 1))) return false
    if (meter.resetsAt !== undefined && !(Date.parse(meter.resetsAt) > now)) return false
    if (product.requirePrepaid || product.quotaCredential) return consentMeterAllows(product, meter, now)
    if (product.quota === 'ollama' && meter.includedUsd === undefined
      && !['rolling', 'weekly'].every(k => meter.windows?.some(w => w.key === k))) return false
    if (product.quota === 'go' && !['rolling', 'weekly', 'monthly'].every(k => meter.windows?.some(w => w.key === k))) return false
  }
  if (meter.quotaUnknown) return false
  if (product.quotaDisplay === 'money' && (product.quota !== 'ollama' || meter.includedUsd !== undefined)) {
    const moneyOk = Number.isFinite(meter.includedUsd) && (meter.includedUsd as number) >= (product.minUsdWarn ?? 1)
      && (meter.resetsAt === undefined || Date.parse(meter.resetsAt) > now)
    if (!moneyOk) return false
    if (!meter.windows?.length) return true
  }
  return !!meter.windows?.length && meter.windows.every(w => w.status === 'ok' && w.percent >= 0 && w.percent < 100
    && (w.remaining === undefined || w.remaining > 0) && (w.used === undefined || w.limit === undefined || w.used < w.limit)
    && Date.parse(w.resetsAt ?? '') > now)
}

/** A chat nobody waits for must not use up the last of a quota. */
const MIN_REMAINING_PERCENT = 5
export function nearlyUsed(meter: LiveMeter | undefined, now: number): boolean {
  const { windows, includedUsd, allowanceUsd } = meter ?? {}
  if (windows?.some(w => !(Date.parse(w.resetsAt ?? '') <= now) && (w.status !== 'ok' || 100 - w.percent < MIN_REMAINING_PERCENT))) return true
  return includedUsd !== undefined && allowanceUsd !== undefined && allowanceUsd > 0 && includedUsd * 100 < allowanceUsd * MIN_REMAINING_PERCENT
}

const positive = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0
const min = (values: (number | undefined)[]) => values.some(positive) ? Math.min(...values.filter(positive)) : undefined

function modelSpecOf(product: CatalogProfile, name: string | undefined) {
  return name && product.modelSpecs && Object.hasOwn(product.modelSpecs, name) ? product.modelSpecs[name] : undefined
}

export function modelLimits(product: CatalogProfile, profile: Profile, target: Target, output?: number) {
  const row = profile.models?.find(m => m.id === target.model) as { contextWindow?: number; maxTokens?: number } | undefined
  const spec = modelSpecOf(product, target.model)
  return {
    contextWindow: row?.contextWindow ?? spec?.contextWindow,
    maxOutputTokens: min([spec?.maxTokens ?? product.maxOutputCap, row?.maxTokens, target.maxTokens, output]),
  }
}

export type ModelRow = ReturnType<typeof modelLimits> & {
  sees?: boolean
  product: CatalogProfile
  model?: string
  target?: Pick<Target, 'model'>
}

const FLASH_BETAS = [
  'claude-code-20250219', 'effort-2025-11-24', 'context-management-2025-06-27', 'interleaved-thinking-2025-05-14',
  // Client capability headers. The Messages codec still validates cache directives and history edits.
  'fine-grained-tool-streaming-2025-05-14', 'prompt-caching-scope-2026-01-05',
] as const
const MIMO_BETAS = ['claude-code-20250219', 'context-management-2025-06-27', 'interleaved-thinking-2025-05-14'] as const
const FLASH_THINKING = ['enabled', 'low', 'medium', 'high', 'auto', 'concise', 'detailed'] as const
const MIMO_THINKING = ['enabled', 'auto', 'concise', 'detailed'] as const

export function rowCapabilities(id: string, row: Pick<ModelRow, 'product' | 'model' | 'target'>) {
  const { product } = row
  const explicit = row.target?.model ?? row.model
  const flash = explicit !== undefined
    ? product.flash1214Ids.includes(explicit)
      || (row.target === undefined && explicit === FLASH_PUBLIC && product.flash1214Ids.length > 0)
    : (id === FLASH_PUBLIC && product.flash1214Ids.length > 0) || product.flash1214Ids.includes(id)
  const name = explicit ?? id
  const specName = explicit !== undefined
    ? (explicit === FLASH_PUBLIC && !product.flash1214Ids.includes(explicit) ? product.flash1214Ids[0] : explicit)
    : (id === FLASH_PUBLIC && product.flash1214Ids.length > 0 ? product.flash1214Ids[0] : id)
  const spec = modelSpecOf(product, specName)
  const mimo = !flash && product.id.startsWith('mimo-') && product.supportedModelIds.includes(name)
  const responseFormats = spec?.responseFormats ?? (flash || mimo ? (['json_object', 'json_schema'] as const) : (['json_object'] as const))
  const jsonObject = responseFormats.includes('json_object')
  const jsonSchema = responseFormats.includes('json_schema')
  const toolChoices = spec?.toolChoices ?? (['required', 'function'] as const)
  const parallelToolCalls = spec?.parallelToolCalls ?? true
  return {
    reasoning: flash || mimo,
    reasoningEffort: flash,
    deepseekThinking: mimo || (flash && product.id === 'opencode-go'),
    jsonObject,
    jsonSchema,
    strictSchema: jsonSchema,
    responseFormats,
    toolChoices,
    parallelToolCalls,
    allowedBetas: flash ? FLASH_BETAS : mimo ? MIMO_BETAS : ([] as readonly string[]),
    thinkingModes: flash ? FLASH_THINKING : mimo ? MIMO_THINKING : ([] as readonly string[]),
  }
}

export function describeModel(id: string, rows: ModelRow[], wires: GatewayWire[]): ModelDescriptor {
  const contextWindow = min(rows.map(r => r.contextWindow)), maxOutputTokens = min(rows.map(r => r.maxOutputTokens))
  const caps = rows.map(r => rowCapabilities(id, r))
  const reasoning = caps.length > 0 && caps.every(c => c.reasoning)
  const jsonObject = caps.length === 0 || caps.every(c => c.jsonObject)
  const jsonSchema = caps.length > 0 && caps.every(c => c.jsonSchema)
  const strictSchema = caps.length > 0 && caps.every(c => c.strictSchema)
  const parallelToolCalls = caps.length === 0 || caps.every(c => c.parallelToolCalls)
  const rawFormats = caps.length ? caps[0]!.responseFormats.filter(f => caps.every(c => c.responseFormats.includes(f))) : ['json_object']
  const responseFormats = rawFormats.length ? rawFormats : caps.some(c => c.responseFormats.includes('text')) ? ['text'] : []
  const rawTools = caps.length ? caps[0]!.toolChoices.filter(tc => caps.every(c => c.toolChoices.includes(tc))) : ['required', 'function']
  const toolChoices = rawTools.length ? rawTools : caps.some(c => c.toolChoices.includes('auto')) ? ['auto'] : []
  const allowedBetas = caps.length ? caps[0]!.allowedBetas.filter(b => caps.every(c => c.allowedBetas.includes(b))) : []
  const thinkingModes = reasoning ? caps[0]!.thinkingModes.filter(m => caps.every(c => c.thinkingModes.includes(m))) : []
  const policy: WirePolicy = {
    toolChoices, parallelToolCalls,
    allowedBetas,
    responseFormats, strictSchema,
    ...(reasoning ? { reasoningField: 'reasoning_content', thinkingModes } : {}),
  }
  return {
    id, ...(contextWindow && { contextWindow }), ...(maxOutputTokens && { maxOutputTokens }),
    // Requests with pictures go to the accounts that take them, so one is enough.
    images: rows.some(r => r.sees),
    capabilities: { wires, toolWires: wires, streaming: true, reasoning, json_object: jsonObject,
      json_schema: jsonSchema, parallel_tool_calls: parallelToolCalls },
    policy: Object.fromEntries(wires.map(wire => [wire, wire === 'gemini' ? { ...policy, thinkingModes: [] } : policy])),
  }
}
