import { closeSync, fsyncSync, fstatSync, linkSync, openSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { basename, join } from 'node:path'
import { configTarget, checkDirectories, inspect, sameFile, snapshot } from './config-targets.mjs'
import { planPatch, ownedPath } from './config-patch.mjs'
import { publicCode, requireOption } from './usage.mjs'
import { planVscodeByokEnable, vscodeSettingsTarget } from './vscode-settings.mjs'

const windows = process.platform === 'win32'
const winRoot = process.env.SystemRoot
const helper = windows && join(winRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const args = code => ['-NoProfile', '-NonInteractive', '-EncodedCommand',
  Buffer.from("$ErrorActionPreference = 'Stop'\n" + code, 'utf16le').toString('base64')]

// Literal data goes through environment entries and stdin, never into executable code.
// The DACL applies at exclusive creation, before any private bytes reach the file.
const privateFile = "$me = [Security.Principal.WindowsIdentity]::GetCurrent().User\n" +
  "$acl = [Security.AccessControl.FileSecurity]::new()\n" +
  "$acl.SetAccessRuleProtection($true,$false)\n" +
  "$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($me,'FullControl','Allow'))\n" +
  "$f = [IO.FileStream]::new($env:DEST,'CreateNew',[Security.AccessControl.FileSystemRights]::FullControl," +
  "'None',4096,'None',$acl)\n" +
  "try {\n" +
  "  $actual = $f.GetAccessControl()\n" +
  "  $rules = $actual.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])\n" +
  "  if (!$actual.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $me) { throw 'ACL' }\n" +
  "  [Console]::OpenStandardInput().CopyTo($f); $f.Flush($true); $done = $true\n" +
  "} finally { $f.Dispose(); if (!$done) { [IO.File]::Delete($env:DEST) } }"

async function save(file, bytes, executable = false) {
  if (windows) {
    const child = spawn(helper, args(privateFile), {
      windowsHide: true, timeout: 30000, env: { SystemRoot: winRoot, DEST: file }, stdio: ['pipe', 'ignore', 'ignore'],
    })
    const done = once(child, 'close')
    child.stdin.on('error', () => {})
    child.stdin.end(bytes)
    requireOption((await done)[0] === 0, 'WRITE_FAILED')
    return inspect(file)
  }
  const fd = openSync(file, 'wx', executable ? 0o700 : 0o600)
  const stat = fstatSync(fd, { bigint: true })
  try {
    writeFileSync(fd, bytes)
    fsyncSync(fd)
    return stat
  } catch (error) {
    removeOwned(file, stat)
    throw error
  } finally { closeSync(fd) }
}

// Let the fixed helper start before the last identity/byte check. File.Replace
// preserves the destination's Windows security descriptor and rejects metadata errors.
async function replace(temp, file, recheck) {
  if (!windows) {
    recheck()
    return renameSync(temp, file)
  }
  const script = "[Console]::WriteLine('ready')\nif ([Console]::ReadLine() -ne 'commit') { exit 1 }\n" +
    "[IO.File]::Replace($env:TEMPFILE,$env:DEST,[NullString]::Value,$false)"
  const child = spawn(helper, args(script), {
    env: { SystemRoot: winRoot, TEMPFILE: temp, DEST: file }, windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'], timeout: 10000,
  })
  child.stdin.on('error', () => {})
  const finished = once(child, 'close')
  try {
    const ready = await Promise.race([once(child.stdout, 'data'), finished])
    requireOption(ready[0]?.toString().trim() === 'ready', 'WRITE_FAILED')
    recheck()
    child.stdin.end('commit\n')
    requireOption((await finished)[0] === 0, 'WRITE_FAILED')
  } finally {
    child.stdin.end()
    await finished
  }
}

function removeOwned(file, stat) {
  if (stat && sameFile(inspect(file), stat)) unlinkSync(file)
}

function syncDirectory(dir) {
  if (windows) return
  const fd = openSync(dir, 'r')
  try { fsyncSync(fd) }
  catch (error) { if (!['EINVAL', 'ENOTSUP'].includes(error.code)) throw error }
  finally { closeSync(fd) }
}

function verifySnapshot(target, original) {
  const current = snapshot(target)
  requireOption(sameFile(original.stat, current.stat) &&
    (!original.bytes || original.bytes.equals(current.bytes)) &&
    original.stat?.ctimeNs === current.stat?.ctimeNs, 'CONFIG_CHANGED')
}

// Only the panel rotates its own copies. v1 .bak and .remove.bak are never candidates.
function pruneBackups(target) {
  const prefix = basename(target.file) + '.smart-flash-'
  const copies = readdirSync(target.directory).filter(name => name.startsWith(prefix) &&
    /^\d{13}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.bak$/.test(name.slice(prefix.length))).sort().reverse()
  for (const name of copies.slice(3)) {
    const file = join(target.directory, name)
    removeOwned(file, snapshot(target, file).stat)
  }
}

// Without new bytes the file itself is removed, after the same backup and checks.
export async function publish(target, original, bytes, write, deps, verify, suffix = '.bak') {
  const { file, directory } = target
  if (deps.panelBackup) suffix = '.smart-flash-' + Date.now() + '-' + randomUUID() + '.bak'
  // Hermes keeps config.yaml.lock even between writes. Leave it to Hermes.
  const lock = file + (target.id === 'hermes' ? '.smart-flash.lock' : '.lock')
  const temp = join(directory, '.smart-flash-' + randomUUID()), backup = file + suffix
  checkDirectories(target, true)
  const dirStat = inspect(directory)
  let lockStat, tempStat, backupStat
  try {
    const fd = openSync(lock, 'wx', 0o600)
    try { lockStat = fstatSync(fd, { bigint: true }) } finally { closeSync(fd) }
    verifySnapshot(target, original)
    if (bytes) tempStat = await save(temp, bytes, deps.executable)
    if (original.bytes) {
      requireOption(!inspect(backup), 'BACKUP_EXISTS')
      backupStat = await save(backup, original.bytes)
      requireOption(original.bytes.equals(snapshot(target, backup).bytes), 'WRITE_FAILED')
      write.backup = target.display + suffix
      syncDirectory(directory)
    }
    await deps.beforePublish?.()
    function recheck() {
      requireOption(sameFile(dirStat, inspect(directory)) && sameFile(lockStat, inspect(lock)), 'CONFIG_CHANGED')
      if (backupStat) {
        const saved = snapshot(target, backup)
        requireOption(sameFile(backupStat, saved.stat) && original.bytes.equals(saved.bytes), 'CONFIG_CHANGED')
      }
      if (bytes) {
        const stage = snapshot(target, temp)
        requireOption(sameFile(tempStat, stage.stat) && bytes.equals(stage.bytes), 'CONFIG_CHANGED')
      }
      verifySnapshot(target, original)
    }
    if (!bytes) {
      recheck()
      unlinkSync(file)
    } else if (original.bytes) await replace(temp, file, recheck)
    else {
      recheck()
      linkSync(temp, file)
    }
    write.published = true
    removeOwned(temp, tempStat)
    syncDirectory(directory)
    verify(snapshot(target).bytes)
    if (deps.panelBackup && backupStat) {
      try { pruneBackups(target) } catch { /* Never undo a verified write for housekeeping. */ }
    }
  } finally {
    try { removeOwned(temp, tempStat) } finally { removeOwned(lock, lockStat) }
  }
}

async function rollbackMain(target, expectedBytes, original) {
  const current = snapshot(target)
  if (!current.bytes?.equals(expectedBytes)) return false
  if (!original.bytes) {
    unlinkSync(target.file)
    syncDirectory(target.directory)
    return true
  }
  const temp = join(target.directory, '.smart-flash-' + randomUUID())
  let tempStat
  try {
    tempStat = await save(temp, original.bytes)
    await replace(temp, target.file, () => verifySnapshot(target, current))
    removeOwned(temp, tempStat)
    syncDirectory(target.directory)
    return true
  } finally { removeOwned(temp, tempStat) }
}

export async function writeConfig(id, patch, settings, dryRun, deps) {
  const target = configTarget(id, deps)
  const write = { status: 'failed', target: target.display, paths: [ownedPath(id, settings)].flat() }
  let mainPublished = false
  try {
    const original = snapshot(target)
    const plan = planPatch(original.bytes, id, patch, settings)
    if (plan.jsonAdded) write.paths = write.paths.filter(path => plan.jsonAdded.some(p => path === p || path.startsWith(p + '.')))
    let vsTarget, vsOriginal, vsPlan
    if (id === 'copilot-byok') {
      vsTarget = vscodeSettingsTarget(target, deps.platform)
      vsOriginal = snapshot(vsTarget)
      vsPlan = planVscodeByokEnable(vsOriginal.bytes)
    }
    const vsChanged = vsPlan && vsPlan.status !== 'unchanged'
    if (plan.status === 'unchanged' && !vsChanged) return { ok: true, write: { ...write, status: 'unchanged' } }
    if (!deps.panelBackup && plan.status !== 'unchanged') requireOption(!inspect(target.file + '.bak'), 'BACKUP_EXISTS')
    if (original.stat && plan.status !== 'unchanged') requireOption(original.stat.mode & 0o200n, 'CONFIG_UNSAFE')
    if (vsChanged) {
      if (!deps.panelBackup && inspect(vsTarget.file + '.bak')) {
        write.target = vsTarget.display
        requireOption(false, 'BACKUP_EXISTS')
      }
      if (vsOriginal.stat && !(vsOriginal.stat.mode & 0o200n)) {
        write.target = vsTarget.display
        requireOption(false, 'CONFIG_UNSAFE')
      }
    }
    const action = plan.status !== 'unchanged' ? plan.status : vsPlan.status
    if (dryRun) return { ok: true, write: { ...write, status: 'dry-run', action } }
    deps.onPlannedWrite?.(plan.bytes, { action: plan.status, paths: write.paths, jsonAdded: plan.jsonAdded, ...vsChanged && { byokSetting: vsPlan.status, byokBlank: vsPlan.blank } })
    write.published = false
    if (plan.status !== 'unchanged') {
      await publish(target, original, plan.bytes, write, deps, final => {
        requireOption(plan.bytes.equals(final) && planPatch(final, id, patch, settings).status === 'unchanged', 'CONFIG_CHANGED')
      })
      mainPublished = true
    }
    if (vsChanged) {
      const vsWrite = {}
      try {
        await publish(vsTarget, vsOriginal, vsPlan.bytes, vsWrite, deps, final => {
          requireOption(vsPlan.bytes.equals(final) && planVscodeByokEnable(final).status === 'unchanged', 'CONFIG_CHANGED')
        })
        if (vsWrite.backup) write.extraBackup = vsWrite.backup
        write.published = true
      } catch (vsErr) {
        if (mainPublished) {
          try {
            if (await rollbackMain(target, plan.bytes, original)) {
              if (write.backup) {
                const bak = deps.panelBackup ? join(target.directory, basename(write.backup)) : target.file + '.bak'
                try { unlinkSync(bak); delete write.backup } catch { /* ignore */ }
              }
              write.published = false
            }
          } catch { /* Keep write.published true if rollback failed. */ }
        }
        if (vsWrite.published) write.published = true
        if (!write.published) write.target = vsTarget.display
        throw vsErr
      }
    }
    write.status = action
    return { ok: true, write }
  } catch (error) {
    const fallback = error.code === 'EEXIST' ? 'CONFIG_CHANGED' : 'WRITE_FAILED'
    return { ok: false, error: publicCode(error, fallback), write }
  }
}
