import type { Patch, PatchPlan, Settings, WritableClient } from './contracts.js'

export const maxBytes: number
export const oldCodexRows: string[]
export function ownedPath(id: WritableClient, settings: Settings): Patch['ownedPath'] | string[]
export function keepSecret(id: WritableClient, before: Buffer, after: Buffer): Buffer
export function planPatch(
  original: Buffer | undefined, id: WritableClient, patch: Patch, settings: Settings, receiptMatches?: boolean,
): PatchPlan
