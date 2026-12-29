import type { ExtensionClientId } from './catalog.mjs'
import type { HttpSettings, Snippet } from './providers.mjs'

interface ContinueBase {
  readonly capabilities?: readonly ['tool_use', 'image_input']
  readonly defaultCompletionOptions?: { contextLength?: number, maxTokens?: number }
  readonly name: 'Smart Flash'
  readonly model: string
  readonly apiBase: string
  readonly apiKey: `\${{ secrets.${string} }}`
}

export type ContinueModel = ContinueBase & (
  | {
      readonly provider: 'openai'
      readonly useResponsesApi: false
    }
  | {
      readonly provider: 'anthropic'
      readonly useResponsesApi?: never
    }
)

export interface ContinueRecipe extends Snippet {
  readonly ownedPath: 'models[Smart Flash]'
  readonly value: ContinueModel
}

type ContinueSettings = HttpSettings & {
  readonly id: 'continue'
  readonly wire: 'chat' | 'messages'
}

type ManualSettings = HttpSettings & {
  readonly id: Exclude<ExtensionClientId, 'continue'>
  readonly wire: 'chat' | 'messages' | 'responses'
}

export declare function renderExtension(
  options: ContinueSettings,
): ContinueRecipe
export declare function renderExtension(
  options: ManualSettings,
): Snippet
