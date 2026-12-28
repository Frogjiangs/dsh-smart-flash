import type { BigIntStats } from 'node:fs'
import type { Write30Id } from '../../subscription/harness/templates/write30-recipes.js'
export { MAX_BYTES, Write30Error, extractWrite30Sizes, parseJson, parseToml, parseYamlSeq, planWrite30Patch } from './write30-patch.js'
export type { Write30ExtractedSizes, Write30PatchResult } from './write30-patch.js'

export interface Write30TargetOptions {
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  homedir?: string
  extraGuards?: readonly string[]
}

export interface Write30GuardTarget {
  file: string
  directories: string[]
}

export interface Write30Target {
  id: Write30Id
  root: string
  directories: string[]
  directory: string
  file: string
  display: string
  competing: string[]
  legacy: string[]
  guards: string[]
  guardTargets: Write30GuardTarget[]
}

export interface Write30Snapshot {
  stat?: BigIntStats
  bytes?: Buffer
}

export function write30Target(id: Write30Id, opts?: Write30TargetOptions): Write30Target
export function inspectWrite30(file: string): BigIntStats | undefined
export function checkWrite30Directories(target: Write30Target, create?: boolean): boolean
export function checkWrite30Guards(target: Write30Target): void
export function snapshotWrite30(target: Write30Target, file?: string): Write30Snapshot
