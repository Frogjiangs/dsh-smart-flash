export type ScanCategory = 'cli' | 'ext' | 'ide' | 'framework' | 'mcp'
export type ScanIntegrationMode = 'write-25' | 'env-launcher' | 'bridge-mcp' | 'acp' | 'eol-legacy'

export interface ScanCatalogOptions {
  home?: string | undefined
  env?: Record<string, string | undefined> | undefined
  platform?: NodeJS.Platform | undefined
  lang?: 'en' | 'zh' | undefined
}

export interface ScanCatalogProbe {
  readonly id: string
  readonly label: string
  readonly category: ScanCategory
  readonly mode: ScanIntegrationMode
  readonly eol: boolean
  readonly bins: readonly string[]
  readonly files: readonly string[]
  readonly dirs: readonly string[]
  readonly sharedMcpFiles: readonly string[]
  readonly configDisplay?: string
  readonly unsafeEnv: boolean
  readonly outsideHome: boolean
  readonly nextCommand: string
}

export const WRITE30_PROMOTED: readonly ['zed', 'openclaw', 'nanobot', 'zeroclaw', 'aider']
export const EOL_IDS: readonly string[]
export const SCAN_INTEGRATION_MODES: readonly ScanIntegrationMode[]

export function resolveScanHome(options?: Omit<ScanCatalogOptions, 'lang'>): string
export function buildScanCatalog(options?: ScanCatalogOptions): readonly ScanCatalogProbe[]
export function getScanProbe(id: string, options?: ScanCatalogOptions): ScanCatalogProbe | undefined
