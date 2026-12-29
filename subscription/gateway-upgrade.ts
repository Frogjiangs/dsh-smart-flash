import { randomUUID } from 'node:crypto'
import { unlinkSync } from 'node:fs'
import type { ConfigTarget, Dependencies, Patch, Settings, Snapshot, WritableClient } from '../scripts/cli/contracts.js'
import { publish } from '../scripts/cli/atomic-write.mjs'
import { keepSecret, oldCodexRows, planPatch } from '../scripts/cli/config-patch.mjs'
import { planRemoval } from '../scripts/cli/config-remove.mjs'
import { snapshot } from '../scripts/cli/config-targets.mjs'
import { inspectWrite25Entry } from '../scripts/cli/write25-remove.mjs'
import { renameWithRetry, writeDurableFile } from './files.ts'
import type { GatewayModelSummary } from './gateway-contract.ts'
import { added, besideState, contentDigest, extraState, installExtra, matchesProfile, picked, removeExtra, written, type Beside, type Extra, type Written } from './gateway-launch.ts'
import { isWrite30 } from './harness/templates/index.mjs'
import { previousLaunch, shPath } from './harness/templates/launchers.mjs'

export type Receipt = Pick<GatewayModelSummary, 'contextWindow' | 'maxOutputTokens'> & Written & {
  images?: boolean
  port: number
  target?: string
  owned: boolean
  created?: boolean
  extra?: string
  mainDigest?: string
  createdDigest?: string
}

export function saveReceipt(file: string, receipt: Receipt) {
  const temp = file + '.' + randomUUID()
  writeDurableFile(temp, JSON.stringify(receipt))
  try { renameWithRetry(temp, file) }
  catch (error) { unlinkSync(temp); throw error }
}

// The remove planners already know our provider(s) and model(s). Only what these say enters the digest, neither unrelated
// settings nor the way the file is written.
export function entry(id: WritableClient, settings: Settings, bytes: Buffer) {
  const parts: [string, string][] = []
  const record = (path: string, text: string) => { parts.push([path, text]) }
  const plan = isWrite30(id) ? inspectWrite25Entry(bytes, id, settings, record) : planRemoval({ id }, bytes, record)
  if (!plan.changed || !parts.length) throw Error('CONFIG_CHANGED')
  return { digest: contentDigest(JSON.stringify(parts)), remaining: plan.nextBytes }
}

type Edit = { target: ConfigTarget; original: Snapshot; bytes?: Buffer; executable?: boolean }

async function apply({ target, original, bytes, executable }: Edit, deps: Dependencies) {
  if (!original.stat || !(original.stat.mode & 0o200n)) throw Error('CONFIG_UNSAFE')
  await publish(target, original, bytes, {}, { beforePublish: deps.beforePublish, executable, panelBackup: true }, final => {
    if (bytes ? !final || !bytes.equals(final) : final) throw Error('CONFIG_CHANGED')
  })
}

export async function removeEntry(id: WritableClient, settings: Settings, target: ConfigTarget, r: Receipt, deps: Dependencies) {
  const original = snapshot(target)
  if (!original.bytes) return
  const { digest, remaining } = entry(id, settings, original.bytes)
  if (digest !== r.mainDigest) throw Error('CONFIG_CHANGED')
  const pristine = r.created && contentDigest(original.bytes) === r.createdDigest
  await apply({ target, original, bytes: pristine ? undefined : remaining }, deps)
}

