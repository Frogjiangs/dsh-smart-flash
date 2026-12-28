import type { Client, Clients, Dependencies, Result, Settings, Check } from './contracts.js'

export function doctor(
  row: Client | undefined, settings: Settings, offline: boolean | undefined, deps: Dependencies, clients: Clients,
): Promise<Result & { checks: Check[] }>
