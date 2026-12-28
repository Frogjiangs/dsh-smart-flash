import type { Buffer } from 'node:buffer'

export interface TarEntry {
  name: string
  mode: number
  size: number
  typeflag: string
  shebang: string | null
}

export interface PackageArchive {
  tar: Buffer
  manifest: Record<string, unknown>
  files: Map<string, TarEntry & { header: Buffer, body: Buffer }>
  executables: string[]
}

export function inspectTarball(tgzBytes: Uint8Array): { entries: TarEntry[], checksumValid: boolean }
export function readPackage(tgzBytes: Uint8Array): PackageArchive
export function normalizeTarball(tgzBytes: Uint8Array): Buffer
