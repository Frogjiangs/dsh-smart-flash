/** Type declarations for A-05 DSH native locale bridge (`host-locale-bridge.mjs`). */

export type UiLocale = 'zh' | 'en'

export declare const LOCALE_STORAGE_KEY: 'smart-flash.locale'

export interface StorageLike {
  getItem?(key: string): string | null
  setItem?(key: string, value: string): void
  removeItem?(key: string): void
}

export interface DshLocaleSnapshot {
  readonly active?: string
  readonly revision?: number
}

export interface DshLocaleRuntimeLike {
  getSnapshot?(): DshLocaleSnapshot | undefined
  subscribe?(listener: (snapshot?: DshLocaleSnapshot) => void): (() => void) | void
}

export interface DshLocaleContextLike {
  readonly locale?: DshLocaleRuntimeLike
  get?(key: string): unknown
  on?(event: string, listener: (snapshot?: DshLocaleSnapshot) => void): (() => void) | void
}

export interface EffectiveLocaleSources {
  readonly override?: string | null
  readonly storage?: StorageLike | null
  readonly storageKey?: string
  readonly search?: string | null
  readonly env?: Readonly<Record<string, string | undefined>> | null
  readonly hostLocale?: string | null
  readonly fallback?: UiLocale
}

export interface HostLocaleBridgeOptions extends Omit<EffectiveLocaleSources, 'hostLocale'> {
  readonly onChange?: (locale: UiLocale) => void
}

export interface HostLocaleBridge {
  getLocale(): UiLocale
  isFollowingHost(): boolean
  setOverride(next: UiLocale | 'auto' | null | undefined): UiLocale
  subscribe(listener: (locale: UiLocale) => void): () => void
  label(zh: string, en: string): () => string
  dispose(): void
}

export declare function normalizeExplicitLocale(raw: unknown): UiLocale | undefined
export declare function mapHostLocale(raw: unknown): UiLocale | undefined
export declare function readStorageLocale(storage: StorageLike | null | undefined, key?: string): UiLocale | undefined
export declare function readQueryLocale(search: unknown): UiLocale | undefined
export declare function readEnvLocale(env: Readonly<Record<string, string | undefined>> | null | undefined): UiLocale | undefined
export declare function resolveEffectiveLocale(sources?: EffectiveLocaleSources): UiLocale
export declare function createHostLocaleBridge(ctx: DshLocaleContextLike | null | undefined, options?: HostLocaleBridgeOptions): HostLocaleBridge
