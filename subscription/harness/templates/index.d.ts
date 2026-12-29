import type { FormattedHarnessGuide } from '../../probe-format-i18n.mjs'
import type {
  AcpClientId, CommunityClientId, DispatchClientId, HandoffAlias, HarnessAlias, HarnessId, HarnessWire,
} from './catalog.mjs'
import type { CompatibleProvider, HarnessConfig } from './providers.mjs'
import type { CodexProvider, HermesProvider, OmpProvider, OpenCodeProvider, PiProvider } from './cli-agents.mjs'
import type { ContinueModel } from './ide-extensions.mjs'
import type { Write30Intent } from './write30-recipes.mjs'

export * from './catalog.mjs'
export { isWrite30 } from './write30-recipes.mjs'
export { COPILOT_CLEAR, renderCodexLaunch, renderCopilotLaunch, type CodexLaunchOptions, type CopilotLaunchOptions } from './launchers.mjs'
export type { HarnessConfig } from './providers.mjs'

/** Only the named entries can be added. No default selection is owned. */
export type HarnessPatch =
  | {
      readonly targetId: 'codex-cli'
      readonly format: 'toml'
      readonly operation: 'append-table'
      readonly ownedPath: 'model_providers.smart_flash'
      readonly value: CodexProvider
    }
  | ({
      readonly targetId: 'opencode'
      readonly format: 'json'
      readonly operation: 'insert-provider'
    } & (
      | { readonly ownedPath: 'provider.smart_flash', readonly value: CompatibleProvider }
      | { readonly ownedPath: 'providers.smart_flash', readonly value: OpenCodeProvider }
    ))
  | {
      readonly targetId: 'continue'
      readonly format: 'yaml'
      readonly operation: 'append-model'
      readonly ownedPath: 'models[Smart Flash]'
      readonly value: ContinueModel
    }
  | {
      readonly targetId: 'hermes'
      readonly format: 'yaml'
      readonly operation: 'insert-provider'
      readonly ownedPath: 'providers.smart_flash'
      readonly value: HermesProvider
    }
  | {
      readonly targetId: 'oh-my-pi'
      readonly format: 'yaml'
      readonly operation: 'insert-provider'
      readonly ownedPath: 'providers.smart-flash'
      readonly value: OmpProvider
    }
  | {
      readonly targetId: 'pi'
      readonly format: 'json'
      readonly operation: 'insert-provider'
      readonly ownedPath: 'providers.smart-flash'
      readonly value: PiProvider
    }
  | {
      readonly targetId: CommunityClientId
      readonly format: 'json' | 'toml' | 'yaml'
      readonly operation: 'create-file' | 'append-item' | 'append-tables' | 'insert-provider'
      readonly ownedPath: string
      /** A whole TOML file is a string. */
      readonly value: object | string
    }
  | Write30Intent

export interface HarnessGuide extends FormattedHarnessGuide {
  readonly clientId: HarnessId
  readonly wire: HarnessWire | null
  /** Qualification of the selected wire. */
  readonly status: 'guide' | 'fixture'
  /** Settings the start file writes beside itself. */
  readonly beside?: string
}

export interface HarnessPlan {
  readonly guide: HarnessGuide
  readonly patch?: HarnessPatch
}
/** Community recipes that accept --context-window with --write. */
export declare function isCommunity(id: string): id is CommunityClientId
/** Client and wire pairs that accept --max-output-tokens with --write. */
export declare function takesOutputLimit(id: string, wire: HarnessWire | null | undefined): boolean
export declare function takesContextWindow(id: string): boolean
export declare function formerLimits(id: string, wire: HarnessWire | null | undefined, output?: number): { window: boolean, output: boolean }
export type HandoffId = DispatchClientId | AcpClientId | HandoffAlias
export declare function renderHarnessPlan(
  id: HarnessId | HarnessAlias, options: HarnessConfig,
): HarnessPlan
export declare function renderHarnessPlan(
  id: HandoffId, options?: Pick<HarnessConfig, 'lang'>,
): HarnessPlan
