import type { Turn } from './harness-port.js'

type ReasoningField = 'reasoning_content' | 'reasoning'
type WirePolicy = Readonly<{
  allowedBetas?: readonly string[]
  reasoningField?: ReasoningField
  thinkingModes?: readonly string[]
  toolChoices?: readonly string[]
  parallelToolCalls?: boolean
  responseFormats?: readonly string[]
  strictSchema?: boolean
}>
type ScopedRow = Readonly<{
  id: string
  maxOutputTokens?: number
  capabilities?: Readonly<{
    wires?: readonly string[]
    toolWires?: readonly string[]
    streaming?: boolean
    reasoning?: boolean
    json_object?: boolean
    json_schema?: boolean
    parallel_tool_calls?: boolean
  }>
  policy?: Readonly<Partial<Record<'chat' | 'responses' | 'messages' | 'gemini', WirePolicy>>>
}>

export function checkModelControls<T extends Turn>(turn: T, row: string | ScopedRow): {
  turn: T
  reasoningField?: ReasoningField
}
