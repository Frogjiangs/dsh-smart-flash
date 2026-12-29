import type { ConfigTarget, WritableClient } from './contracts.js'

export type RemovalPlan =
  /** Missing file or no entry. `nextBytes` is the input. */
  | { status: 'absent', changed: false, nextBytes: Buffer | undefined, paths: string[] }
  /** The same file without the entry. */
  | { status: 'removed', changed: true, nextBytes: Buffer, paths: string[] }
  /** Everything in the file belongs to Smart Flash. The caller deletes it. */
  | { status: 'would-delete-whole-file', changed: true, nextBytes: undefined, paths: string[] }

/** The 20 clients that init --write supports. */
export const removable: readonly WritableClient[]

/**
 * Pure. Reads and writes nothing. Throws a CliError:
 *   WRITE_UNSUPPORTED  init --write does not support this client
 *   CONFIG_INVALID     malformed, oversized or unsupported syntax
 *   CONFIG_CONFLICT    the Smart Flash name is used by something that does not point to the local gateway
 */
export function planRemoval(target: Pick<ConfigTarget, 'id'> & { port?: number }, existingBytes: Buffer | undefined,
  record?: (path: string, text: string) => void): RemovalPlan
