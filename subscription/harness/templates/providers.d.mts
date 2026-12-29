import type {
  HarnessRow, HarnessShell, HarnessLang, HarnessWire, DirectClientId, AcpClientId, DispatchClientId,
} from './catalog.mjs'

export function zedCapabilities(wire: HarnessWire, images?: boolean): Record<string, boolean>

export interface HarnessConfig {
  port: number
  model: string
  /** Omit for the first wire advertised by this client. */
  wire?: HarnessWire
  shell?: HarnessShell
  lang?: HarnessLang
  /** Process environment variable name. Defaults to SMART_FLASH_TOKEN. */
  tokenEnv?: string
  /** Legacy spelling used by the CLI. */
  tokenEnvVar?: string
  opencodeVersion?: 1 | 2
  contextWindow?: number
  maxContextTokens?: number
  /** Published output limit of the model. At most half of the context window is used. */
  maxOutputTokens?: number
  /** True if the model can look at pictures. The client is then told so where it has a setting for it. */
  images?: boolean
}

export interface HttpSettings {
  readonly id: DirectClientId
  readonly lang: HarnessLang
  readonly shell: HarnessShell
  readonly wire: HarnessWire
  readonly tokenEnv: string
  readonly model: string
  readonly base: string
  readonly origin: string
  readonly endpoint: string
  readonly contextWindow: number
  /** Absent when the window above is only the default. */
  readonly knownWindow?: number
  readonly maxOutputTokens?: number
  readonly images?: true
  readonly opencodeVersion: 1 | 2
}
export interface HandoffSettings {
  readonly id: AcpClientId | DispatchClientId
  readonly lang: HarnessLang
  readonly wire: null
}
export interface Snippet {
  readonly snippet: string
  readonly launch?: string
  readonly instructions?: readonly string[]
}
export interface ModelProvider {
  readonly baseUrl: string
  readonly api: 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai'
  readonly apiKey: string
  readonly models: readonly { id: string, name: string, contextWindow?: number, maxTokens?: number, input?: ('text' | 'image')[] }[]
}
export interface CompatibleProvider {
  readonly name: string
  readonly npm: '@ai-sdk/anthropic' | '@ai-sdk/openai-compatible'
  readonly options: { baseURL: string, apiKey: string }
  readonly models: Record<string, {
    name: string, limit?: { context: number, output: number }
    attachment?: true, modalities?: { input: ('text' | 'image')[], output: 'text'[] }
  }>
}

export declare function json(value: object): string
export declare function validateTokenName(name: unknown, lang?: HarnessLang): asserts name is string
export declare function validateModel(model: unknown, lang?: HarnessLang): asserts model is string
export declare function settingsFor(
  row: HarnessRow, options: Partial<HarnessConfig>,
): HttpSettings | HandoffSettings
export declare function modelProvider(settings: HttpSettings, pi?: boolean): ModelProvider
export declare function compatibleProvider(settings: HttpSettings): CompatibleProvider
export declare function manualProfile(settings: HttpSettings): string
