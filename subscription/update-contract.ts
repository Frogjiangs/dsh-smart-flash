export interface UpdateManager {
  listBundles(options: { names: string[] }): Promise<{ name: string; version?: string; source?: string }[]>
  installBundle(spec: string, options: { expected: { name: string; version: string } }): Promise<{ application: string; stage?: string }>
}

type Mode = 'off' | 'notify' | 'auto'
export type UpdateAction = { kind: 'updateMode'; mode: Mode } | { kind: 'installUpdate'; version: string } | { kind: 'updateSeen' }
  /** `version` is the one in `recovery`. It only shows that the panel is not an old one: the package is never the panel's choice. */
  | { kind: 'repairUpdate'; version: string }
export type UpdateView = {
  mode: Mode; available?: string; manual?: boolean
  /** Set after an update until the user has seen it once: the version now running. */
  updated?: string
  /** A local repair restored this running version. Visible even when update checks are off. */
  repairedVersion?: string
  notice?: 'waiting' | 'downloading' | 'installing' | 'restart' | 'failed' | 'restored' | 'changed' | 'occupied' | 'backup' | 'conflict' | 'repair'
  /** Relative recovery subfolder only. No user's home or DSH profile path. */
  recovery?: { folder: string; version: string }
  /** With `repair`: the running copy, its package and the saved source have all been verified, so a click can put it right offline. */
  canRepair?: boolean
  /** Why the last click changed nothing. Nothing is waiting: it takes another click. */
  repairProblem?: 'busy' | 'occupied' | 'backup' | 'failed'
}
export const RELEASES = 'https://github.com/Frogjiangs/dsh-smart-flash/releases'
/** The archive of one version. DSH installs it from this address, and "Add plugin" takes the same one. */
export const archive = (version: string) => `${RELEASES}/download/v${version}/dsh-smart-flash-${version}.tgz`
