import type {
  AcpClientId,
  DispatchClientId,
  FrameworkClientId,
  IdeClientId,
} from './catalog.mjs'
import type {
  HandoffSettings,
  HttpSettings,
  Snippet,
} from './providers.mjs'

/** The Bridge client name for a requested ID or alias. */
export declare function bridgeClient(
  id: DispatchClientId | AcpClientId, requested: string,
): DispatchClientId | AcpClientId | 'auggie'

/** Local handoff guides use neither credentials nor inference endpoints. */
export declare function renderLocalHandoff(
  options: HandoffSettings,
): Snippet

type IdeSettings = HttpSettings & {
  readonly id: Exclude<IdeClientId, AcpClientId>
  readonly wire: 'chat' | 'responses' | 'messages'
}

type FrameworkSettings = HttpSettings & {
  readonly id: FrameworkClientId
}

export interface ZedRecipe extends Snippet {
  /** Process-only environment assignment, kept outside strict JSON. */
  readonly instructions: readonly [string]
}

export declare function renderIdeOrFramework(
  options: IdeSettings & { readonly id: 'zed' },
): ZedRecipe

export declare function renderIdeOrFramework(
  options: IdeSettings,
): Snippet

export declare function renderIdeOrFramework(
  options: FrameworkSettings,
): Snippet
