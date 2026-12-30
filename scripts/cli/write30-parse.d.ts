export const MAX_BYTES: number

export class Write30Error extends Error {
  readonly code: string
  constructor(code: string, message?: string)
}

export function fail(ok: unknown, code?: string): void
export function isMap(v: unknown): v is Record<string, unknown>
export function safeKey(k: string): void
export function stripJsoncComments(source: string): string
/** Omitting the client uses OpenClaw's recursive include guard. */
export function parseJson(
  source: string, id?: string, onField?: (parent: object, key: string, start: number) => void,
): { root: Record<string, unknown>; offsets: WeakMap<object, number> }
export function parseToml(source: string): { root: Record<string, unknown> }
export function parseYamlSeq(source: string): { root: Record<string, unknown>[] }
