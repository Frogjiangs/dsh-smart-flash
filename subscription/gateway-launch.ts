import { createHash } from 'node:crypto'
import { chmodSync, rmSync, unlinkSync } from 'node:fs'
import { basename, join, relative, sep } from 'node:path'
import { isDeepStrictEqual as same } from 'node:util'
import type { ConfigTarget, Dependencies, Settings } from '../scripts/cli/contracts.js'
import { mapping, parseToml } from '../scripts/cli/config-blocks.mjs'
import { checkDirectories, configTarget, snapshot } from '../scripts/cli/config-targets.mjs'
import { windowsCommand } from '../scripts/cli/scan-cmd.mjs'
import { writeDurableFile } from './files.ts'
import { renderHarnessPlan, type HarnessRow } from './harness/templates/index.mjs'
import { panelLaunch, shPath } from './harness/templates/launchers.mjs'

export const contentDigest = (body: Buffer | string) => createHash('sha256').update(body).digest('hex')
/** `grows`: the program keeps notes of its own in this file, so more may be in it than we wrote. */
/** `was`: the start file with another name that earlier builds made in its place. */
export type Extra = { target: ConfigTarget; body: string; executable: boolean; grows?: boolean; was?: Extra }
/** What the receipt says was written: the digest and, since the template may change, how many bytes it covered. */
export type Written = { extraDigest?: string; extraBytes?: number }

