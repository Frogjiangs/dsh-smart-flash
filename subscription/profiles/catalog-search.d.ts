import type { CatalogIntro } from './catalog-0615.mjs'

export interface ProviderSearchMeta extends CatalogIntro {
  readonly keyPage?: string
}

export declare function isGoRoute(routeOrId: unknown): boolean
export declare function providerSearchMeta(routeOrId: string): ProviderSearchMeta | undefined
export declare function matchesProviderQuery(routeOrId: string, displayName: string, query: string): boolean
