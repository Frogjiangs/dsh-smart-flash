import type { ReadContext, Reading } from './types.mjs'

export declare const ZENMUX_TARGETS: Readonly<{
  default: Readonly<{
    variant: 'default'
    baseURL: 'https://zenmux.ai/api/v1'
    endpoint: 'https://zenmux.ai/api/v1/management/subscription/detail'
  }>
}>

export type ZenMuxReading = Reading & Readonly<{ spendPolicy: 'unknown'; proof?: never }>
type Context = ReadContext<'zenmux'>
export type ZenMuxReadContext = Pick<Context, 'now' | 'get'> & Partial<Pick<Context, 'signal' | 'model' | 'diff'>> & Readonly<{
  variant: string
  baseURL?: string
  url?: string
  /** Standard callers bind the validated management key to get. Check explicit keys from direct callers too. */
  token?: string
}>

export declare function parseZenMuxDetail(payload: unknown, observedAt?: number, diff?: ReadContext['diff']): ZenMuxReading
export declare const zenmuxAdapter: Readonly<{
  id: 'zenmux'
  read: (ctx: ZenMuxReadContext) => Promise<ZenMuxReading>
}>
export default zenmuxAdapter
