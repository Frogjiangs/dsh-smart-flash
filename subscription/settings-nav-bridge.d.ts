/** Type declarations for A-09 DSH 0.4 native settings navigation bridge (`settings-nav-bridge.mjs`). */

/** `smart-flash-live` is the page this plugin registers. */
export type SettingsNavSection = 'models' | 'account' | 'smart-flash-live'

export declare const SETTINGS_NAV_SECTIONS: readonly ['models', 'account', 'smart-flash-live']

export interface NativeSettingsNavLike {
  open(target: { section: SettingsNavSection }): void | boolean | Promise<void | boolean>
}

export interface SettingsNavContextLike {
  readonly settingsNavigation?: NativeSettingsNavLike
  get?(key: string): unknown
}

export type FallbackSettingsOpener = (opts: {
  readonly section: SettingsNavSection
  readonly page: SettingsNavSection
  readonly signal?: AbortSignal
}) => boolean | Promise<boolean>

export interface OpenHostSettingsOptions {
  readonly section?: SettingsNavSection
  readonly page?: SettingsNavSection
  readonly signedIn?: boolean
  readonly preferFallback?: boolean
  readonly signal?: AbortSignal
  readonly confirmNative?: () => boolean | Promise<boolean>
  readonly fallback?: FallbackSettingsOpener
}

export type OpenHostSettingsResult = (
  | { readonly ok: true; readonly via: 'native' | 'fallback'; readonly section: SettingsNavSection }
  | { readonly ok: false; readonly via: 'fallback' | 'none'; readonly section: unknown }
) & {
  readonly nativeError?: unknown
  readonly fallbackError?: unknown
}

export declare function isValidSettingsSection(value: unknown): value is SettingsNavSection
export declare function getNativeSettingsNav(ctx: SettingsNavContextLike | null | undefined): NativeSettingsNavLike | undefined
export declare function openHostSettings(ctx: SettingsNavContextLike | null | undefined, options?: OpenHostSettingsOptions): Promise<OpenHostSettingsResult>
export declare function createSettingsNavOpener(
  ctx: SettingsNavContextLike | null | undefined,
  fallback?: FallbackSettingsOpener,
): (options?: OpenHostSettingsOptions) => Promise<boolean>
