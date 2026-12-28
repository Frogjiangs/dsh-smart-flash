type Mode = 'off' | 'notify' | 'auto'
export type UpdateAction = { kind: 'updateMode'; mode: Mode } | { kind: 'installUpdate'; version: string } | { kind: 'updateSeen' }
export type UpdateView = {
  mode: Mode; available?: string; manual?: boolean
  /** Set after an update until the user has seen it once: the version now running. */
  updated?: string
  notice?: 'waiting' | 'downloading' | 'installing' | 'restart' | 'failed' | 'restored' | 'changed'
}
export const RELEASES = 'https://github.com/Frogjiangs/dsh-smart-flash/releases'
/** The archive of one version. DSH installs it from this address, and "Add plugin" takes the same one. */
export const archive = (version: string) => `${RELEASES}/download/v${version}/dsh-smart-flash-${version}.tgz`
