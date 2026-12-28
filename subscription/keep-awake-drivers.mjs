import { execFile as defaultExecFile, spawn as defaultSpawn } from 'node:child_process'
import { existsSync as defaultExistsSync, readdirSync as defaultReaddirSync, readFileSync as defaultReadFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { posix } from 'node:path'

export const ES_CONTINUOUS = 0x80000000
// Only ES_SYSTEM_REQUIRED (never ES_DISPLAY_REQUIRED): allows screen-off, lid close, and manual sleep.
export const ES_SYSTEM_REQUIRED = 0x00000001

const DEFAULT_EARLY_EXIT_MS = 1_500
const DEFAULT_PMSET_TIMEOUT_MS = 2_000
const SUPPORTED_PLATFORMS = new Set(['win32', 'darwin', 'linux'])
const KOFFI_VIAS = [undefined, '@deepseek-ai/dsh-desktop-host/package.json', '@deepseek-ai/dsh-session-persistence-jsonl/package.json']

let cachedWin32Power

export const isKeepAwakeSupportedPlatform = platform => SUPPORTED_PLATFORMS.has(platform)
const createUnsupportedDriver = platform => ({ platform, supported: false, isActive: () => false, hold: () => 'unsupported', release() {} })
const isAlive = proc => Boolean(proc && proc.exitCode === null && proc.signalCode === null)
const isKoffiLike = v => Boolean(v && typeof v === 'object' && typeof v.load === 'function'
  && typeof v.struct === 'function' && typeof v.pointer === 'function' && typeof v.out === 'function')

function defaultLoadKoffi() {
  for (const anchor of [process.argv[1], import.meta.url]) {
    if (!anchor) continue
    let req
    try { req = createRequire(anchor) } catch { continue }
    for (const via of KOFFI_VIAS) {
      try {
        const mod = (via === undefined ? req : createRequire(req.resolve(via)))('koffi')
        if (isKoffiLike(mod)) return mod
      } catch { /* try next anchor */ }
    }
  }
  return undefined
}

function bindWin32Power(koffi) {
  if (!isKoffiLike(koffi)) return undefined
  try {
    const k32 = koffi.load('kernel32.dll')
    const ps = koffi.struct({ ACLineStatus: 'uint8', BatteryFlag: 'uint8', BatteryLifePercent: 'uint8', SystemStatusFlag: 'uint8', BatteryLifeTime: 'uint32', BatteryFullLifeTime: 'uint32' })
    const setFn = k32.func('__stdcall', 'SetThreadExecutionState', 'uint32', ['uint32'])
    const getFn = k32.func('__stdcall', 'GetSystemPowerStatus', 'int', [koffi.out(koffi.pointer(ps))])
    return { setThreadExecutionState: flags => Number(setFn(flags >>> 0)) >>> 0, getSystemPowerStatus: out => Number(getFn(out)) }
  } catch { return undefined }
}

function resolveWin32Power(opts = {}) {
  if (opts.win32Power) return opts.win32Power
  if (opts.koffi) return bindWin32Power(opts.koffi)
  if (opts.loadKoffi) { try { return bindWin32Power(opts.loadKoffi()) } catch { return undefined } }
  if (cachedWin32Power === undefined) cachedWin32Power = bindWin32Power(defaultLoadKoffi()) ?? null
  return cachedWin32Power ?? undefined
}

export function createKoffiDriver(opts = {}) {
  const win32 = resolveWin32Power(opts)
  if (!win32) return undefined
  let held = false
  const release = () => {
    if (!held) return
    held = false
    try { win32.setThreadExecutionState(ES_CONTINUOUS) } catch { /* hold ends on exit */ }
  }
  return {
    platform: 'win32', supported: true, release, isActive: () => held,
    hold() {
      try {
        const power = {}
        if (win32.getSystemPowerStatus(power) && power.ACLineStatus === 0) { release(); return 'battery' }
        if (win32.setThreadExecutionState((ES_CONTINUOUS | ES_SYSTEM_REQUIRED) >>> 0) === 0) { release(); return 'failed' }
        held = true
        return 'active'
      } catch { release(); return 'failed' }
    },
  }
}

export function parsePmsetPowerSource(stdout) {
  const text = String(stdout ?? '').toLowerCase()
  if (text.includes('battery power')) return 'battery'
  if (text.includes('ac power') || text.includes('ups power')) return 'ac'
  return 'unknown'
}

function createChildSlot() {
  let child, stopCurrent
  const stop = () => { const fn = stopCurrent; child = undefined; stopCurrent = undefined; fn?.() }
  const attach = (proc, onStop, onFail) => {
    let stopped = false
    child = proc
    stopCurrent = () => { if (!stopped) { stopped = true; onStop(proc) } }
    proc.unref?.()
    const drop = reason => { if (!stopped && child === proc) { child = undefined; stopCurrent = undefined; onFail(reason) } }
    const onError = err => drop(err?.code === 'ENOENT' ? 'unsupported' : 'failed')
    const onExit = () => drop('exit') // Even exit 0 loses a requested inhibitor.
    const ignorePipeError = () => {}
    proc.stdin?.on?.('error', ignorePipeError)
    proc.on?.('error', onError)
    proc.on?.('exit', onExit)
    proc.once?.('close', () => {
      proc.stdin?.off?.('error', ignorePipeError)
      proc.off?.('error', onError)
      proc.off?.('exit', onExit)
      onExit()
    })
  }
  return { alive: () => isAlive(child), stop, attach }
}

function createDarwinDriver(opts = {}) {
  const bin = opts.caffeinatePath ?? '/usr/bin/caffeinate', pmsetBin = opts.pmsetPath ?? '/usr/bin/pmset'
  const spawnFn = opts.spawn ?? defaultSpawn, execFileFn = opts.execFile ?? defaultExecFile
  const pid = opts.pid ?? process.pid, exists = opts.existsSync ?? (opts.spawn ? undefined : defaultExistsSync)
  if (exists && !exists(bin)) return createUnsupportedDriver('darwin')
  const slot = createChildSlot()
  let power = 'unknown', generation = 0, query, failure
  const cancelPmset = () => {
    const pending = query
    generation++
    query = undefined
    pending?.abort()
  }
  const spawnCaffeinate = () => {
    let proc
    try { proc = spawnFn(bin, ['-i', '-w', String(pid)], { stdio: 'ignore', detached: false }) }
    catch (err) { failure = err?.code === 'ENOENT' ? 'unsupported' : 'failed'; return failure }
    slot.attach(proc, p => { try { p.kill?.('SIGTERM') } catch {} }, kind => {
      failure = kind === 'unsupported' ? kind : 'failed'
      cancelPmset()
      opts.onStateChange?.(failure)
    })
    return 'active'
  }
  const refreshPmset = () => {
    if (query) return
    const token = ++generation
    query = new AbortController()
    const options = { timeout: opts.pmsetTimeoutMs ?? DEFAULT_PMSET_TIMEOUT_MS, signal: query.signal }
    try {
      execFileFn(pmsetBin, ['-g', 'ps'], options, (err, stdout) => {
        if (token !== generation || !query) return
        query = undefined
        if (err) return
        const next = parsePmsetPowerSource(stdout)
        if (next === 'unknown') return
        power = next
        if (next === 'battery') { slot.stop(); opts.onStateChange?.('battery') }
        else if (!slot.alive()) {
          const result = spawnCaffeinate()
          opts.onStateChange?.(result)
        }
      })
    } catch { if (token === generation) query = undefined }
  }
  return {
    platform: 'darwin', supported: true, isActive: slot.alive,
    hold() {
      if (failure) return failure
      if (power !== 'battery' && !slot.alive()) spawnCaffeinate()
      if (!failure) refreshPmset()
      return failure ?? (slot.alive() ? 'active' : 'battery')
    },
    release() { cancelPmset(); if (failure === 'failed') failure = undefined; slot.stop() },
  }
}

export function readLinuxPowerSource(opts = {}) {
  const dir = opts.powerSupplyDir ?? '/sys/class/power_supply'
  const readdir = opts.readdirSync ?? defaultReaddirSync
  const readFile = opts.readFileSync ?? defaultReadFileSync
  let entries
  try { entries = readdir(dir) } catch { return 'ac' }
  const readTrim = p => { try { return String(readFile(p, 'utf8')).trim() } catch { return undefined } }
  let mainsOnline = false, mainsOffline = false, batDischarging = false, batOther = false
  for (const name of entries) {
    const base = posix.join(dir, String(name))
    const type = readTrim(posix.join(base, 'type'))?.toLowerCase()
    const online = readTrim(posix.join(base, 'online'))
    const status = readTrim(posix.join(base, 'status'))?.toLowerCase()
    if (type === 'battery') {
      if (status === 'discharging') batDischarging = true
      else if (status) batOther = true
    } else if (type === 'mains' || type?.startsWith('usb') || (type === undefined && online !== undefined)) {
      if (online === '1') mainsOnline = true
      else if (online === '0') mainsOffline = true
    }
  }
  return mainsOnline ? 'ac' : (batDischarging || (mainsOffline && !batOther) ? 'battery' : 'ac')
}

function findSystemdInhibit(opts, exists) {
  if (opts.inhibitPath) return exists(opts.inhibitPath) ? opts.inhibitPath : undefined
  const seen = new Set()
  const pathDirs = String(opts.env?.PATH ?? process.env.PATH ?? '').split(':').filter(Boolean)
  for (const c of ['/usr/bin/systemd-inhibit', '/bin/systemd-inhibit', ...pathDirs.map(d => posix.join(d, 'systemd-inhibit'))]) {
    if (!seen.has(c) && (seen.add(c), exists(c))) return c
  }
  return undefined
}

function createLinuxDriver(opts = {}) {
  const exists = opts.existsSync ?? defaultExistsSync
  const inhibitBin = exists(opts.systemdRunPath ?? '/run/systemd/system') ? findSystemdInhibit(opts, exists) : undefined
  if (!inhibitBin) return createUnsupportedDriver('linux')
  const spawnFn = opts.spawn ?? defaultSpawn, now = opts.now ?? Date.now
  const earlyExitMs = opts.earlyExitGraceMs ?? DEFAULT_EARLY_EXIT_MS
  const args = ['--what=idle', '--who=DSH Smart Flash', '--why=Active AI coding stream', '--mode=block', opts.catPath ?? 'cat']
  const slot = createChildSlot()
  let startedAt = 0, everStable = false, unavailable = false, failed = false
  return {
    platform: 'linux', supported: true, isActive: slot.alive,
    hold() {
      if (unavailable) return 'unsupported'
      if (failed) return 'failed'
      if (readLinuxPowerSource(opts) === 'battery') { slot.stop(); return 'battery' }
      if (slot.alive()) { if (now() - startedAt >= earlyExitMs) everStable = true; return 'active' }
      let proc
      try { proc = spawnFn(inhibitBin, args, { stdio: ['pipe', 'ignore', 'ignore'], detached: false }) }
      catch (err) {
        if (err?.code === 'ENOENT') { unavailable = true; return 'unsupported' }
        failed = true; return 'failed'
      }
      startedAt = now()
      slot.attach(proc, p => {
        if (now() - startedAt >= earlyExitMs) everStable = true
        try { p.stdin?.end?.() } catch {}; try { p.kill?.('SIGTERM') } catch {}
      }, kind => {
        if (kind === 'unsupported' || (kind === 'exit' && !everStable && now() - startedAt < earlyExitMs)) {
          unavailable = true; opts.onStateChange?.('unsupported')
        } else { failed = true; opts.onStateChange?.('failed') }
      })
      return 'active'
    },
    release() { failed = false; slot.stop() },
  }
}

export function createPlatformKeepAwakeDriver(opts = {}) {
  const platform = opts.platform ?? process.platform
  let driver
  if (opts.disabled || !isKeepAwakeSupportedPlatform(platform)) driver = createUnsupportedDriver(platform)
  else if (platform === 'win32') {
    let native
    driver = { platform, supported: true, isActive: () => native?.isActive() ?? false, release: () => native?.release(),
      hold() { native ??= createKoffiDriver(opts); return native?.hold() ?? 'failed' } }
  } else driver = platform === 'darwin' ? createDarwinDriver(opts) : createLinuxDriver(opts)
  return { ...driver, acquire: driver.hold, dispose: driver.release }
}
