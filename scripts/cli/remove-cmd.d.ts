import type { Lang, WritableClient } from './contracts.js'

/** Appended to the name of the client file. init --write keeps using .bak. */
export const BACKUP_SUFFIX: '.remove.bak'

export interface RemoveOptions {
  /** One of the 20 clients of init --write. Any other ID returns WRITE_UNSUPPORTED. */
  client: WritableClient | (string & {})
  /** Report the change without writing anything. */
  dryRun?: boolean | undefined
  lang?: Lang | undefined
  /** Defaults to process.env. */
  env?: NodeJS.ProcessEnv | undefined
  /** Defaults to the home directory of the current user. */
  home?: string | undefined
  platform?: NodeJS.Platform | undefined
  /** Test hook that runs between the backup and the final check. */
  beforePublish?: (() => void | Promise<void>) | undefined
}

export interface RemoveReport {
  status: 'removed' | 'deleted' | 'absent' | 'dry-run' | 'failed'
  /** What a dry run would do. */
  action?: 'removed' | 'deleted'
  target: string
  paths: string[]
  published?: boolean
  backup?: string
}

export interface RemoveResult {
  ok: boolean
  error?: string
  clientId: string
  /** Absent if no settings file could be chosen. */
  write?: RemoveReport
  text: string
}

/** Never throws for a refused removal. The reason is in `error` and the file keeps its bytes. */
export function runRemove(options: RemoveOptions): Promise<RemoveResult>
