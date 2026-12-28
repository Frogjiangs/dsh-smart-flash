import type { Category, Command, Flags, Format, Lang, Settings, WritableClient } from './contracts.js'

export const LEGACY_IDS: readonly string[]
export const DEFAULT_PORT: 18432
export const DEFAULT_MODEL: 'deepseek-v4.1-flash-1214'
export const DEFAULT_TOKEN_ENV: 'SMART_FLASH_TOKEN'
export const OFF: Record<Lang, string>
export const categories: Category[]
export const formats: Readonly<Record<WritableClient, Format>>
export const ERRORS: Record<string, [string, string]>
export class CliError extends Error {}
export function requireOption(valid: unknown, code?: string): asserts valid
export function errorText(code: string, lang: Lang): string
export function withWriteErrors<T>(action: () => T): T
export function publicCode(error: unknown, fallback?: string): string
export function usage(command: Command, lang: Lang, ids?: readonly string[]): string
export function positive(raw: string, max?: number): number
export function envName(name: string): string
export function config(values: Flags): Pick<Settings, 'port' | 'tokenEnvVar'>
