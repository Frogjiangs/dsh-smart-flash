/** Canonical identifiers only. Aliases never appear as extra list entries. */
export type CliClientId =
  | 'claude-code' | 'codex-cli' | 'gemini-cli' | 'opencode' | 'crush' | 'goose' | 'aider'
  | 'qwen-code' | 'droid' | 'pi' | 'openhands' | 'plandex' | 'mistral-vibe' | 'hermes'
  | 'oh-my-pi' | 'kimi-cli' | 'forgecode' | 'letta-code' | 'codebuddy' | 'iflow'
  | 'junie-cli' | 'command-code' | 'mimo-code' | 'grok-build' | 'codewhale' | 'nanocoder'
  | 'copilot-cli' | 'cline' | 'open-interpreter' | 'deepagents' | 'jcode'
  | 'openclaude' | 'gajae-code' | 'docker-agent' | 'octofriend' | 'mini-swe-agent'
/** Clients rendered by community-plan.mjs. */
export type CommunityClientId =
  | 'goose' | 'mistral-vibe' | 'junie-cli' | 'kilo-code' | 'command-code' | 'crush' | 'mimo-code' | 'kimi-cli'
  | 'grok-build' | 'codewhale' | 'qwen-code' | 'droid' | 'codebuddy' | 'nanocoder'
  | 'cline' | 'copilot-byok' | 'open-interpreter' | 'deepagents' | 'jcode'
  | 'gajae-code' | 'docker-agent' | 'octofriend' | 'mini-swe-agent' | 'nullclaw'
/** Clients rendered by write30-recipes.mjs. */
export type { Write30Id as Write30ClientId } from './write30-recipes.mjs'
export type ExtensionClientId =
  | 'roo-code' | 'zoo-code' | 'kilo-code' | 'continue' | 'copilot-byok' | 'jetbrains-ai'
  | 'avante-nvim' | 'codecompanion-nvim' | 'gptel'
export type AcpClientId = 't3-code' | 'qoder' | 'toad'
export type IdeClientId = 'zed' | 'void' | 'trae' | 'warp' | AcpClientId
export type FrameworkClientId =
  | 'openclaw' | 'generic' | 'nanoclaw' | 'zeroclaw' | 'cherry-studio' | 'nanobot' | 'picoclaw'
  | 'ironclaw' | 'nullclaw' | 'qwenpaw' | 'workbuddy'
export type DispatchClientId =
  | 'amp' | 'augment' | 'cursor' | 'windsurf' | 'kiro' | 'antigravity'
  | 'rovo-dev' | 'amazon-q' | 'claude-desktop'
export type DirectClientId =
  | CliClientId | ExtensionClientId | Exclude<IdeClientId, AcpClientId> | FrameworkClientId
export type HarnessId = DirectClientId | DispatchClientId | AcpClientId
export type HandoffAlias =
  | 't3' | 'qoder-cli' | 'qoder-ide' | 'toad-acp' | 'sourcegraph-amp' | 'auggie' | 'augment-cli' | 'augment-code'
  | 'kiro-cli' | 'agy' | 'antigravity-ide' | 'antigravity-cli' | 'antigravity-app' | 'rovodev' | 'atlassian-rovo' | 'q-cli' | 'amazon-q-cli'
export type HarnessAlias =
  | HandoffAlias | 'claude' | 'codex' | 'gemini' | 'charm-crush' | 'block-goose' | 'qwen' | 'factory-droid'
  | 'pi-coding-agent' | 'pi-mono' | 'vibe' | 'hermes-agent' | 'nous-hermes' | '赫尔墨斯' | 'omp'
  | 'kimi' | 'kimi-code' | 'forge' | 'letta' | 'codebuddy-cli' | 'iflow-cli' | 'junie' | 'roo' | 'zoo' | 'zoocode' | 'kilo'
  | 'vscode-copilot' | 'copilot' | 'vscode' | 'jetbrains' | 'avante' | 'mcphub-nvim'
  | 'neovim' | 'nvim' | 'codecompanion' | 'emacs-gptel' | 'void-editor' | 'warp-ai' | 'warp-terminal'
  | 'cherrystudio' | 'cherry' | 'hkuds-nanobot' | 'github-copilot-cli' | 'cline-cli' | 'interpreter' | 'dcode' | 'deepagents-code'
  | 'open-claude' | 'gjc' | 'gajae' | 'cagent' | 'octo' | 'mini' | 'mswea' | 'near-ironclaw' | 'copaw'

export type HarnessCategory = 'cli' | 'ext' | 'ide' | 'framework' | 'mcp'
export type HarnessWire = 'chat' | 'responses' | 'messages' | 'gemini'
export type HarnessTransport = 'http' | 'acp' | 'bridge-mcp'
export type HarnessShell = 'sh' | 'pwsh'
export type HarnessLang = 'en' | 'zh'
export type PatchFormat = 'json' | 'toml' | 'yaml'
export interface HarnessRow {
  readonly id: HarnessId
  readonly label: string
  readonly category: HarnessCategory
  readonly transport: HarnessTransport
  readonly wires: readonly HarnessWire[]
  readonly defaultWire: HarnessWire | null
  readonly shells: readonly HarnessShell[]
  readonly aliases: readonly HarnessAlias[]
  readonly recipe: HarnessId
  readonly patch?: PatchFormat
  readonly writeFormats: readonly PatchFormat[]
  readonly realClientTested: boolean
  /** The service ended or the project stopped. Shown only to people who search for it or have it installed. */
  readonly retired?: true
  readonly fixtureWires: readonly HarnessWire[]
  /** Qualification of defaultWire. Other wires are qualified independently. */
  readonly status: 'guide' | 'fixture'
  readonly noteKey: HarnessId
  readonly note: string
}

export declare const HARNESS_IDS: readonly HarnessId[]
export declare const HARNESS_ROWS: readonly HarnessRow[]
export declare function listHarnesses(options?: {
  category?: HarnessCategory
  lang?: HarnessLang
}): readonly HarnessRow[]
export declare function getHarness(id: HarnessId | HarnessAlias, lang?: HarnessLang): HarnessRow
export declare function getHarness(id: string, lang?: HarnessLang): HarnessRow | undefined
