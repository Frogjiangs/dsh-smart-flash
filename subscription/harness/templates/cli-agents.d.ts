import type { CliClientId } from './catalog.mjs'
import type { CompatibleProvider, HttpSettings, ModelProvider, Snippet } from './providers.mjs'

export interface CodexProvider {
  readonly name: 'Smart Flash'
  readonly base_url: string
  readonly env_key: string
  readonly wire_api: 'responses'
  readonly supports_standalone_web_search: false
  readonly capabilities: { readonly remote_compaction: 'unsupported', readonly external_web_access: false }
  readonly supports_websockets: false
}
export declare function codexLines(value: CodexProvider): string[]
export interface OpenCodeProvider {
  readonly name: string
  readonly package:
    | '@opencode/ai/providers/openai-compatible'
    | '@opencode/ai/providers/openai-compatible/responses'
    | '@opencode/ai/providers/anthropic'
  readonly settings: { baseURL: string }
  readonly env: readonly [string]
  readonly models: Record<string, {
    name: string, limit?: { context: number, output: number }
    capabilities: { input: ('text' | 'image')[], output: 'text'[] }
  }>
}
export interface HermesProvider {
  readonly base_url: string
  readonly key_env: string
  readonly api_mode: 'chat_completions' | 'codex_responses' | 'anthropic_messages'
  readonly models: Record<string, { context_length?: number, supports_vision?: true }>
}
export interface PiProvider extends ModelProvider {
  readonly name: 'Smart Flash'
}
export interface OmpProvider extends ModelProvider {
  readonly auth: 'apiKey'
  readonly models: readonly (ModelProvider['models'][number] & { reasoning: false })[]
}

export type CliInsertion =
  | { ownedPath: 'provider.smart_flash', value: CompatibleProvider }
  | { ownedPath: 'providers.smart_flash', value: OpenCodeProvider | HermesProvider }
  | { ownedPath: 'providers.smart-flash', value: PiProvider | OmpProvider }
  | { ownedPath: 'model_providers.smart_flash', value: CodexProvider, launch: string }

export declare function yamlProvider(name: string, value: OmpProvider | HermesProvider | Record<string, unknown>, indent?: string): string[]

/** A CLI recipe describes only one provider, even when the preview also selects a model. */
export declare function renderCliAgent(
  options: HttpSettings & { readonly id: CliClientId },
): Snippet | (Snippet & CliInsertion)
