export type Write30Id = 'zed' | 'openclaw' | 'nanobot' | 'zeroclaw' | 'aider'
export type Write30Format = 'json' | 'toml' | 'yaml'
export type Write30Wire = 'chat' | 'responses' | 'messages' | 'gemini'
export type Write30Operation = 'insert-nested' | 'insert-multi' | 'append-table' | 'append-yaml-item'

export interface Write30RecipeOptions {
  lang?: 'en' | 'zh'
  wire?: Write30Wire
  shell?: 'sh' | 'pwsh'
  port?: number
  model?: string
  tokenEnv?: string
  tokenEnvVar?: string
  contextWindow?: number
  maxContextTokens?: number
  maxOutputTokens?: number
  images?: boolean
}

export interface NormalizedWrite30Options {
  readonly id: Write30Id
  readonly lang: 'en' | 'zh'
  readonly wire: Write30Wire
  readonly shell: 'sh' | 'pwsh'
  readonly port: number
  readonly model: string
  readonly tokenEnv: string
  readonly contextWindow: number
  readonly origin: string
  readonly base: string
  readonly images: boolean
  readonly maxOutputTokens?: number
}

export interface Write30Recipe {
  id: Write30Id
  format: Write30Format
  wire: Write30Wire
  settings: NormalizedWrite30Options
  operation: Write30Operation
  ownedPath: string
  ownedPaths: string[]
  value: Record<string, unknown>
  snippet: string
  instructions: string[]
  launch?: string
  beside?: string
}

export interface Write30Intent {
  readonly targetId: Write30Id
  readonly format: Write30Format
  readonly operation: Write30Operation
  readonly ownedPath: string
  readonly ownedPaths: readonly string[]
  readonly value: Record<string, unknown>
}

export const WRITE30_FORMATS: Readonly<Record<Write30Id, Write30Format>>
export const WRITE30_WIRES: Readonly<Record<Write30Id, readonly Write30Wire[]>>
export const WRITE30_IDS: readonly Write30Id[]

export function isWrite30(id: unknown): id is Write30Id
export function write30Wires(id: unknown): readonly Write30Wire[] | undefined
export function write30TakesOutputLimit(id: unknown, wire: Write30Wire): boolean
export function normalizeWrite30Options(id: Write30Id, opts?: Write30RecipeOptions): NormalizedWrite30Options
export function renderWrite30Recipe(id: Write30Id, opts?: Write30RecipeOptions): Write30Recipe
export function write30Intent(id: Write30Id, recipe: Write30Recipe): Write30Intent