// Codex writes these two by itself the first time it opens.
const notes = /^(?:\n|\[tui\]\nscreen_reader_detection_done = true\n|\[projects\.(?:'[^'\n]+'|"(?:[^"\\\n]|\\.)+")\]\ntrust_level = "trusted"\n)*$/

/** Takes the start file away. It was created for this connection, so it goes even if it has changed, but then a copy stays. */
export async function removeStart(extra: Extra, r: Receipt, deps: Dependencies): Promise<string | undefined> {
  const { target, beside } = extra, left: string[] = []
  try {
    const original = snapshot(target), state = extraState(extra, r, original)
    if (state !== 'absent') {
      const rest = state === 'ours' ? '' : added(extra, r, original.bytes!)
      if (rest !== undefined && notes.test(rest.replaceAll('\r\n', '\n')) && picked(extra, original.bytes!).equals(original.bytes!)) {
        unlinkSync(target.file)
      } else {
        // The provider name alone does not identify our profile.
        if (state === 'changed' && !matchesProfile(extra, original.bytes!, true)) throw Error('CONFIG_CHANGED')
        await apply({ target, original }, deps)
      }
    }
  } catch { left.push(target.display) }
  // Always inspect an owned beside JSON so modified or unremovable files are preserved and reported too.
  if (beside) {
    try {
      const original = snapshot(beside.target), state = besideState(extra, r, original)
      if (state === 'changed') left.push(beside.target.display)
      else if (state === 'ours') await apply({ target: beside.target, original }, deps)
    } catch { left.push(beside.target.display) }
  }
  return left.length ? left.join(', ') : undefined
}

type Main = { id: WritableClient; settings: Settings; target: ConfigTarget; patch: Patch; previous?: ConfigTarget }
/** What a release before 0.9.0 would write for the same connection. */
type Former = { settings: Settings; patch?: Patch; extra?: Extra }

// The last release without digests used a shorter shell preamble and disabled
// Codex retries. Recreate only those known bytes, never infer ownership by name.
function previousScript(current: string) {
  const body = previousLaunch(current)
  if (body.startsWith('#!/bin/sh\n')) return body.replace(shPath + '\n', '')
  const start = body.indexOf('setlocal DisableDelayedExpansion\r\n')
  return start < 0 ? body : '@echo off\r\n' + body.slice(start)
}

function legacyEntry({ id, settings, patch }: Pick<Main, 'id' | 'settings' | 'patch'>, { created, mainDigest }: Receipt, digest: string, remaining?: Buffer) {
  const candidates = [remaining]
  if (created && remaining) candidates.unshift(undefined)
  for (const base of candidates) {
    const { bytes } = planPatch(base, id, patch, settings)
    const versions = [bytes]
    // Only releases without digests wrote these retry limits.
    if (id === 'codex-cli' && !mainDigest) {
      const nl = bytes.includes('\r\n') ? '\r\n' : '\n'
      versions.push(Buffer.concat([bytes, Buffer.from([...oldCodexRows, ''].join(nl))]))
    }
    for (const written of versions) {
      if (entry(id, settings, written).digest === digest) {
        return { mainDigest: digest, createdDigest: created && !base ? contentDigest(written) : undefined }
      }
    }
  }
}

// Inspect every file before publishing any change. Legacy receipts may claim a file
// only if the old exact-template check succeeds. Never adopt arbitrary disk contents.
export async function upgrade(file: string, r: Receipt, main: Main | undefined, extra: Extra | undefined, deps: Dependencies,
  former?: Former, priorBeside?: Beside) {
  const edits: (Edit & { update: Partial<Receipt> })[] = []
  let backfill = false, besideBackfill: string | undefined
  // nanobot had no start file before, and that of Continue had another name. Create one only where nothing exists.
  const old = extra?.was?.target.display === r.extra ? extra?.was : undefined
  const fresh = (old || r.extra === undefined) && extra && extraState(extra) === 'absent' ? extra : undefined
  if (!fresh && extra?.target.display !== r.extra) return 'changed'
  const start = fresh ? old : extra
  if (start) {
    const original = snapshot(start.target), next = written(start)
    const holds = (was: Written) => ['ours', 'grown'].includes(extraState(start, was, original))
    if (r.extraDigest === undefined) {
      const known = [next, written({ body: previousScript((old ?? former?.extra ?? start).body) })].find(holds)
      if (!known) return 'changed'
      Object.assign(r, { extraDigest: known.extraDigest, extraBytes: known.extraBytes })
      backfill = true
    } else if (!holds(r)) return 'changed'
    if (!old && start.beside) {
      const besideSnap = snapshot(start.beside.target)
      if (r.besideDigest === undefined) {
        if (besideSnap.bytes) {
          if (!priorBeside || contentDigest(besideSnap.bytes) !== contentDigest(priorBeside.body)) return 'changed'
          if (next.besideDigest !== contentDigest(priorBeside.body)) {
            edits.push({ target: start.beside.target, original: besideSnap, update: { besideDigest: next.besideDigest } })
          }
        }
        if (next.extraDigest === r.extraDigest && !edits.some(e => e.target === start.beside!.target)) {
          besideBackfill = next.besideDigest
        }
      } else {
        const bState = besideState(start, r, besideSnap)
        if (bState === 'changed') return 'changed'
        if (bState === 'ours' && next.besideDigest !== r.besideDigest) {
          edits.push({ target: start.beside.target, original: besideSnap, update: { besideDigest: next.besideDigest } })
        }
      }
    }
    if (!old && next.extraDigest !== r.extraDigest) {
      const rest = added(start, r, original.bytes!) ?? ''
      // Codex rejects duplicate tables even when one header has a comment or different spacing.
      const bytes = Buffer.from(start.body + rest)
      if (rest && !matchesProfile(start, bytes)) return 'changed'
      edits.push({ target: start.target, original, bytes, executable: start.executable, update: next })
    }
  }
  if (main?.previous) {
    // RC2's Cline shared the user's data folder. Move only our provider, never another sign-in.
    const { previous, target, id, settings, patch } = main
    const original = snapshot(previous)
    if (!original.bytes || snapshot(target).bytes || !r.mainDigest) return 'changed'
    const { digest, remaining } = entry(id, settings, original.bytes)
    const { bytes } = planPatch(undefined, id, patch, settings)
    if (digest !== entry(id, settings, bytes).digest) return 'changed'
    const next = { target, body: bytes.toString(), executable: false }
    await deps.beforePublish?.()
    installExtra(next)
    try { await apply({ target: previous, original, bytes: remaining }, deps) }
    catch (error) { removeExtra(next); throw error }
    Object.assign(r, { target: target.display, created: true, createdDigest: contentDigest(bytes), mainDigest: digest })
    backfill = true
  } else if (main) {
    const { id, target, patch, settings } = main
    const original = snapshot(target)
    if (!original.bytes) return 'changed'
    const { digest, remaining } = entry(id, settings, original.bytes)
    // Builds before 0.9.0 kept no digest, and early ones a digest of the text. Then only an entry just as we write it is ours.
    if (digest !== r.mainDigest) {
      const known = legacyEntry(main, r, digest, remaining) ??
        (former?.patch && legacyEntry({ id, settings: former.settings, patch: former.patch }, r, digest, remaining))
      if (!known) return 'changed'
      Object.assign(r, known)
      backfill = true
    }
    const pristine = r.created && contentDigest(original.bytes) === r.createdDigest
    const bytes = keepSecret(id, original.bytes, planPatch(pristine ? undefined : remaining, id, patch, settings).bytes)
    const next = entry(id, settings, bytes)
    if (next.digest !== digest) {
      edits.push({ target, original, bytes, update: { mainDigest: next.digest,
        createdDigest: pristine ? contentDigest(bytes) : undefined } })
    }
  }
  if (fresh) {
    await deps.beforePublish?.()
    if (old && extraState(old, r) !== 'ours') return 'changed'
    installExtra(fresh)
    Object.assign(r, { extra: fresh.target.display, ...written(fresh) })
    backfill = true
  }
  if (besideBackfill) { r.besideDigest = besideBackfill; backfill = true }
  if (backfill) saveReceipt(file, r)
  if (old) unlinkSync(old.target.file)
  for (const edit of edits) {
    await apply(edit, deps)
    Object.assign(r, edit.update)
    saveReceipt(file, r)
  }
}
