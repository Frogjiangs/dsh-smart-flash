import type { Client, Clients, Dependencies, Flags, Lang, Result, Settings } from './contracts.js'

export function settingsFor(row: Client, values: Flags, lang: Lang): Settings
export function init(
  id: string | undefined, values: Flags, lang: Lang, deps: Dependencies, clients: Clients,
): Promise<Result>