const quotePath = (file: string, windows: boolean) =>
  "'" + (windows ? file.replace(/['‘’‚‛]/g, ch => ch + ch) : file.replaceAll("'", "'\\''")) + "'"
const commandPath = (file: string, windows: boolean) => (windows ? '& ' : '') + quotePath(file, windows)

// Keep the usual short invocation for an ordinary PATH. For a relative entry
// filter the terminal's own PATH at run time, never copy the host's directories.
function direct(command: string, deps: Dependencies, windows: boolean) {
  const env = deps.env ?? process.env, path = env.PATH ?? env.Path
  if (windows && path) command = windowsCommand(command, path.split(';'))
  if (path === undefined || path.split(windows ? ';' : ':').every(dir =>
    windows ? /^(?:[a-z]:[\\/]|\\\\)/i.test(dir) : dir.startsWith('/'))) return command
  if (!windows) return 'PATH="$(' + shPath + '; printf %s "$PATH")" ' + command
  return "& { $p=$env:PATH; try { $env:PATH=($p -split ';' -match '^(?:[a-z]:[\\\\/]|\\\\\\\\)') -join ';'; " +
    "if (!$env:PATH) { throw 'Check PATH' }; " + command + ' @args } finally { $env:PATH=$p } }'
}

// Codex >=0.134 loads a separate layer for -p. Keep defaults and project/MCP settings untouched.
// Codex passes the variables of the terminal to its commands and saves them in ~/.codex/shell_snapshots. It needs the token only itself.
// Checked with 0.180: "set" leaves out this one variable. "exclude" would replace the user's own list, and without snapshots
// the commands lose what .bashrc or .zshrc defines.
function profile(settings: Settings) {
  return [
    'model = ' + JSON.stringify(settings.model),
    'model_provider = "smart_flash"',
    // Codex assumes 272000 for a name it does not know. It cannot be told more than that, only less.
    ...(settings.contextWindow ? ['model_context_window = ' + settings.contextWindow] : []),
    'web_search = "disabled"',
    '',
    '[features]',
    'multi_agent = false',
    'goals = false',
    '',
    '[tools.experimental_request_user_input]',
    'enabled = false',
    '',
    '[shell_environment_policy.set]',
    settings.tokenEnvVar + ' = ""',
    '',
  ].join('\n')
}

export function launcher(dir: string, deps: Dependencies, windows: boolean, row: HarnessRow, settings: Settings):
  { launch: string; extra?: Extra } {
  const { guide } = renderHarnessPlan(row.id, { ...settings, ...(row.shells.length && { shell: 'sh' as const }) })
  const { command, script } = panelLaunch(row.id, guide, settings.model, settings.tokenEnvVar, windows)
  // A file of ours in the folder of the tool.
  const inside = (id: 'codex-cli' | 'nanobot', name: string): ConfigTarget => {
    const target = configTarget(id, deps), file = join(target.directory, name)
    return { ...target, file, display: '~/' + relative(target.directories[0]!, file).split(sep).join('/') }
  }
  if (row.id === 'codex-cli') return { launch: direct(command!, deps, windows), extra: {
    target: inside('codex-cli', 'smart-flash.config.toml'), body: profile(settings), executable: false, grows: true,
  } }
  if (!script) return { launch: direct(command!, deps, windows) }
  const start = (ending: string, body: string, executable: boolean): Extra => {
    const file = join(dir, 'sf-' + row.id.replace(/-(?:cli|code)$/, '') + ending)
    return { target: { directories: [dir], directory: dir, file, display: basename(file), competing: [] }, body, executable }
  }
  const extra = start(windows ? '.cmd' : '', script, !windows)
  if (row.id === 'nanobot') {
    // Its config.json beats every variable, and once saved it names a preset, if only null. With a file of its own ours is the only one.
    // That file has to be in the same folder, where the chats are. The full screen shares one background process with the user's own.
    const target = inside('nanobot', 'smart-flash.json'), agents = { defaults: { modelPreset: 'smart_flash' } }
    return { launch: direct('nanobot agent --classic --config ' + quotePath(target.file, windows), deps, windows), extra: {
      target, body: JSON.stringify({ agents, ...JSON.parse(guide.snippet) }, null, 2) + '\n', executable: false, was: extra,
    } }
  }
  if (row.id !== 'continue') return { launch: commandPath(extra.target.file, windows), extra }
  // The command line of Continue always opens the first model in config.yaml, which may be another one of the user.
  const own = { ...start('.yaml', guide.snippet + '\n', false), was: extra }
  return { launch: direct('cn --config ' + quotePath(own.target.file, windows), deps, windows), extra: own }
}

export const written = ({ body }: Pick<Extra, 'body'>): Required<Written> =>
  ({ extraDigest: contentDigest(body), extraBytes: Buffer.byteLength(body) })

// Picking a model with /model replaces ours in the profile and adds its effort. The start command names our model anyway.
export function picked(extra: Extra, bytes: Buffer) {
  if (!extra.grows) return bytes
  // Codex writes both settings at the top level. The same names in a later table belong to the user.
  const text = bytes.toString(), header = text.search(/^[ \t]*\[/m)
  const end = header < 0 ? text.length : header
  const top = text.slice(0, end).replace(/^model = "(?:[^"\\\r\n]|\\.)*"$/m, /^model = .*$/m.exec(extra.body)?.[0] ?? '$&')
    .replace(/^model_reasoning_effort = "[\w-]+"\r?\n/m, '')
  return Buffer.from(top + text.slice(end))
}

/** What a program added below our text, or nothing if our text is no longer at the top as it was. */
export function added(extra: Extra, was: Written, original: Buffer) {
  const now = written(extra), size = was.extraDigest === now.extraDigest ? now.extraBytes : was.extraBytes
  if (!extra.grows || !size) return
  const bytes = picked(extra, original)
  if (contentDigest(bytes.subarray(0, size)) !== was.extraDigest) return
  const rest = bytes.toString('utf8', size)
  // A bare row down there would belong to our last table.
  return /^(?:[ \t]*(?:#.*)?\r?\n)*[ \t]*(?:\[|(?:#.*)?$)/.test(rest) ? rest : undefined
}

function contains(have: Record<string, unknown>, want: Record<string, unknown>, keysOnly: boolean): boolean {
  return Object.entries(want).every(([key, value]) => mapping(value)
    ? mapping(have[key]) && contains(have[key], value, keysOnly)
    : keysOnly ? Object.hasOwn(have, key) : same(have[key], value))
}

/** Checking needs every value. For a backed-up removal, require the provider and every generated key in its own table. */
export function matchesProfile(extra: Extra, bytes: Buffer, forRemoval = false) {
  if (!extra.grows) return false
  try {
    const have = parseToml(picked(extra, bytes).toString(), 'codex-cli').root, want = parseToml(extra.body, 'codex-cli').root
    return have.model_provider === want.model_provider && contains(have, want, forRemoval)
  } catch { return false }
}

// No file is merged with another program's. Exclusive creation, then comparison on check and removal, including the
// existing no-link/owner checks. Codex 0.180 notes in its profile which folders are trusted and what it has shown already.
// It may also add a row between ours. None of that is a change to what we wrote.
export function extraState(extra: Extra, receipt?: Written, { stat, bytes } = snapshot(extra.target)) {
  if (!bytes) return 'absent'
  const was = receipt?.extraDigest ? receipt : written(extra)
  // Windows has no executable bit to compare.
  const runs = !extra.executable || process.platform === 'win32' || !!(stat!.mode & 0o100n)
  if (contentDigest(bytes) === was.extraDigest) return runs ? 'ours' : 'changed'
  if (!extra.grows) return 'changed'
  if (added(extra, was, bytes) !== undefined) return 'grown'
  if (was.extraDigest !== contentDigest(extra.body)) return 'changed'
  return matchesProfile(extra, bytes) ? 'grown' : 'changed'
}

export function installExtra(extra: Extra) {
  const { target, body, executable } = extra
  checkDirectories(target, true)
  writeDurableFile(target.file, body)
  try {
    if (executable) chmodSync(target.file, 0o700)
    if (extraState(extra) !== 'ours') throw Error('CONFIG_CHANGED')
  } catch (error) {
    removeExtra({ ...extra, executable: false })
    throw error
  }
}

export function removeExtra(extra: Extra) {
  try {
    const state = extraState(extra)
    if (state === 'ours') unlinkSync(extra.target.file)
    if (!extra.grows) rmSync(extra.target.file + '.json', { force: true })
    return state !== 'changed'
  } catch { return false }
}
