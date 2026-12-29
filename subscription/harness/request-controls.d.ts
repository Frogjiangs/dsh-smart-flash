import type { Json, Turn, TurnMessage } from './harness-port.js'

type Wire = 'chat' | 'responses' | 'messages'
type Fail = (code: string) => never
export type ToolChoice = 'auto' | 'none' | 'required' | Readonly<{ type: 'function', name: string }>
export type ResponseFormat =
  | Readonly<{ type: 'text' | 'json_object' }>
  | Readonly<{ type: 'json_schema', name?: string, schema: Readonly<Record<string, Json>>, strict?: boolean, description?: string }>
export type DecodedControls = Readonly<{
  stream: boolean
  includeUsage?: boolean
  maxTokens?: number
  toolChoice?: ToolChoice
  parallelToolCalls?: boolean
  reasoningEffort?: string
  responseFormat?: ResponseFormat
  verbosity?: 'low' | 'medium' | 'high'
  anthropicBeta?: string
}> & Readonly<Record<string, Json | undefined>>

export function isObj(value: unknown): value is Record<string, unknown>
export function nonEmpty(value: unknown): value is string
export function onlyKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown>
export const fileNote: string
export const imageNote: string
export const imageRefusedNote: string
export const imageStoredNote: string
export const imageAddressNote: string
export function groupedName(group: unknown, name: string): string
export function invalid(code: string, param?: string): never
export function normalizeToolChoice(wire: Wire | 'gemini', choice: unknown, tools: Turn['tools'], fail?: Fail): ToolChoice
export function normalizeResponseFormat(wire: Wire | 'gemini', format: unknown, fail?: Fail): ResponseFormat
export function readControls(wire: Wire, body: unknown, fail?: Fail): { tools: Turn['tools'], controls: DecodedControls }
export function validateThinking(thinking: unknown, maxTokens: number | undefined, fail?: Fail): void
export function validateToolHistory(messages: readonly TurnMessage[], fail?: Fail): void
