import type { CatalogProfile } from './catalog-0615.mjs'

export declare const TENCENT_TOKENHUB_MODELS: readonly string[]
export declare const TENCENT_FLASH_1214_IDS: readonly ['deepseek-v4.1-flash-1214', 'deepseek/deepseek-flash']
export declare const TENCENT_REJECTED_BASES: readonly string[]
export declare const BAIDU_QIANFAN_MODELS: readonly string[]
export declare function isValidTencentTokenPlanKey(secret: unknown): secret is string
export declare function unsupportedTencentUrlReason(baseURL: unknown): string | undefined
export declare const TENCENT_TOKENHUB_PERSONAL: CatalogProfile
export declare const BAIDU_QIANFAN_PERSONAL: CatalogProfile
export declare const TENCENT_QIANFAN_PROFILES: readonly [CatalogProfile, CatalogProfile]
