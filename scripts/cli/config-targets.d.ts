import type { BigIntStats } from 'node:fs'
import type { Dependencies, ConfigTarget, Snapshot, WritableClient } from './contracts.js'

export function configTarget(id: WritableClient, opts?: Dependencies, previousCline?: boolean): ConfigTarget
export function inspect(file: string): BigIntStats | undefined
export function checkDirectories(target: ConfigTarget, create?: boolean): boolean
export function sameFile(a: BigIntStats | undefined, b: BigIntStats | undefined): boolean
export function snapshot(target: ConfigTarget, file?: string): Snapshot
