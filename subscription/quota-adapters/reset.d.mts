export type LegacyWindow<Key extends string = 'rolling' | 'weekly'> = {
  key: Key
  percent: number
  status: 'ok' | 'rate-limited'
  resetsAt?: string
}
export declare function normalizeResetIso(value: unknown): string | undefined
export declare function isWindowExpired(window: { readonly resetsAt?: string } | undefined, now?: number): boolean
