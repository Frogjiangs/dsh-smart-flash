import type { ConfigTarget, Dependencies, Patch, Settings, Snapshot, WritableClient, WriteReport } from './contracts.js'

export function writeConfig(
  id: WritableClient, patch: Patch, settings: Settings, dryRun: boolean | undefined, deps: Dependencies,
): Promise<{ ok: boolean, write: WriteReport, error?: string }>

/** Replace, create or (without new bytes) delete the target after a backup and a last check for other writers. */
export function publish(
  target: ConfigTarget, original: Snapshot, bytes: Buffer | undefined, write: { backup?: string, published?: boolean },
  deps: Pick<Dependencies, 'beforePublish' | 'panelBackup'> & { executable?: boolean }, verify: (final: Buffer | undefined) => void, suffix?: string,
): Promise<void>
