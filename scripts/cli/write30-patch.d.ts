import type { Write30Id, Write30Intent, Write30RecipeOptions, Write30Wire } from '../../subscription/harness/templates/write30-recipes.js'

export const MAX_BYTES: number

export class Write30Error extends Error {
  readonly code: string
  constructor(code: string, message?: string)
}

export interface Write30PatchResult {
  status: 'created' | 'updated' | 'unchanged'
  old?: boolean
  jsonAdded?: string[]
  bytes: Buffer
  intent: Write30Intent
}

export interface Write30ExtractedSizes {
  contextWindow?: number
  maxOutputTokens?: number
}

export function isPreviousZedProvider(actual: unknown, expected: Record<string, unknown>): boolean
export { parseJson } from './write30-parse.js'
export function enableModelImages(bytes: Buffer, id: 'zed' | 'openclaw', wire: string): Buffer | undefined
export function parseToml(source: string): { root: Record<string, unknown> }
export function parseYamlSeq(source: string): { root: Record<string, unknown>[] }
export function planWrite30Patch(
  original: Buffer | Uint8Array | undefined,
  id: Write30Id,
  opts?: Write30RecipeOptions,
): Write30PatchResult
export function extractWrite30Sizes(
  id: Write30Id,
  wire: Write30Wire,
  bytes: Buffer | Uint8Array,
  model?: string,
): Write30ExtractedSizes
