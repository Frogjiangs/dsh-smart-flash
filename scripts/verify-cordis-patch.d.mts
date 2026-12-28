export type CordisPatchErrorCode =
  | 'EMPTY_PATCH'
  | 'INVALID_YAML'
  | 'UNSUPPORTED_YAML_SYNTAX'
  | 'MULTI_DOCUMENT_YAML'
  | 'DUPLICATE_YAML_KEY'
  | 'LEGACY_SIMULATION_ID'
  | 'AUXILIARY_CANDIDATES_NOT_EMPTY'
  | 'AUXILIARY_MODEL_OVERRIDE'
  | 'MISSING_SMART_FLASH_MOUNT'
  | 'MISSING_AUXILIARY_MODEL_GUARD'

export interface CordisPatchResult {
  readonly ok: boolean
  readonly mountedIds: readonly string[]
  readonly auxiliaryGuarded: boolean
  readonly errors: readonly { readonly code: CordisPatchErrorCode; readonly message: string }[]
}

export declare function verifyCordisPatchContent(yaml: unknown): CordisPatchResult
export declare function verifyCordisPatchFile(filePath: string | URL): CordisPatchResult
