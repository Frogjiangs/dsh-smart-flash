export interface ReleaseSummary {
  ok: true
  version: string
  entries: number
  checksumValid: true
  executables: string[]
}

export function fix0755(path: string): ReleaseSummary & { action: 'fix-0755' }
export function verifyReleaseTgz(tgzBytes: Uint8Array): ReleaseSummary & { action: 'verify', smoke: true }
