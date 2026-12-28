export function valid(ok: unknown): asserts ok
export function consistent(ok: unknown): asserts ok
export function safeKey(key: string): void
export function settled(id: string, value: unknown): unknown
export function isSecret(value: unknown): value is string
export function mapping(value: unknown): value is Record<string, unknown>
export function sorted(value: unknown): string
export function tomlRows(source: string): { start: number, end: number, body: string, comments: string }[]
export function tomlKeys(text: string): [string[], string]
export function parseToml(source: string, id?: string): { root: Record<string, unknown>, offset: number }
export function parseYaml(source: string, id?: string): {
  root: Record<string, unknown>
  offset: number
  indent: number
  bounds: { offset?: number, indent?: number, emptyStart?: number }
}
