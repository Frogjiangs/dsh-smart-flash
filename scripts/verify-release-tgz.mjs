import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { normalizeTarball, readPackage } from './tar-mode-fix.mjs'

const cli = 'package/scripts/smart-flash-cli.mjs'
const leaks = [
  /(?:[a-z]:[\\/]+Users[\\/]+|\/(?:home|Users|root|scratch)\/)[^\\/\s"']+/i,
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  /(?<![a-z0-9])(?:tp|sk|pk|rk|ak|oc_sk|gh[pousr]|github_pat|glpat|xox[abprs]|gsk|hf|xai|whsec|npm)[-_][\w.-]{10,}/i,
  /\b(?:(?:AKIA|ASIA)[A-Z0-9]{12,}|AIza[\w-]{16,}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]+)/,
  /\b(?:bearer|basic)\s+[\w.~+/=-]{8,}|:\/\/[^:/\s]+:[^@\s/]+@/i,
  /\b(?:(?:api|access|private|secret)[_-]?key|(?:auth|access|refresh)?[_-]?token|secret|pass(?:word|wd))["']?\s*[:=]\s*["'\x60][\w.~+/=-]{8,}["'\x60]/i,
  /(?:API_KEY|TOKEN|SECRET|PASSWORD)\s*=\s*["'\x60][\w.!@#$%~+/=-]{8,}["'\x60]/,
  /(?:^|[\r\n\0?&])(?:export\s+)?(?:\w+_)?(?:api_?key|token|secret|password)=[\w.!@#$%~+/=-]{8,}(?=[\s&\0]|$)/i,
]

function browserFiles({ files, manifest }) {
  const names = new Set()
  if (files.has('package/lib/client.js')) names.add('package/lib/client.js')
  function add(value) {
    if (typeof value === 'string') names.add('package/' + value.replace(/^\.\//, ''))
    else if (value && typeof value === 'object') {
      for (const [key, path] of Object.entries(value)) if (key !== 'types') add(path)
    }
  }
  function conditions(value) {
    if (!value || typeof value !== 'object') return
    add(value.browser)
    for (const branch of Object.values(value)) conditions(branch)
  }
  add(manifest.browser)
  add(manifest.exports?.['./client'])
  conditions(manifest.exports)
  for (const name of names) if (!files.has(name)) throw Error('Missing browser entry ' + name)
  return names
}

function checkVersion(name, text, version) {
  function match(found) {
    if (found !== version) throw Error('RELEASE.version mismatch in ' + name)
  }
  if (name.endsWith('/RELEASE.version')) match(text.trim())
  if (name.endsWith('/RELEASE.json')) match(JSON.parse(text).version)
  if (!/\.(?:[cm]?[jt]sx?|json)$/i.test(name)) return
  const release = /\bRELEASE\b["']?\s*[:=]\s*(?:Object\.freeze\(\s*)?\{[^{}]*?\bversion\b["']?\s*:\s*["'\x60]([^"'\x60]+)["'\x60]/g
  for (const found of text.matchAll(release)) match(found[1])
  for (const found of text.matchAll(/\bRELEASE\.version\s*=\s*["']([^"']+)["']/g)) match(found[1])
}

function checkContent(pkg) {
  const { files, manifest, tar, executables } = pkg
  const raw = tar.toString('utf8') // Include file names and PAX metadata in the scan.
  if (leaks.some(pattern => pattern.test(raw))) throw Error('Secret or private path detected')
  if (typeof manifest.version !== 'string' || !manifest.version) throw Error('Missing package version')
  if (!files.has('package/lib/index.js')) throw Error('Missing lib/index.js')
  if (!files.has(cli)) throw Error('Missing ' + cli)
  const wrong = executables.filter(name => files.get(name).mode !== 0o755)
  if (wrong.length) throw Error('Expected 0755 for ' + wrong.join(', '))
  const browser = browserFiles(pkg)
  for (const { name, body } of files.values()) {
    const text = body.toString('utf8')
    if (!body.includes(0) && text.includes('\r\n')) throw Error('CRLF in ' + name)
    checkVersion(name, text, manifest.version)
    if (browser.has(name)) {
      const code = text.replace(/\/\*[\s\S]*?\*\//g, ' ')
      if (/\b(?:from|import|(?:import|require(?:\.resolve)?)\s*\()\s*['"\x60]node:/.test(code))
        throw Error('node: import in browser bundle ' + name)
    }
  }
}

function smokeTest(files) {
  // --permission compares real paths, and on macOS the temporary directory is behind a link.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sf-cli-')))
  try {
    for (const { name, body, mode } of files.values()) {
      const path = join(root, name)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, body, { flag: 'wx', mode: mode & 0o777 })
    }
    const env = { HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root }
    if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
    const args = ['--permission', '--allow-fs-read=' + root, join(root, cli), 'init', '--list']
    const run = spawnSync(process.execPath, args, { cwd: root, env, encoding: 'utf8', timeout: 15000, windowsHide: true })
    if (run.error || run.status !== 0) throw Error('CLI init --list failed: ' + (run.error?.code ?? run.status))
    if (!/^Available clients\r?\n/.test(run.stdout) || !/\b(?:opencode|codex-cli)\b/.test(run.stdout))
      throw Error('Unexpected CLI init --list output')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function summary({ manifest, files, executables }) {
  const version = typeof manifest.version === 'string' ? manifest.version : ''
  return { ok: true, version, entries: files.size, checksumValid: true, executables }
}

export function verifyReleaseTgz(tgzBytes) {
  const pkg = readPackage(tgzBytes)
  checkContent(pkg)
  smokeTest(pkg.files)
  return { ...summary(pkg), action: 'verify', smoke: true }
}

export function fix0755(path) {
  const bytes = normalizeTarball(readFileSync(path))
  const result = summary(readPackage(bytes))
  const dir = mkdtempSync(join(dirname(path), '.sf-pack-'))
  try {
    const temp = join(dir, 'fixed.tgz')
    writeFileSync(temp, bytes)
    renameSync(temp, path)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return { ...result, action: 'fix-0755' }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  try {
    const { values } = parseArgs({ args, options: {
      'fix-0755': { type: 'string' }, verify: { type: 'string' }, json: { type: 'boolean' },
    } })
    const fix = values['fix-0755']
    if (!!fix === !!values.verify) throw Error('Use --fix-0755 <tgz> or --verify <tgz> [--json]')
    const result = fix ? fix0755(fix) : verifyReleaseTgz(readFileSync(values.verify))
    console.log(values.json ? JSON.stringify(result) : result)
  } catch (error) {
    process.exitCode = 1
    if (args.includes('--json')) console.log(JSON.stringify({ ok: false, error: error.message }))
    else console.error(error.message)
  }
}
