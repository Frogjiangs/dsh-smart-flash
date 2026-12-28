/** The model DSH's menu shows, `smart-flash-live/flash-1214`: its name, its thinking levels, what it says about pictures,
 * and how often DSH redoes a step. It sends nothing itself; send.ts does. */
import {
  LlmAdapter, LlmError, resolveRetryPolicy, textOnlyImageText,
  type GenerateOptions, type LlmImageRequestPricing, type LlmModelInfo, type LlmModelReasoningInfo, type LlmProviderInfo,
  type LlmResolvedModelInfo, type ModelModality, type PreparedAdapterCall, type ReasoningEffortId, type ResolvedRetryPolicy, type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { LIVE_CONTEXT_WINDOW, defaultOutput } from './compaction.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from './contracts.ts'
import { isChatCatalogModel } from './dsh-compat.mjs'
import { LIVE_CODES } from './failures.ts'
import type { HostLocale } from './host-locale.ts'

export const LIVE_MODEL_NAME = 'Flash 1214 · 智能订阅'
export const LIVE_MODEL_NAME_EN = 'Flash 1214 · Smart Subscription'
export const LIVE_PROVIDER_NAME = '智能订阅'
export const LIVE_PROVIDER_NAME_EN = 'Smart Subscription'
const OTHER_DESCRIPTION = '用你开着的订阅账号，自动选、满了自动换。不用官方余额。'
const OTHER_DESCRIPTION_EN = 'Uses your enabled subscription accounts with automatic selection and failover. Does not use Official Balance.'
export const NOT_OFFERED = ['这个模型没放进「智能订阅」', '请点输入栏的闪电，到「管理线路和账号」里勾上，或者在模型菜单换一个'] as const
const NOT_OFFERED_EN = ['This model is not included in Smart Subscription', 'Click the lightning icon in the input bar and enable it under "Manage routes & accounts", or pick another model from the menu'] as const
const LIVE_MODEL_DESCRIPTION = 'DeepSeek V4.1 Flash 1214，用 OpenCode Go 或 Ollama Cloud 的订阅额度；打开官方余额后可能扣费。'
const LIVE_MODEL_DESCRIPTION_EN = 'DeepSeek V4.1 Flash 1214 routed across your enabled subscription accounts; enabling Official Balance may incur charges. '

/** Times the host redoes one step whose subscription answer broke off. */
export const LIVE_STEP_RETRIES = 2
/** Handover before output belongs to this adapter. The host redoes a step only for BROKEN: DSH runs tools once the whole
 * answer is in, and keeps a broken answer out of the history, so redoing it repeats no tool and costs no money. */
export const LIVE_RETRY_POLICY: ResolvedRetryPolicy = resolveRetryPolicy({
  mode: 'normal',
  maxRetries: LIVE_STEP_RETRIES,
  retryableCodes: [LIVE_CODES.BROKEN],
  backoff: { initialDelayMs: 250, maxDelayMs: 1_000 },
}, 'smart-flash-live')

/** Thinking levels from least to most: the order DSH lists a route's efforts in and pi-ai escalates them. */
export const EFFORT_LEVELS: readonly string[] = Object.freeze(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const EFFORT_TEXT: Readonly<Record<string, string>> = Object.freeze({
  off: '不思考', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高',
})
const effortInfo = (id: string) => ({ id: id as ReasoningEffortId, name: id.charAt(0).toUpperCase() + id.slice(1) })

/** The known levels one line offers, least first; a line without effort control offers none. */
export function lineLevels(reasoning: LlmModelReasoningInfo | undefined): string[] {
  const ids = new Set(reasoning?.efforts.map(effort => String(effort.id)))
  return EFFORT_LEVELS.filter(level => ids.has(level))
}

/**
 * What DSH's model menu offers: the levels every line that takes one has, the highest ticked by default.
 * With a default the menu lists the levels by name and has no "Default" row; a pick records the level.
 */
export function commonEfforts(lines: readonly (readonly string[])[]): LlmModelReasoningInfo | undefined {
  const controlled = lines.filter(levels => levels.length > 0)
  const common = EFFORT_LEVELS.filter(level => controlled.length > 0 && controlled.every(levels => levels.includes(level)))
  return common.length ? { efforts: common.map(effortInfo), defaultEffort: common.at(-1) as ReasoningEffortId } : undefined
}

/**
 * The level one line is sent, and the panel's words for it.
 * - A flat-rate line gets the level asked; else the nearest above; else the nearest below, said so.
 * - Asked none, a main request gets the line's highest; any other request sends none, as before.
 * - A pay-as-you-go line is never told a level (more thinking there costs more), except the Messages line: it would think at its own default, so it is told like a flat-rate line.
 */
export function lineEffort(asked: string | undefined, offered: readonly string[], flatRate: boolean, main: boolean): { effort?: string; note?: string } {
  if (asked === undefined && !main) return {}
  if (!flatRate) return asked === undefined ? {} : { note: '思考：不指定强度（这条线路按用量扣费，免得多扣钱）' }
  const text = (level: string) => EFFORT_TEXT[level] ?? level
  const top = offered.at(-1)
  if (top === undefined) return { note: '思考：这条线路不能选强度，用它的默认值' }
  if (asked === undefined || asked === top) return { effort: top, note: `思考：${text(top)}` }
  if (offered.includes(asked)) return { effort: asked, note: `思考：${text(asked)}` }
  const above = offered.find(level => EFFORT_LEVELS.indexOf(level) > EFFORT_LEVELS.indexOf(asked))
  if (above !== undefined) return { effort: above, note: `思考：${text(above)}（这条线路没有“${text(asked)}”）` }
  return { effort: top, note: `思考：降到${text(top)}（你选的是“${text(asked)}”，这条线路最高只有“${text(top)}”）` }
}

/** Static logical capability with no line that can see images: text in, tools; thinking levels are read from the lines. */
export const LIVE_MODEL_INFO: Readonly<LlmResolvedModelInfo> = Object.freeze({
  provider: LIVE_PROVIDER,
  id: LIVE_MODEL,
  name: LIVE_MODEL_NAME,
  description: LIVE_MODEL_DESCRIPTION + '只发文字和工具，不发图片。',
  inputModalities: Object.freeze(['text' as const]),
  context: Object.freeze({ contextWindow: LIVE_CONTEXT_WINDOW }),
  defaultMaxTokens: defaultOutput(LIVE_CONTEXT_WINDOW),
})
const IMAGE_DESCRIPTION = LIVE_MODEL_DESCRIPTION + '带图片的消息交给能看图的线路。'
const TEXT_DESCRIPTION_EN = LIVE_MODEL_DESCRIPTION_EN + 'Text and tools only, no images.'
const IMAGE_DESCRIPTION_EN = LIVE_MODEL_DESCRIPTION_EN + 'Image messages route to vision-capable routes.'

type ImageRef = Parameters<LlmAdapter['imageRequestTarget']>[2]
type ImageTarget = ReturnType<LlmAdapter['imageRequestTarget']>

// DSH prices any tool image synchronously and throws when a model has no answer; text lines see a note instead.
const TEXT_ONLY_PRICING: LlmImageRequestPricing = {
  priceImages: images => images.map(({ attachment }) => ({ visualTokens: 0, text: textOnlyImageText(attachment) })),
}

/** What the lines in use can do with images; see {@link LiveFlashAdapter}. */
export interface LiveImageHooks {
  /** Whether some line in use accepts images. */
  readonly supportsImages?: (signal: AbortSignal | undefined, model: string) => Promise<boolean>
  /** Pricing and sizing of one line in use that accepts images, when there is one. */
  readonly imagePricing?: (model: string) => LlmImageRequestPricing | undefined
  readonly imageTarget?: (image: ImageRef, model: string) => ImageTarget | undefined
  /** The models offered besides Flash 1214. `output`: the most every line may be asked to write, once their windows are read. */
  readonly otherModels?: () => readonly { readonly id: string; readonly name: string; readonly output: number; readonly type?: string }[]
}

/** The logical adapter: a catalog entry with no transport of its own. */
export class LiveFlashAdapter extends LlmAdapter {
  /**
   * @param window - the context size to declare: the smallest among the lines in use.
   * @param images - images are declared while some line in use accepts them.
   * @param reasoning - the thinking levels to offer: see {@link commonEfforts}.
   */
  constructor(
    private readonly window: (signal: AbortSignal | undefined, model: string) => Promise<number> = () => Promise.resolve(LIVE_CONTEXT_WINDOW),
    private readonly images: LiveImageHooks = {},
    private readonly reasoning: (signal: AbortSignal | undefined, model: string) => Promise<LlmModelReasoningInfo | undefined> = () => Promise.resolve(undefined),
    private readonly locale: () => HostLocale = () => 'zh',
  ) { super() }

  #isEn(): boolean { return this.locale() === 'en' }
  #providerName(): string { return this.#isEn() ? LIVE_PROVIDER_NAME_EN : LIVE_PROVIDER_NAME }
  #modelName(): string { return this.#isEn() ? LIVE_MODEL_NAME_EN : LIVE_MODEL_NAME }
  #flashDescription(hasImage: boolean): string {
    if (this.#isEn()) return hasImage ? IMAGE_DESCRIPTION_EN : TEXT_DESCRIPTION_EN
    return hasImage ? IMAGE_DESCRIPTION : LIVE_MODEL_INFO.description!
  }
  #otherDescription(): string { return this.#isEn() ? OTHER_DESCRIPTION_EN : OTHER_DESCRIPTION }

  #other(model: string) { return this.#others().find(m => m.id === model) }
  #others() { try { return this.images.otherModels?.().filter(isChatCatalogModel) ?? [] } catch { return [] } }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: this.#providerName() }
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
    return LIVE_RETRY_POLICY
  }

  override imageRequestPricing(_provider: string, model: string): LlmImageRequestPricing {
    try {
      if (model !== LIVE_MODEL && !this.#other(model)) return TEXT_ONLY_PRICING
      const delegated = this.images.imagePricing?.(model)
      if (!delegated || typeof delegated.priceImages !== 'function') return TEXT_ONLY_PRICING
      return {
        priceImages: images => {
          try {
            const priced = delegated.priceImages(images)
            return Array.isArray(priced) && priced.length === images.length ? priced : TEXT_ONLY_PRICING.priceImages(images)
          } catch { return TEXT_ONLY_PRICING.priceImages(images) }
        },
      }
    } catch { return TEXT_ONLY_PRICING }
  }

  override imageRequestTarget(provider: string, model: string, image: ImageRef): ImageTarget {
    try {
      if (model === LIVE_MODEL || this.#other(model)) {
        const target = this.images.imageTarget?.(image, model)
        if (target !== undefined) return target
      }
    } catch { /* default geometry below */ }
    return super.imageRequestTarget(provider, model, image)
  }

  #modalities(model: string, signal?: AbortSignal): Promise<ModelModality[]> {
    return (this.images.supportsImages?.(signal, model) ?? Promise.resolve(false))
      .then(yes => yes ? ['text', 'image'] : ['text'], () => ['text'])
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const en = this.#isEn(), providerName = this.#providerName()
    const badge = { text: en ? 'Subscription' : '订阅', tone: 'info' } as const
    const inputModalities = await this.#modalities(LIVE_MODEL)
    const otherDesc = this.#otherDescription()
    return [{
      provider,
      id: LIVE_MODEL,
      name: this.#modelName(),
      description: this.#flashDescription(inputModalities.includes('image')),
      inputModalities,
      badge,
    }, ...await Promise.all(this.#others().map(async ({ id, name }) =>
      ({ provider, id, name: `${name} · ${providerName}`, description: otherDesc, inputModalities: await this.#modalities(id), badge })))]
  }

  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (model !== LIVE_MODEL && !this.#other(model)) {
      const msg = this.#isEn() ? NOT_OFFERED_EN.join('. ') + '.' : NOT_OFFERED.join('。') + '。'
      throw new LlmError(msg, 'UNKNOWN_MODEL')
    }
    const [rawWindow, inputModalities, reasoning] = await Promise.all([
      this.window(signal, model).catch(() => LIVE_CONTEXT_WINDOW),
      this.#modalities(model, signal),
      this.reasoning(signal, model).catch(() => undefined),
    ])
    const contextWindow = Number.isFinite(rawWindow) && rawWindow > 0 ? rawWindow : LIVE_CONTEXT_WINDOW
    const other = this.#other(model)
    const outputCap = other?.output !== undefined && Number.isFinite(other.output) && other.output > 0 ? other.output : Infinity
    const providerName = this.#providerName()
    return {
      ...LIVE_MODEL_INFO, provider, inputModalities, context: { contextWindow }, defaultMaxTokens: Math.min(defaultOutput(contextWindow), outputCap),
      name: other ? `${other.name} · ${providerName}` : this.#modelName(),
      description: other ? this.#otherDescription() : this.#flashDescription(inputModalities.includes('image')),
      ...other ? { id: model } : {},
      ...reasoning === undefined ? {} : { reasoning },
    }
  }

  /**
   * A request takes any level: one picked before the lines changed, or carried over from another model, is matched per line instead of refused.
   * No default here: a request naming no level keeps none, so only a main answer gets the line's highest (see {@link lineEffort}).
   * DSH asks this before it writes the user's words down, and an error here would lose them: a model no longer ticked passes with
   * the numbers of Flash 1214, and the step refuses it (step.ts).
   */
  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const ticked = model === LIVE_MODEL || this.#other(model) !== undefined
    const info = await this.resolveModel(provider, ticked ? model : LIVE_MODEL, signal).catch(() => ({ ...LIVE_MODEL_INFO, provider }))
    return { model: { ...info, ...ticked ? {} : { id: model, name: model }, reasoning: { efforts: EFFORT_LEVELS.map(effortInfo) } }, stream: options => this.stream(options) }
  }

  /** Never a transport: reaching this means the listener was bypassed. */
  override stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    throw LlmError.fromFailure({
      code: LIVE_CODES.DIRECT_STREAM,
      message: `${LIVE_PROVIDER} has no transport of its own; it is served only through its llm/stream listener`,
    })
  }
}
