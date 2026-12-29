import type { Turn } from './harness-port.js'

type Headers = Readonly<Record<string, string | string[] | undefined>>
export function whoAsks(headers: Headers): { background: boolean, unattended: boolean }
export function shortens(headers: Headers, turn: Pick<Turn, 'messages'>): boolean
