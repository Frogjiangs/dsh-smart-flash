import { RELEASES, archive, type UpdateManager, type UpdateView } from './update-contract.ts'
import { readFileSync, readdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { RecoveryConflict, checkStaged, intact, localSpec, packageDirectory, readyToReplace, sourceConflict, stagePackages, type Packages } from './update-packages.ts'
import { checkRepair, listed, observeRepair, repairView, type Repair } from './update-repair.ts'
import { asObject, readState, writeState } from './files.ts'

const name = 'dsh-smart-flash'
/** A small file in every release: its version, the checksum of its archive, and the newest version that asks before it is installed. */
const LATEST = RELEASES + '/latest/download/release.json'
const day = 86_400_000, minute = 60_000
const stable = (s: unknown): s is string => typeof s === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(s)
const newer = (a: string, b: string) => {
  const parts = b.split('.').map(Number)
  return a.split('.').map((n, i) => Number(n) - parts[i]!).find(n => n !== 0) ?? 0
}

export type { UpdateManager } from './update-contract.ts'
interface Options {
  root: string; version: string; packageDir?: string; manager(): UpdateManager | undefined; signal: AbortSignal
  busy(): boolean; changed(): void; now?: () => number; fetch?: typeof fetch
  /** The update has ended and this copy was unloaded. */
  ended?(): void
  /** Just before DSH takes this copy down, and after a try that left it running. */
  leaving?(): Promise<unknown> | undefined
  stayed?(): void
  /** Timers made while DSH enables the plugin count as part of that change for good, and DSH refuses an install from inside one. */
  outside?<T>(run: () => T): T
}

/** The installed copy. Profiles share the state folder but not this. */
const here = import.meta.url
const running = (pid: unknown) => {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}

/** What a message hears instead of being sent, by language. */
export const UPDATING = {
  zh: 'Smart Flash 正在更新，这条没有发出去。请等更新结束后再发送。',
  en: 'Smart Flash is updating. Your message was not sent. Try again after the update finishes.',
}
function missing(lang: 'zh' | 'en', previous?: string) {
  const page = stable(previous) ? RELEASES + '/tag/v' + previous : RELEASES
  return lang === 'zh'
    ? 'Smart Flash 更新后未能启动，这条没有发出去。请重启 DSH。若仍无法启动，先在 DSH 数据目录 state/smart-flash-subscriptions/recovery 找到原版 .tgz，或从 ' + page + ' 下载原版。在「插件」中卸载异常版本并保留数据，再到「添加插件」粘贴原版包的完整路径。'
    : 'Smart Flash did not start after the update. Your message was not sent. Restart DSH. If the plugin is still missing, find the earlier .tgz under state/smart-flash-subscriptions/recovery in your DSH data folder. Uninstall the failed copy, keep its data and paste the earlier file path under Plugins → Add plugin. If you need to download the earlier package first, use ' + page
}
type Place = (() => void) & { replace(providers: string[]): void }
const slot = Symbol.for('dsh-smart-flash.stand-in')
const shared = globalThis as { [slot]?: () => void }

/** DSH unloads the old copy before it downloads the new one. Until then this keeps the model listed and answers for it.
 * The next copy, whatever its version, must call `clear` before it registers the model itself. */
export function standIn(lang: 'zh' | 'en', register: (stream: () => AsyncIterable<unknown>) => Place, previous?: string) {
  const since = Date.now()
  let place: Place | undefined, timer: ReturnType<typeof setTimeout> | undefined, tries = 0, ended = false
  async function* stream() {
    const message = ended || Date.now() - since > 180_000 ? missing(lang, previous) : UPDATING[lang]
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SMART_FLASH_UPDATING', message } } }
  }
  // The leaving copy may hold the model for a moment longer.
  const take = () => { try { place = register(stream) } catch { if (++tries < 100) wait() } }
  const wait = () => { timer = setTimeout(take, 50); timer.unref() }
  standIn.clear()
  shared[slot] = () => {
    delete shared[slot]
    clearTimeout(timer)
    tries = 100
    place?.replace([])
    place?.()
  }
  wait()
  return { ended() { ended = true } }
}
standIn.clear = () => shared[slot]?.()

// The owner is the host. Closing a panel or opening a second one never asks GitHub again.
export function createUpdates(d: Options) {
  const file = join(d.root, 'updates.json'), now = d.now ?? Date.now
  const directory = d.packageDir ?? packageDirectory(here)
  let packages: Packages | undefined
  let recovery: UpdateView['recovery']
  const saved = readState(file).ours ?? {}
  const pending = asObject(saved.pending)
  const state: UpdateView = { mode: saved.mode === 'off' || saved.mode === 'auto' ? saved.mode : 'notify' }
  let checked = typeof saved.checked === 'number' ? saved.checked : 0
  let failed = stable(saved.failed) ? saved.failed : undefined
  /** A failed version whose traces the user has had repaired. It is still not tried again by itself, and no longer reported. */
  let repaired = stable(saved.repaired) ? saved.repaired : undefined
  /** What a repair could use now, whether one runs, and whether the user has just asked for it. */
  let fix: Repair = {}, repairing = false, clicked = false
  const otherRepair = observeRepair(file, d.signal, () => { if (!active && !clicked && state.notice === 'repair') schedule(0) })
  let repairProblem: UpdateView['repairProblem']
  /** How the running copy was installed. */
  let source: string | undefined
  /** The checksum of the version on offer, and the version whose archive has matched it. */
  let sum: unknown, fetched: string | undefined
  // When GitHub last answered, in this process.
  let asked = -Infinity
  let known = false, requested: string | undefined, checking: AbortController | undefined, active: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  // Told once, by whichever copy runs that version. After a restart-required install that is the next process.
  let updated = stable(saved.updated) ? saved.updated : undefined
  if (saved.installed === d.version && stable(saved.available) && newer(saved.available, d.version) > 0) {
    state.available = saved.available
    state.manual = saved.manual !== false
    if (failed === state.available && repaired !== failed) state.notice = 'failed'
  }
  if (pending && !peer()) {
    if (pending.to === d.version) updated = d.version
    else if (pending.from === d.version && stable(pending.to)) {
      failed = pending.to
      if (pending.repair === true) repaired = failed
      state.notice = 'restored'
    }
  }
  /** Another DSH that is updating now. Its record is neither our failure nor ours to clear. */
  function peer() {
    const other = asObject(readState(file).ours?.pending)
    return other && running(other.pid) && typeof other.at === 'number' && Math.abs(now() - other.at) < 15 * minute ? other : undefined
  }
  // A second DSH may have switched updates off while this one waited for idle or for GitHub.
  function syncMode() {
    const mode = readState(file).ours?.mode
    if (mode === state.mode || (mode !== 'off' && mode !== 'notify' && mode !== 'auto')) return
    state.mode = mode
    requested = undefined
    if (state.notice === 'waiting' || state.notice === 'changed') delete state.notice
  }
  function save(install?: string, changingMode = false, repair?: true) {
    if (!changingMode) syncMode()
    return writeState(file, { version: 1, mode: state.mode, checked, failed, repaired, updated, installed: d.version,
      available: state.available, manual: state.manual,
      pending: install ? { from: d.version, to: install, pid: process.pid, at: now(), here, repair } : peer() })
  }
  if (pending && !peer()) save()

  // A second DSH may run on the same install, and updating it here unloads it there too. Each marks itself while it answers.
  const mark = join(d.root, 'busy-' + process.pid)
  let beat: ReturnType<typeof setInterval> | undefined
  function share(on: boolean) {
    if (on === !!beat) return
    clearInterval(beat)
    beat = undefined
    try {
      if (!on) return unlinkSync(mark)
      writeFileSync(mark, here)
    } catch { /* Without a mark this process only goes unnoticed. */ }
    if (!on) return
    beat = setInterval(() => {
      if (!d.busy()) return share(false)
      try { utimesSync(mark, new Date(), new Date()) } catch {}
    }, 5000)
    beat.unref()
  }
  function othersBusy() {
    let found = false
    for (const entry of readdirSync(d.root)) if (/^busy-\d+$/.test(entry) && entry !== 'busy-' + process.pid) try {
      const path = join(d.root, entry)
      if (Date.now() - statSync(path).mtimeMs > minute) unlinkSync(path) // Left by a crash.
      else if (readFileSync(path, 'utf8') === here) found = true
    } catch { /* It has just gone idle. */ }
    return found
  }
  const blocked = () => d.busy() || othersBusy() || !!peer()
  /** For a repair, not knowing counts as in use. */
  const inUse = () => { try { return blocked() } catch { return true } }
  /** Asked before a request is sent. The mark comes first, so of an update and a request that start together one gives way. */
  function installing() {
    if (!d.signal.aborted) share(true)
    return state.notice === 'installing' || peer()?.here === here
  }

  function schedule(ms: number) {
    clearTimeout(timer)
    if (d.signal.aborted) return
    const later = () => setTimeout(() => void tick(), ms)
    timer = d.outside ? d.outside(later) : later()
    timer.unref()
  }
  d.signal.addEventListener('abort', () => { clearTimeout(timer); checking?.abort(); share(false) }, { once: true })

  function command(cmd: Record<string, unknown>) {
    if (cmd.kind === 'updateSeen') {
      if (updated === d.version) { updated = undefined; save() }
      return { ok: true }
    }
    if (d.signal.aborted || !known || state.notice === 'installing' || state.notice === 'restart') throw Error('UPDATE_UNAVAILABLE')
    if (cmd.kind === 'updateMode' && (cmd.mode === 'off' || cmd.mode === 'notify' || cmd.mode === 'auto')) {
      const before = state.mode
      state.mode = cmd.mode
      requested = undefined
      if (state.mode === 'off') checking?.abort()
      if (state.notice === 'waiting' || state.notice === 'changed') delete state.notice
      if (!save(undefined, true)) {
        state.mode = before
        throw Error('UPDATE_SAVE_FAILED')
      }
    } else if (cmd.kind === 'repairUpdate' && state.notice === 'repair' && fix.packages && cmd.version === d.version && Object.keys(cmd).length === 2) {
      // Now or not at all. A repair never waits for idle, so nothing changes at a moment the user no longer expects.
      repairProblem = active || inUse() ? 'busy' : undefined
      clicked = !repairProblem
      if (repairProblem) {
        d.changed()
        return { ok: false }
      }
    } else if (cmd.kind === 'installUpdate' && state.mode !== 'off' && state.notice !== 'repair' && state.notice !== 'conflict' && state.available && cmd.version === state.available) {
      requested = state.available
      repaired = undefined
    } else throw Error('INVALID_UPDATE_COMMAND')
    d.changed()
    schedule(0)
    return { ok: true }
  }

  const get = (url: string, ms: number, cancel = d.signal) => (d.fetch ?? fetch)(url, { signal: AbortSignal.any([d.signal, cancel, AbortSignal.timeout(ms)]) })
  /** Read which release GitHub calls the latest into the view. False: no answer, nothing changed. */
  async function look() {
    const query = checking = new AbortController()
    const answer = await get(LATEST, 20_000, query.signal)
    const next = answer.ok ? asObject(await answer.json()) : undefined
    if (d.signal.aborted || query.signal.aborted || !stable(next?.version)) return false
    asked = now()
    delete state.available
    delete state.manual
    if (newer(next.version, d.version) <= 0) return true
    state.available = next.version
    if (sum !== next.sha256) { packages = undefined; fetched = undefined }
    sum = next.sha256
    // Also for someone who skips the release that asks.
    state.manual = next.version.split('.')[0] !== d.version.split('.')[0] || (stable(next.manual) && newer(next.manual, d.version) > 0)
    if (failed !== state.available) { failed = undefined; delete state.notice }
    return true
  }

  /** The archive arrives whole. DSH's own try takes minutes to give up on a bad line, and nothing is answered while it runs. */
  async function arrives(version: string) {
    const query = checking = new AbortController()
    const download = (url: string, timeout: number) => get(url, timeout, query.signal)
    const answer = await download(archive(version), 5 * minute).catch(() => undefined)
    if (!answer?.ok) return false
    const bytes = Buffer.from(await answer.arrayBuffer())
    if (query.signal.aborted || d.signal.aborted || createHash('sha256').update(bytes).digest('hex') !== sum) return false
    if (directory) {
      packages = await stagePackages(d.root, directory, d.version, version, bytes, download)
    }
    fetched = version
    return true
  }
  /** Whether DSH now has exactly this version from this address. */
  async function install(manager: UpdateManager, spec: string, version: string) {
    const { application, stage } = await manager.installBundle(spec, { expected: { name, version } })
    return { done: application === 'applied' || application === 'restart-required', stage }
  }
  /** DSH keeps a new copy that cannot start. This puts the one from before back. This copy still runs, although DSH has unloaded it. */
  async function putBack(manager: UpdateManager) {
    if (packages) {
      if (!intact(packages.old)) return false
      return (await install(manager, localSpec(packages.old), d.version).catch(() => undefined))?.done === true
    }
    // An address without a version would fetch the new copy again, and a name could belong to anyone.
    const own = source && /^(?:file|link):|^https:.+\.tgz$/.test(source) ? [source] : []
    for (const spec of new Set([...own, archive(d.version)])) {
      if ((await install(manager, spec, d.version).catch(() => undefined))?.done) return true
    }
    return false
  }

  // listBundles reports the installed files and the profile's saved source independently. A terminated
  // package manager can leave them on different releases, even when the old copy still answers.
  async function current(manager: UpdateManager) {
    const ours = await listed(manager)
    if (d.signal.aborted || (!ours && !known)) return false
    known = true
    source = ours?.source
    if (ours?.version !== d.version || sourceConflict(source, d.version)) {
      state.notice = stable(ours?.version) && ours.version !== d.version ? 'restart' : 'repair'
      fix = state.notice === 'repair' ? checkRepair(d.root, directory, d.version, ours) : {}
      if (state.notice !== 'repair') repairProblem = undefined
      delete state.available
      delete state.manual
      requested = undefined
      return false
    }
    fix = {}
    repairProblem = undefined
    const done = state.notice === 'repair' && otherRepair.confirmed(source)
    if (done) {
      failed = repaired = done.available
      Object.assign(state, done, { notice: 'restored' })
      syncMode()
      return false
    }
    if (state.notice === 'repair') { delete state.notice; checked = 0 }
    return true
  }

  /** Puts the saved source back to the copy that runs, from the package kept when the update was staged. Nothing is fetched. */
  async function repair() {
    clicked = false
    const manager = d.manager()
    share(d.busy())
    if (!manager?.installBundle || !directory) { repairProblem = 'failed'; return }
    if (inUse()) { repairProblem = 'busy'; return }
    // Someone else may have repaired it, or finished the update, since the panel was drawn.
    if (await current(manager) || d.signal.aborted || state.notice !== 'repair') return
    const target = fix.packages?.next.version
    if (!target) { repairProblem = 'backup'; return }
    /** At once, before anything is awaited: a chat that has just started must not be held back by a repair that gives way to it. */
    const stay = (problem: UpdateView['repairProblem']) => {
      repairing = false
      state.notice = 'repair'
      repairProblem = problem
      delete state.available
      delete state.manual
      save()
    }
    // The same record as for the update, which this undoes: the copy that reads it reports the earlier version as restored.
    failed = target
    state.available = target
    state.manual = saved.available !== target || saved.manual !== false
    if (!save(target, false, true)) return stay('failed')
    // Look once more now that the others can see the record.
    if (inUse()) return stay('busy')
    repairing = true
    state.notice = 'installing'
    try {
      d.changed()
      await d.leaving?.()
      if (d.signal.aborted) return
      if (inUse()) return stay('busy')
      const now = checkRepair(d.root, directory, d.version, await listed(manager)).packages
      if (d.signal.aborted) return
      if (inUse()) return stay('busy')
      if (now?.next.version !== target) {
        stay('backup')
        await current(manager)
        return
      }
      if (!readyToReplace(directory)) return stay('occupied')
      await install(manager, localSpec(now.old), d.version)
    } catch { /* What DSH lists now decides, not how the call ended. */ }
    const back = !d.signal.aborted && await current(manager)
    // With HMR the copy that DSH has loaded meanwhile writes from here on.
    if (d.signal.aborted) return d.ended?.()
    repairing = false
    if (back) {
      state.notice = 'restored'
      repaired = target
    } else if (view()?.notice === 'repair') repairProblem = 'failed'
    save()
  }

  async function run() {
    share(d.busy())
    const manager = d.manager()
    if (!manager?.installBundle || !stable(d.version)) return
    if ((!known || state.notice === 'repair' || now() - checked >= day) && !await current(manager)) return
    syncMode()
    if (state.mode === 'off' || state.notice === 'restart' || state.notice === 'repair') return
    if (!checked || now() - checked >= day) {
      checked = now()
      if (state.notice === 'waiting' || state.notice === 'changed') delete state.notice
      delete state.available
      delete state.manual
      if (!save() || !await look()) return
      save()
    }
    const wanted = () => state.available && (requested === state.available ||
      (state.mode === 'auto' && !state.manual && failed !== state.available)) ? state.available : undefined
    let target = wanted()
    if (!target) return
    if (blocked()) { state.notice = 'waiting'; return }
    // The offer can be a day old, and a bad release is withdrawn by making an older one the latest.
    if (now() - asked > 5 * minute) {
      const found = await look().catch(() => false), before = target
      if (d.signal.aborted) return
      if (!found) {
        if (requested) state.notice = 'failed'
        else if (state.notice === 'waiting') delete state.notice
        requested = undefined
        return
      }
      if (state.available !== before) { requested = undefined; state.notice = 'changed' }
      save()
      target = wanted()
      if (!target) return
    }
    const stopInstall = (reason: 'occupied' | 'backup' | RecoveryConflict) => {
      if (reason instanceof RecoveryConflict) {
        state.notice = 'conflict'
        recovery = { folder: reason.folder, version: reason.version }
      } else state.notice = reason
      failed = target
      requested = undefined
      fetched = undefined
      packages = undefined
      save()
    }
    if (directory && !readyToReplace(directory)) return stopInstall('occupied')
    if (fetched !== target) {
      state.notice = 'downloading'
      d.changed()
      const whole = await arrives(target).catch(error => error instanceof RecoveryConflict ? error : undefined)
      if (d.signal.aborted) return
      delete state.notice
      syncMode()
      if (target !== wanted()) return
      if (whole instanceof RecoveryConflict) return stopInstall(whole)
      if (whole === undefined && directory) return stopInstall('backup')
      // Not `failed`: another day the line may be better.
      if (!whole) { requested = undefined; state.notice = 'failed'; return }
    }
    // Another copy may have updated while we verified the two packages.
    if (!await current(manager)) return
    syncMode()
    if (target !== wanted()) return
    if (!save(target)) { state.notice = 'failed'; failed = target; return }
    // Look once more now that the others can see the record. A change of mode cancels this request too.
    const wait = blocked()
    syncMode()
    if (target !== wanted()) { save(); return }
    if (wait) { state.notice = 'waiting'; save(); return }
    const intent = state.mode
    requested = undefined
    state.notice = 'installing'
    d.changed()
    // With HMR this copy is unloaded inside the call, and its replacement consumes `pending` above.
    // Only a copy that still runs may write after it.
    let back = false
    try {
      await d.leaving?.()
      if (d.signal.aborted) return
      syncMode()
      if (state.mode !== intent) { delete state.notice; save(); return }
      if (directory) {
        const problem = packages ? checkStaged(packages.old) ?? checkStaged(packages.next) : 'backup'
        if (problem) return stopInstall(problem)
      }
      if (directory && !readyToReplace(directory)) return stopInstall('occupied')
      const { done, stage } = await install(manager, packages ? localSpec(packages.next) : archive(target), target)
      if (!done && stage === 'enable') {
        failed = target
        save(target) // The new copy may have cleared the record before it failed.
        back = await putBack(manager)
      }
      if (d.signal.aborted) return d.ended?.()
      if (done) {
        state.notice = 'restart'
        updated = target
        save()
        return
      }
    } catch {
      if (d.signal.aborted) return d.ended?.()
    }
    if (!await current(manager)) {
      if (d.signal.aborted) return d.ended?.()
      failed = target
      save()
      return
    }
    state.notice = back ? 'restored' : 'failed'
    failed = target
    save()
  }
  function tick(): Promise<void> {
    if (active) return active
    clearTimeout(timer)
    if (d.signal.aborted) return Promise.resolve()
    const before = JSON.stringify(view())
    active = (clicked ? repair() : run()).catch(() => {}).finally(() => {
      checking = undefined
      active = undefined
      if (d.signal.aborted) return
      otherRepair.follow(state.notice === 'repair' ? fix.packages : undefined)
      d.stayed?.()
      if (before !== JSON.stringify(view())) d.changed()
      if (state.notice === 'waiting') schedule(5000)
      else if (state.notice !== 'restart' && state.mode !== 'off') {
        schedule(!known ? 60000 : !checked ? day : Math.min(day, Math.max(60000, checked + day - now())))
      }
    })
    return active
  }
  function view(): UpdateView | undefined {
    if (!known) return
    const told = updated === d.version ? { updated } : {}
    if (repairing || state.notice === 'repair') return repairView(state.mode, fix, repairing, repairProblem)
    if (state.notice === 'restored' && failed && repaired === failed) {
      return { ...state.mode === 'off' ? { mode: state.mode } : state, notice: 'restored', repairedVersion: d.version }
    }
    if (state.mode === 'off') return { mode: state.mode, ...told }
    return state.notice === 'conflict' ? { ...state, ...told, recovery } : { ...state, ...told }
  }
  schedule(0)
  return { tick, view, command, installing }
}
