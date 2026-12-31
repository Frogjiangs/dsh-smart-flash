import type { CatalogIntro, CatalogProfile } from './catalog-0615.mjs'

export declare function isBailianConsole(origin: string): boolean
export declare function plansForHost(query: string): readonly CatalogProfile[] | undefined
export declare function plansForPage(input: string): readonly CatalogProfile[] | undefined

export interface ProviderSearchMeta extends CatalogIntro {
  readonly keyPage?: string
}

export declare function isGoRoute(routeOrId: unknown): boolean
export declare function providerSearchMeta(routeOrId: string): ProviderSearchMeta | undefined
export declare function matchesProviderQuery(routeOrId: string, displayName: string, query: string): boolean
