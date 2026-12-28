import type { QuotaAdapter } from './types.mjs'
import type { LegacyWindow } from './reset.mjs'

export declare const OLLAMA_BALANCE_URL: 'https://ollama.com/api/balance'
export declare function parseOllamaBalance(json: unknown, options?: { model?: string, now?: number }):
  | {
      eligible: boolean
      model?: string
      includedUsd: number
      hasIncludedCredit: boolean
      allowanceUsd?: number
      resetsAt?: string
    }
  | { eligible: boolean, model?: string, windows: LegacyWindow[] }
  | undefined
export declare const ollamaAdapter: QuotaAdapter<'ollama'>
export default ollamaAdapter
