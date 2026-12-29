import type { RemoveOptions as LegacyOptions, RemoveResult } from './remove-cmd.js'
import type { Write25Id, Write25Options } from './write25-remove.js'
import type { Clients, Dependencies, Flags, Lang, WritableClient } from './contracts.js'

export { BACKUP_SUFFIX } from './remove-cmd.js'
export type { RemoveReport, RemoveResult } from './remove-cmd.js'
export type RemoveOptions = LegacyOptions & Omit<Write25Options, 'lang'>
export const removable: readonly (WritableClient | Write25Id)[]
export const recipeFlags: readonly ['wire', 'model', 'port', 'token-env', 'context-window', 'max-output-tokens', 'images']
export function removeCommand(id: string | undefined, values: Flags, lang: Lang, deps: Dependencies, clients: Clients): Promise<RemoveResult>
/** Match the original init settings for the five write30 recipes. */
export function runRemove(options: RemoveOptions): Promise<RemoveResult>
