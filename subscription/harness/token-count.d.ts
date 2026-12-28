import type { Turn } from './harness-port.js'
import type { DecodeContext } from './gateway-types.js'

export type CountInput = Pick<Turn, 'messages'> & Partial<Pick<Turn, 'tools' | 'wire'>>
export function estimateMessagesTokens(decoded: CountInput): number
export function countMessagesTokens(body: Readonly<Record<string, unknown>>, ctx?: Pick<DecodeContext, 'headers'>): number
