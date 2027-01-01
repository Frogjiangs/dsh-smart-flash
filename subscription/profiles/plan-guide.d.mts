/** Per million tokens. A cache price the provider does not publish is left out, never 0. */
export type UnitPrice = {
  readonly input: number
  readonly output: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
}

export type PlanGuide = {
  /** The oldest day among the pages behind this entry (YYYY-MM-DD). */
  readonly asOf: string
  /** One link per kind, and each address once: a plan with one page for keys and usage lists it under `key`. */
  readonly links: readonly {
    /** `key` is the chat key. `management` is a separate key that only reads usage. */
    readonly kind: 'key' | 'usage' | 'pricing' | 'terms' | 'setup' | 'management'
    readonly href: string
    /** True only for a confirmed console page where the user can act. Instructions and front doors are false. */
    readonly direct: boolean
    readonly also?: 'usage' | 'terms'
    readonly destination?: 'console' | 'plan' | 'prepaid'
    /** Set when an overseas plan only has a verified page in another language in this release. */
    readonly lang?: 'zh'
  }[]
  /** Full prices, before gifts, new-user offers and add-ons. Empty when none could be confirmed; may cover only some tiers. */
  readonly fees: readonly {
    readonly tier: string
    readonly amount: number
    readonly currency: 'USD' | 'CNY'
    readonly period: 'month' | 'year'
    readonly unit: 'account' | 'seat' | 'team'
    readonly asOf: string
    readonly source: string
  }[]
  /** What this plan's own Flash model takes from its allowance. Not a pay-as-you-go quote or an extra charge. */
  readonly rate?: {
    readonly model: string
    readonly currency: 'USD' | 'CNY'
    /** List prices converted from allowance credits, without temporary discounts. */
    readonly creditsPerYuan?: number
    /** An earlier verification of these identical prices and hours, retained for older receipts. */
    readonly previousAsOf?: string
    readonly regular: UnitPrice
    readonly peak?: UnitPrice
    readonly asOf: string
    readonly source: string
  }
}

export declare function guideFor(route: string): PlanGuide | undefined

export declare const PRICE_DAYS: number
export declare function rateWindow(sheet: { asOf: string; previousAsOf?: string }, at: number):
  { asOf: string; since: number; expires: number; expired: boolean }
export declare function planRateWindow(route: string, at: number): ReturnType<typeof rateWindow> | undefined
