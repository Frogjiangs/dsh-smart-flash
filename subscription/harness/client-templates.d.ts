import type { HandoffId, HarnessAlias, HarnessConfig, HarnessId } from './templates/index.mjs'

export * from './templates/index.mjs'

/** Returns a snippet or launcher instructions without reading client configuration. */
export declare function renderHarnessConfig(clientId: HarnessId | HarnessAlias, options: HarnessConfig): string
export declare function renderHarnessConfig(clientId: HandoffId, options?: Pick<HarnessConfig, 'lang'>): string
