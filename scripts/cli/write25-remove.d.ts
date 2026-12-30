import type { Buffer } from 'node:buffer'

export type Write25Id = 'zed' | 'openclaw' | 'nanobot' | 'zeroclaw' | 'aider'
export interface Write25Options {
  wire?: 'chat' | 'responses' | 'messages' | 'gemini'
  model?: string; port?: number; tokenEnv?: string; tokenEnvVar?: string
  contextWindow?: number; maxContextTokens?: number; maxOutputTokens?: number
  lang?: 'en' | 'zh'; shell?: 'sh' | 'pwsh'
}
export type Write25Removal =
  | { status: 'absent', nextBytes: Buffer, changed: false }
  | { status: 'removed', nextBytes: Buffer, changed: true }

/** Use the original write options. Conflicts and invalid inputs throw Write30Error. */
export function planWrite25Remove<T extends Uint8Array | string | undefined>(
  original: T, id: Write25Id, opts?: Write25Options,
): T extends undefined ? { status: 'absent', nextBytes: undefined, changed: false } : Write25Removal

/** Host only. Validate the collected entry against its receipt before using nextBytes. */
export function inspectWrite25Entry(original: Buffer, id: Write25Id, opts: Write25Options,
  record: (path: string, text: string, kept?: boolean) => void, jsonAdded?: readonly string[]): Write25Removal
