import type { HarnessConfig, HttpSettings } from './providers.mjs'

/**
 * A bare call checks SMART_FLASH_TOKEN in a scoped shell.
 * The model flag is added only when supplied.
 */
export type CodexLaunchOptions = Pick<
  HarnessConfig,
  'tokenEnv' | 'tokenEnvVar' | 'shell' | 'lang'
> & {
  model?: string
  knownWindow?: number
  port?: number
  /** The address with /v1. It wins over the port. */
  base?: string
  images?: boolean
}

export declare function launch(options: Pick<HttpSettings, 'shell' | 'tokenEnv' | 'lang'>, command: string,
  destination?: string, settings?: Record<string, string | { home: string }>, clear?: string[]): string

export declare function renderCodexLaunch(options?: CodexLaunchOptions): string
export declare function dockerLaunch(options: Pick<HttpSettings, 'model' | 'shell' | 'tokenEnv' | 'lang'>): string

export declare const shPath: string
export declare function powerShellLaunch(text: string, resolve?: (line: string) => string): string
/** The same start file as earlier releases wrote it. */
export declare function previousLaunch(body: string): string
/** Whether the start command runs one task and quits. */
export declare function needsTask(id: string): boolean
export declare function besideText(id: string, model: string, beside?: string): string | undefined
export declare function panelLaunch(id: string, guide: { launch?: string; snippet: string; beside?: string }, model: string, env: string, windows: boolean): { command: string; script?: never } | { script: string; command?: never }

/** Only these recipes start a local CLI directly. */
export type AgentLaunchSettings = HttpSettings & (
  | {
      readonly id: 'claude-code'
      readonly wire: 'messages'
    }
  | {
      readonly id: 'gemini-cli'
      readonly wire: 'gemini'
    }
  | {
      readonly id: 'aider' | 'kimi-cli' | 'openhands' | 'grok-build'
      readonly wire: 'chat'
    }
  | {
      readonly id: 'cline'
      readonly wire: 'chat' | 'messages'
    }
  | {
      readonly id: 'copilot-cli'
      readonly wire: 'chat' | 'responses' | 'messages'
    }
  | {
      readonly id: 'openclaude'
      readonly wire: 'messages' | 'chat' | 'responses' | 'gemini'
    }
  | {
      readonly id: 'ironclaw'
      readonly wire: 'chat' | 'messages'
    }
)

/** Requires validated settings from settingsFor, including the model and variable name. */
export declare function renderAgentLaunch(options: AgentLaunchSettings): string

/** Generate a scoped Python SDK constructor for the selected wire. */
export declare function renderSdkLaunch(
  options: HttpSettings & { readonly id: 'generic' },
): string

export declare const COPILOT_CLEAR: readonly ['GH_TOKEN', 'GITHUB_TOKEN', 'COPILOT_GITHUB_TOKEN']

export type CopilotLaunchOptions = Pick<
  HarnessConfig,
  'tokenEnv' | 'tokenEnvVar' | 'shell' | 'lang' | 'maxOutputTokens'
> & {
  wire?: 'chat' | 'responses' | 'messages'
  port?: number
  base?: string
  model?: string
  knownWindow?: number
  images?: boolean
}

/** Generate a zero-disk Copilot CLI BYOK launcher clearing ambient GitHub auth tokens. */
export declare function renderCopilotLaunch(options?: CopilotLaunchOptions): string
