export declare const DSH_HOME_DIR_NAME: '.dsh'
export declare const DSH_HOME_ENV: 'DSH_HOME'

export interface DshDataDirOptions {
  configured?: string
  platform?: NodeJS.Platform
  env?: Readonly<Record<string, string | undefined>>
  homedir?: string
}

export interface SmartFlashPaths {
  configDir: string
  dshHome: string
  stateDir: string
  logsDir: string
}

export interface DshCliResolveOptions {
  platform?: NodeJS.Platform
  env?: Readonly<Record<string, string | undefined>>
  homedir?: string
  installDir?: string
  existsSync?: (path: string) => boolean
}

export interface MainEntrypointOptions {
  platform?: NodeJS.Platform
  realpathSync?: (path: string) => string
}

export declare function resolveDshDataDir(opts?: DshDataDirOptions): string
export declare function resolveConfigDir(opts?: DshDataDirOptions): string
export declare function resolveSmartFlashPaths(opts?: DshDataDirOptions): SmartFlashPaths
export declare function resolveDshCliCandidates(opts?: DshCliResolveOptions): string[]
export declare function resolveDshCliPath(opts?: DshCliResolveOptions): string | undefined
export declare function resolveDshAppDir(
  installDir: string | undefined,
  opts?: Pick<DshCliResolveOptions, 'platform' | 'existsSync'>,
): string | undefined
export declare function isMainEntrypoint(metaUrl: string, argv1?: string, opts?: MainEntrypointOptions): boolean
