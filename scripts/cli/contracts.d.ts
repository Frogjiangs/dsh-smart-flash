import type { BigIntStats } from 'node:fs'
import type { Readable, Writable } from 'node:stream'
import type { CommunityClientId, Write30ClientId } from '../../subscription/harness/templates/catalog.js'
import type { Write30Intent } from '../../subscription/harness/templates/write30-recipes.js'

export type Lang = 'en' | 'zh'
export type Wire = 'chat' | 'responses' | 'messages' | 'gemini'
export type Category = 'cli' | 'ext' | 'ide' | 'framework' | 'mcp'
export type Format = 'json' | 'toml' | 'yaml'
export type Transport = 'http' | 'acp' | 'bridge-mcp'
export type WritableClient = 'opencode' | 'codex-cli' | 'continue' | 'hermes' | 'pi' | 'oh-my-pi' | CommunityClientId | Write30ClientId
export type Command = 'help' | 'init' | 'doctor' | 'paths' | 'probe' | 'serve' | 'remove' | 'status' | 'scan' | 'completion' | 'diag' | 'caps'
export type Flags = Record<string, string | boolean | undefined>

export interface Settings {
  lang: Lang
  port: number
  model: string
  tokenEnvVar: string
  wire?: Wire
  shell?: 'sh' | 'pwsh'
  opencodeVersion?: 1 | 2
  contextWindow?: number
  maxOutputTokens?: number
  /** The model takes pictures. */
  images?: boolean
}

export interface Client {
  readonly id: string
  readonly label: string
  readonly category: Category
  readonly transport: Transport
  readonly wires: readonly Wire[]
  readonly status?: 'guide' | 'fixture' | 'verified'
  readonly shells?: readonly ('sh' | 'pwsh')[]
  readonly note?: string
}

export interface Listing extends Client {
  readonly defaultWire: Wire | null
  readonly writeFormats: readonly Format[]
  readonly status: NonNullable<Client['status']>
}

export interface Guide {
  readonly text: string
  readonly snippet: string
  readonly launch?: string
  readonly steps: readonly string[]
  readonly mode?: 'direct' | 'bridge-mcp'
}

type Operation =
  | { targetId: 'pi', format: 'json', operation: 'insert-provider', ownedPath: 'providers.smart-flash' }
  | { targetId: 'oh-my-pi', format: 'yaml', operation: 'insert-provider', ownedPath: 'providers.smart-flash' }
  | { targetId: 'opencode', format: 'json', operation: 'insert-provider', ownedPath: 'provider.smart_flash' | 'providers.smart_flash' }
  | { targetId: 'hermes', format: 'yaml', operation: 'insert-provider', ownedPath: 'providers.smart_flash' }
  | { targetId: 'codex-cli', format: 'toml', operation: 'append-table', ownedPath: 'model_providers.smart_flash' }
  | { targetId: 'continue', format: 'yaml', operation: 'append-model', ownedPath: 'models[Smart Flash]' }
  | {
    targetId: CommunityClientId, format: 'json' | 'toml' | 'yaml', ownedPath: string
    operation: 'create-file' | 'append-item' | 'append-tables' | 'insert-provider'
  }
  | Write30Intent
/** A whole TOML file is a string. */
export type Patch = Readonly<Operation & { value: object | string }>
export interface Plan { readonly guide: Guide, readonly patch?: Patch }
export interface Registry {
  listHarnesses(options: { category?: Category, lang: Lang }): readonly Client[]
  getHarness(id: string, lang?: Lang): Client | undefined
  renderHarnessPlan(id: string, settings: Settings): Plan | Promise<Plan>
}
export interface Clients {
  list(lang: Lang, category?: Category): Listing[]
  get(id: string, lang?: Lang): Client
  plan(row: Client, settings: Settings, requested?: string): Promise<Plan>
}

export interface Dependencies extends Partial<Registry> {
  homedir?: string
  pathEntries?: readonly string[]
  fetchImpl?: import('./status-cmd.mjs').StatusFetch
  statusResult?: import('./diag-bundle.mjs').DiagBundleOptions['statusResult']
  telemetrySnapshot?: import('./diag-bundle.mjs').DiagBundleOptions['telemetrySnapshot']
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  registry?: Registry
  stdin?: Readable & { isTTY?: boolean }
  stderr?: Writable & { isTTY?: boolean }
  renderHarnessConfig?(id: string, settings: Omit<Settings, 'lang' | 'wire'>): string
  /** The host can verify a saved entry even when its template has changed. */
  verifyEntry?(bytes: Buffer): boolean
  /** Host receipt. Capture the writer's validated bytes, never a later disk read. */
  onPlannedWrite?(bytes: Buffer, edit: { action: 'created' | 'updated' | 'unchanged'; paths: readonly string[]; byokSetting?: 'created' | 'updated'; byokBlank?: true; jsonAdded?: string[] }): void
  panelBackup?: boolean
  beforePublish?(): void | Promise<void>
}

export interface ConfigTarget {
  id?: string
  directories: string[]
  directory: string
  file: string
  display: string
  competing: string[]
  /** Blocks a write only while the target file is missing. */
  legacy?: string[]
  /** Other settings that must not override the entry. */
  guards?: string[]
}
export interface Snapshot {
  stat?: BigIntStats
  bytes?: Buffer
}
export interface PatchPlan {
  jsonAdded?: string[]
  status: 'created' | 'updated' | 'unchanged'
  bytes: Buffer
  /** The entry is one an older version wrote. */
  old?: boolean
}
export interface WriteReport {
  status: PatchPlan['status'] | 'dry-run' | 'failed' | 'removed' | 'deleted' | 'absent'
  action?: 'created' | 'updated' | 'removed' | 'deleted'
  target: string
  paths: string[]
  published?: boolean
  backup?: string
  extraBackup?: string
}
export interface Check {
  id: string
  state: 'pass' | 'fail' | 'skip'
  code: string
  action?: string
}
export interface Result extends Partial<Guide> {
  text: string
  ok: boolean
  error?: string
  clientId?: string
  wire?: Wire | null
  transport?: Transport
  harnesses?: Listing[]
  write?: WriteReport
  checks?: Check[]
}
export interface CliResult extends Result {
  command: Command
  lang: Lang
}
