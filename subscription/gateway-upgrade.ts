import { randomUUID } from 'node:crypto'
import { unlinkSync } from 'node:fs'
import type { ConfigTarget, Dependencies, Patch, Settings, Snapshot, WritableClient } from '../scripts/cli/contracts.js'
import { publish } from '../scripts/cli/atomic-write.mjs'
import { keepSecret, oldCodexRows, planPatch } from '../scripts/cli/config-patch.mjs'
import { planRemoval } from '../scripts/cli/config-remove.mjs'
import { snapshot } from '../scripts/cli/config-targets.mjs'
import { enableModelImages } from '../scripts/cli/write30-patch.mjs'
import { inspectWrite25Entry } from '../scripts/cli/write25-remove.mjs'
import { planVscodeByokDisable, planVscodeByokEnable, vscodeSettingsTarget } from '../scripts/cli/vscode-settings.mjs'
import { renameWithRetry, writeDurableFile } from './files.ts'
import type { GatewayModelSummary } from './gateway-contract.ts'
import { added, besideState, contentDigest, extraState, installExtra, matchesProfile, picked, removeExtra, written, type Beside, type Extra, type Written } from './gateway-launch.ts'
import { isWrite30 } from './harness/templates/index.mjs'
import { previousLaunch, shPath } from './harness/templates/launchers.mjs'

export type Receipt = Pick<GatewayModelSummary, 'contextWindow' | 'maxOutputTokens'> & Written & {
  images?: boolean
  byokSetting?: 'created' | 'updated'
  /** Written only when the main Copilot file itself was absent at write time. */
  byokListCreated?: true
  byokBlank?: true
  /** Subtrees inserted in an existing JSON file, with the digest of only our additions. */
  jsonScope?: { added: string[]; digest: string }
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
export function entry(id: WritableClient, settings: Settings, bytes: Buffer, added?: string[]) {
  const parts: [string, string][] = [], owned: [string, string][] = []
  const record = (path: string, text: string, kept = false) => {
    parts.push([path, text])
    if (added && !kept) owned.push([path, text])
  }
  const plan = isWrite30(id) ? inspectWrite25Entry(bytes, id, settings, record, added) : planRemoval({ id, port: settings.port }, bytes, record)
  if (!plan.changed || !parts.length) throw Error('CONFIG_CHANGED')
  if (added && !owned.length) throw Error('CONFIG_CHANGED')
  const jsonScope = added ? { added, digest: contentDigest(JSON.stringify([added, owned])) } : undefined
  return { digest: contentDigest(JSON.stringify(parts)), remaining: plan.nextBytes, jsonScope }
}

type Edit = { target: ConfigTarget; original: Snapshot; bytes?: Buffer; executable?: boolean; optional?: boolean }

async function apply({ target, original, bytes, executable }: Edit, deps: Dependencies) {
  if (original.stat ? !(original.stat.mode & 0o200n) : !bytes) throw Error('CONFIG_UNSAFE')
  await publish(target, original, bytes, {}, { beforePublish: deps.beforePublish, executable, panelBackup: true }, final => {
    if (bytes ? !final || !bytes.equals(final) : final) throw Error('CONFIG_CHANGED')
  })
}

export async function removeByokSetting(target: ConfigTarget, r: Receipt, deps: Dependencies) {
  if (!r.byokSetting) return
  const vsTarget = vscodeSettingsTarget(target, deps.platform)
  try {
    const vsOriginal = snapshot(vsTarget)
    const vsPlan = planVscodeByokDisable(vsOriginal.bytes, r.byokSetting === 'created', r.byokBlank)
    if (vsPlan.changed) await apply({ target: vsTarget, original: vsOriginal, bytes: vsPlan.nextBytes }, deps)
  } catch (err) {
    const display = r.target ? r.target.replace(/[^/]+$/, 'settings.json') : vsTarget.display
    throw Object.assign(err instanceof Error ? err : Error('WRITE_FAILED'), { target: display })
  }
}

// 0.9.2 and 0.9.3 could mark a pre-existing Copilot models file as created by us.
const ownFile = (id: WritableClient, r: Receipt, rest?: Buffer) => {
  if (id !== 'copilot-byok') return true
  // If only settings.json was newly created, even a pre-existing single entry yields an empty list on removal.
  if (r.byokSetting === 'created' && !r.byokListCreated) return false
  if (!rest) return false
  try {
    const parsed = JSON.parse(rest.toString('utf8'))
    return Array.isArray(parsed) && parsed.length === 0
  } catch { return false }
}

export async function removeEntry(id: WritableClient, settings: Settings, target: ConfigTarget, r: Receipt, deps: Dependencies) {
  const original = snapshot(target)
  if (!original.bytes) {
    if (id === 'copilot-byok' && r.byokSetting) await removeByokSetting(target, r, deps)
    return
  }
  const { digest, remaining, jsonScope } = entry(id, settings, original.bytes, r.jsonScope?.added)
  // A matching Nanobot provider or preset may already have existed. Its later edits are outside this removal.
  if (r.jsonScope ? jsonScope?.digest !== r.jsonScope.digest : digest !== r.mainDigest) throw Error('CONFIG_CHANGED')
  if (!original.stat || !(original.stat.mode & 0o200n)) throw Error('CONFIG_UNSAFE')
  const pristine = r.created && contentDigest(original.bytes) === r.createdDigest && ownFile(id, r, remaining)
  // Remove our primary config entry first so a malformed or locked settings.json never strands it after receipt deletion.
  await apply({ target, original, bytes: pristine ? undefined : remaining }, deps)
  if (id === 'copilot-byok' && r.byokSetting) await removeByokSetting(target, r, deps)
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
    // Only releases without digests wrote these retry limits, or pre-0.9.2 schema shapes.
    if (id === 'codex-cli' && !mainDigest) {
      const nl = bytes.includes('\r\n') ? '\r\n' : '\n'
      const legacy5 = Buffer.from(bytes.toString('utf8')
        .replace(/^(?:supports_standalone_web_search = false|capabilities\.(?:remote_compaction = "unsupported"|external_web_access = false))\r?\n/gm, ''))
      versions.push(legacy5, Buffer.concat([bytes, Buffer.from([...oldCodexRows, ''].join(nl))]),
        Buffer.concat([legacy5, Buffer.from([...oldCodexRows, ''].join(nl))]))
    }
    if (id === 'hermes' && !mainDigest) {
      versions.push(Buffer.from(bytes.toString('utf8').replace('api_mode: "chat_completions"', 'transport: "chat_completions"')))
    }
    if (id === 'opencode' && !mainDigest) {
      const noCaps = bytes.toString('utf8').replace(/,\r?\n +"capabilities": \{[^}]*\}/, '')
      if (noCaps !== bytes.toString('utf8')) versions.push(Buffer.from(noCaps))
    }
    if (id === 'copilot-byok' && !mainDigest) {
      const noWin = bytes.toString('utf8').replace(/,\r?\n +"contextWindow": \d+/, '')
      if (noWin !== bytes.toString('utf8')) versions.push(Buffer.from(noWin))
    }
    if (id === 'zed' && !mainDigest && settings.wire !== 'messages') {
      // Compare only the older generated shape, including its original images flag.
      const previous = bytes.toString('utf8').replace(/,\r?\n +"parallel_tool_calls": false,\r?\n +"prompt_cache_key": false/, '')
      if (previous !== bytes.toString('utf8')) versions.push(Buffer.from(previous))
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
      const baseBody = (old ?? former?.extra ?? start).body
      const known = [next, written({ body: previousScript(baseBody) })].find(holds)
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
    const { digest, remaining, jsonScope } = entry(id, settings, original.bytes, r.jsonScope?.added)
    if (r.jsonScope && (jsonScope?.digest !== r.jsonScope.digest || digest !== r.mainDigest)) return 'changed'
    // Upgrade the original text so comments survive. Octofriend's name lives
    // outside its owned model, so a repair can leave the model digest unchanged.
    let inPlaceUpdate: Buffer | undefined
    if ((id === 'zed' && settings.wire !== 'messages' && (!r.mainDigest || r.mainDigest === digest)) ||
        ((id === 'octofriend' || id === 'hermes') && r.mainDigest === digest)) {
      try {
        const plan = planPatch(original.bytes, id, patch, settings, r.mainDigest === digest)
        if (plan.old) inPlaceUpdate = plan.bytes
      } catch (error) {
        // Image changes require the saved digest or a verified legacy template below.
        if (!(error instanceof Error && error.message === 'CONFIG_CONFLICT')) throw error
      }
    }
    // Builds before 0.9.0 kept no digest, and early ones a digest of the text. Then only an entry just as we write it is ours.
    if (!inPlaceUpdate && digest !== r.mainDigest) {
      const known = legacyEntry(main, r, digest, remaining) ??
        (former?.patch && legacyEntry({ id, settings: former.settings, patch: former.patch }, r, digest, remaining))
      if (!known) return 'changed'
      Object.assign(r, known)
      backfill = true
    }
    if ((id === 'zed' || id === 'openclaw') && settings.images && !inPlaceUpdate && r.mainDigest === digest) {
      const enabled = enableModelImages(original.bytes, id, settings.wire ?? 'chat')
      if (enabled) {
        // Validate the entire provider and apply any pending migration of older capability flags.
        const plan = planPatch(enabled, id, patch, settings, true)
        if (plan.status !== 'unchanged' && !plan.old) return 'changed'
        inPlaceUpdate = plan.bytes
      }
    }
    if (r.created && !ownFile(id, r, remaining)) {
      // Correct ambiguous ownership on disk as well, so returning to an older version cannot delete the user's file.
      r.created = false
      delete r.createdDigest
      delete r.byokListCreated
      backfill = true
    }
    const pristine = r.created && contentDigest(original.bytes) === r.createdDigest
    // The whole file of mini-SWE-agent is ours, so nothing remains without it. Comments of the user in there stay.
    const rest = remaining ?? (id === 'mini-swe-agent' ? original.bytes : undefined)
    const bytes = inPlaceUpdate ?? keepSecret(id, original.bytes, planPatch(pristine ? undefined : rest, id, patch, settings).bytes)
    const next = entry(id, settings, bytes, r.jsonScope?.added)
    if (next.digest !== digest || inPlaceUpdate) {
      edits.push({ target, original, bytes, update: { mainDigest: next.digest, jsonScope: next.jsonScope,
        createdDigest: pristine ? contentDigest(bytes) : undefined } })
    }
    if (id === 'copilot-byok' && !r.byokSetting) {
      try {
        const vsTarget = vscodeSettingsTarget(target, deps.platform)
        const vsOriginal = snapshot(vsTarget)
        const vsPlan = planVscodeByokEnable(vsOriginal.bytes)
        if (vsPlan.status !== 'unchanged') {
          edits.push({ target: vsTarget, original: vsOriginal, bytes: vsPlan.bytes, optional: true, update: { byokSetting: vsPlan.status, byokBlank: vsPlan.blank } })
        }
      } catch {
        // Explicit false or malformed settings.json must not mark an already-connected 0.9.1 Copilot entry as changed.
      }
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
    try {
      await apply(edit, deps)
    } catch (error) {
      if (edit.optional) continue
      throw error
    }
    Object.assign(r, edit.update)
    saveReceipt(file, r)
  }
}
