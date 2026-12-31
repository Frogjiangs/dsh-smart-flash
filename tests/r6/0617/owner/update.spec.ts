import { once } from 'node:events'
import { createServer } from 'node:net'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { removable } from '../../../../scripts/cli/remove-25-bridge.mjs'
import { tokenVariable } from '../../../../subscription/gateway-contract.ts'
import { wireOf } from '../../../../subscription/gateway-grants.ts'
import { launcher, written } from '../../../../subscription/gateway-launch.ts'
import { getHarness } from '../../../../subscription/harness/templates/index.mjs'
import { previousLaunch } from '../../../../subscription/harness/templates/launchers.mjs'
import { restartConnection } from './restart-connection.ts'
import { model, ownerFixture } from './fixture.ts'

// Both releases use the real parsers and writers. Only the old release prints a different
// retry limit in the Codex provider, another value for the newer tools, and one extra comment in profiles and shell scripts.
const version = vi.hoisted(() => ({ old: true }))
const older: Record<string, [RegExp, string]> = vi.hoisted(() => ({
  cline: [/"contextWindow": \d+/, '"contextWindow": 1000'], 'copilot-byok': [/"streaming": true/, '"streaming": false'],
  'open-interpreter': [/name = "Smart Flash"/, 'name = "Old name"'], deepagents: [/max_input_tokens = \d+/, 'max_input_tokens = 1000'],
  jcode: [/context_window = \d+/, 'context_window = 1000'],
}))
vi.mock(import('../../../../subscription/gateway-launch.ts'), async original => {
  const actual = await original()
  return { ...actual, launcher(...args: Parameters<typeof actual.launcher>) {
    const value = actual.launcher(...args)
    if (version.old && value.extra) value.extra.body += '# previous release\n'
    return value
  } }
})
vi.mock(import('../../../../scripts/cli/config-patch.mjs'), async original => {
  const actual = await original()
  return { ...actual, planPatch(...args: Parameters<typeof actual.planPatch>) {
    const edit = older[args[1]]
    if (version.old && edit) {
      // The old release knows its own value when it reads the file again.
      const [input, ...rest] = args, [now] = edit[0].exec(actual.planPatch(undefined, ...rest).bytes.toString())!
      const plan = actual.planPatch(input && Buffer.from(input.toString().replace(edit[1], now!)), ...rest)
      return { ...plan, bytes: Buffer.from(plan.bytes.toString().replace(...edit)) }
    }
    if (!version.old || args[1] !== 'codex-cli') return actual.planPatch(...args)
    const [input, ...rest] = args
    const plan = actual.planPatch(input && Buffer.from(input.toString().replace('request_max_retries = 0\nstream_max_retries = 0\n', '')), ...rest)
    return { ...plan, bytes: Buffer.from(plan.bytes.toString().replace('supports_websockets = false\n',
      'supports_websockets = false\nrequest_max_retries = 0\nstream_max_retries = 0\n')) }
  } }
})
afterEach(() => { version.old = true })

const codex = { kind: 'gatewayPreview', model, harnessId: 'codex-cli', wire: 'openai-responses' } as const
const claude = { ...codex, harnessId: 'claude-code', wire: 'anthropic-messages' } as const
const read = (path: string) => readFileSync(path, 'utf8')
// Windows keeps no executable bit.
const runs = (path: string) => sep === '\\' || (statSync(path).mode & 0o100) !== 0

const restart = (f: Awaited<ReturnType<typeof ownerFixture>>) =>
  restartConnection(f, () => { version.old = false })

it.each([true, false])('checks the old port before starting the updated fixture (released: %s)', async released => {
  const f = await ownerFixture()
  const holder = createServer()
  let release: ReturnType<typeof setTimeout> | undefined, starts = 0
  try {
    await f.command({ kind: 'gatewayConnect', ticket: (await f.command(codex)).ticket })
    const command = f.command
    f.command = async cmd => {
      if (cmd.kind === 'setGatewayEnabled' && cmd.enabled) starts++
      const status = await command(cmd)
      if (cmd.kind === 'setGatewayEnabled' && !cmd.enabled) {
        holder.listen({ host: '127.0.0.1', port: f.initial.port, exclusive: true })
        await once(holder, 'listening')
        if (released) release = setTimeout(() => holder.close(), 20)
      }
      return status
    }
    if (released) {
      await restart(f)
      expect(starts).toBe(1)
      expect((await f.command({ kind: 'gatewayStatus' })).port).toBe(f.initial.port)
    } else {
      await expect(restart(f)).rejects.toMatchObject({ code: 'EADDRINUSE' })
      expect(starts).toBe(0)
    }
  } finally {
    clearTimeout(release)
    if (holder.listening) await new Promise<void>(done => holder.close(() => done()))
    await f.close()
  }
})

it.each([codex, claude])('upgrades only its original bytes, keeps the launch command and disconnects $harnessId', async cmd => {
  const f = await ownerFixture()
  try {
    const main = join(f.root, '.codex/config.toml'), gateway = join(f.root, 'gateway')
    const extra = cmd === codex ? join(f.root, '.codex/smart-flash.config.toml') : join(gateway, 'sf-claude')
    const before = 'model = "my-default"\n', sibling = '[mcp_servers.dsh-bridge]\ncommand = "mine"\n'
    if (cmd === codex) { mkdirSync(join(f.root, '.codex')); writeFileSync(main, before) }
    const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: (await f.command(cmd)).ticket })
    const receipt = join(gateway, 'connection-' + clientId + '.json')
    const old = read(receipt), body = read(extra)
    const { launch } = (await f.command({ kind: 'gatewayStatus' })).clients[0].connection
    expect(launch).toBe(cmd === codex ? 'codex -p smart-flash -m ' + model +
      ' -c model_provider=smart_flash -c shell_environment_policy.set.SMART_FLASH_CODEX_TOKEN=' : "'" + extra + "'")
    expect(body).toContain('# previous release')
    if (cmd === codex) {
      expect(read(main)).toContain('request_max_retries = 0')
      writeFileSync(main, read(main) + sibling)
    }
    expect((await restart(f)).launch).toBe(launch)
    expect(await f.command({ kind: 'gatewayCheck', clientId })).toEqual({ ok: true })
    expect(read(extra)).toBe(body.replace('# previous release\n', ''))
    expect(read(receipt)).not.toBe(old)
    const dir = cmd === codex ? join(f.root, '.codex') : gateway
    const backups = () => readdirSync(dir).filter(name => name.endsWith('.bak')).map(name => read(join(dir, name)))
    const saved = backups()
    expect(saved).toContain(body)
    if (cmd === codex) {
      expect(saved).toContain(before)
      expect(saved.some(b => b.includes('request_max_retries = 0') && b.includes(sibling))).toBe(true)
      expect(read(main)).not.toContain('request_max_retries')
    } else expect(runs(extra)).toBe(true)
    await restart(f)
    expect(backups()).toEqual(saved)
    expect((await f.command({ kind: 'gatewayDisconnect', clientId })).ok).toBe(true)
    expect(existsSync(extra)).toBe(false)
    expect(existsSync(receipt)).toBe(false)
    if (cmd === codex) expect(read(main)).toBe(before + sibling)
    expect(f.sent).toHaveLength(0)
  } finally { await f.close() }
})

it.each(['provider', 'script'])('preserves an edited %s on upgrade, test and disconnect', async kind => {
  const f = await ownerFixture()
  try {
    const cmd = kind === 'script' ? claude : codex
    const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: (await f.command(cmd)).ticket })
    const file = join(f.root, kind === 'script' ? 'gateway/sf-claude' : '.codex/config.toml')
    const edited = kind === 'provider' ? read(file).replace('request_max_retries = 0', 'request_max_retries = 2 # mine') : read(file) + '# mine\n'
    writeFileSync(file, edited)
    expect((await restart(f)).changed).toBe(true)
    expect(read(file)).toBe(edited)
    expect(await f.command({ kind: 'gatewayCheck', clientId })).toMatchObject({ ok: false, error: 'CONFIG_CHANGED' })
    expect(await f.command({ kind: 'gatewayDisconnect', clientId })).toMatchObject({ ok: false, revoked: true })
    expect(read(file)).toBe(edited)
  } finally { await f.close() }
})

// What Codex 0.180 left behind after it had been opened once in a folder it was told to trust.
const notes = "\n[tui]\nscreen_reader_detection_done = true\n\n[projects.'c:\\work\\a [b]']\ntrust_level = \"trusted\"\n"
const effort = (text: string) => text.replace('\n\n[model_providers', '\nmodel_reasoning_effort = "high"\n\n[model_providers')
it.each([
  ['its own notes', (text: string) => text + notes, true, false],
  ['a comment on the trust setting', (text: string) => text + notes.trimEnd() + ' # mine\n', true, true],
  ['a setting under a different table', (text: string) => text + '\n[tui]\ntrust_level = "custom"\n', true, true],
  ['a new effort', effort, true, true],
  ['a new effort and project notes', (text: string) => effort(text) + notes, true, true],
  ['a comment and a table by the user', (text: string) => text + '# mine\n[tui]\ntheme = "zenburn"\n', true, true],
  ['a model picked with /model', (text: string) => effort(text.replace(/^model = .*/m, 'model = "gpt-6"')) + notes, true, true],
  ['a feature switched in Codex', (text: string) => text + '\n[features]\ngoals = false\n', true, true],
  ['a change to a generated setting', (text: string) => text.replace('web_search = "disabled"', 'web_search = "live" # mine'), false, true],
] as const)('connects Codex again after its profile gained %s', async (_, edit, fine, copy) => {
  version.old = false
  const f = await ownerFixture()
  try {
    const dir = join(f.root, '.codex'), profile = join(dir, 'smart-flash.config.toml')
    const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: (await f.command(codex)).ticket })
    const edited = edit(read(profile))
    expect(edited).not.toBe(read(profile))
    writeFileSync(profile, edited)
    expect(!(await restart(f)).changed).toBe(fine)
    expect(read(profile)).toBe(edited)
    expect((await f.command({ kind: 'gatewayCheck', clientId })).ok).toBe(fine)
    expect(await f.command({ kind: 'gatewayDisconnect', clientId })).toMatchObject({ ok: true, revoked: true })
    expect(existsSync(profile)).toBe(false)
    expect(readdirSync(dir).filter(name => name.startsWith('smart-flash.config.toml')).map(name => read(join(dir, name)))).toEqual(copy ? [edited] : [])
    expect((await f.command({ kind: 'gatewayConnect', ticket: (await f.command(codex)).ticket })).ok).toBe(true)
  } finally { await f.close() }
})

it.each(['', '[profiles.personal]\n'])('leaves a replacement Codex profile in place even if it mentions our provider (%s)', async prefix => {
  version.old = false
  const f = await ownerFixture()
  try {
    const file = join(f.root, '.codex/smart-flash.config.toml')
    const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: (await f.command(codex)).ticket })
    const mine = prefix + 'model_provider = "smart_flash"\nmodel = "personal"\n'
    unlinkSync(file)
    writeFileSync(file, mine)
    expect(await f.command({ kind: 'gatewayDisconnect', clientId })).toMatchObject({ revoked: true, extraLeft: '~/.codex/smart-flash.config.toml' })
    expect(read(file)).toBe(mine)
  } finally { await f.close() }
})

it.each([[true, false], [true, true], [false, false]])('moves a Codex profile with notes in it to the new text after an update, receipt with digests: %s, another model picked: %s', async (digests, other) => {
  const f = await ownerFixture()
  try {
    const profile = join(f.root, '.codex/smart-flash.config.toml')
    const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: (await f.command(codex)).ticket })
    const receipt = join(f.root, 'gateway/connection-' + clientId + '.json')
    if (!digests) {
      version.old = false
      writeFileSync(profile, read(profile).replace('# previous release\n', ''))
      const { mainDigest, createdDigest, extraDigest, extraBytes, ...legacy } = JSON.parse(read(receipt))
      writeFileSync(receipt, JSON.stringify(legacy))
    }
    const ours = read(profile).replace('# previous release\n', '')
    writeFileSync(profile, (other ? effort(read(profile).replace(/^model = .*/m, 'model = "gpt-6"')) : read(profile)) + notes)
    expect((await restart(f)).changed).toBeFalsy()
    expect(read(profile)).toBe(ours + notes)
    expect(await f.command({ kind: 'gatewayCheck', clientId })).toEqual({ ok: true })
    // The receipt now covers the new text.
    expect((await restart(f)).changed).toBeFalsy()
    expect((await f.command({ kind: 'gatewayDisconnect', clientId })).ok).toBe(true)
    expect(existsSync(profile)).toBe(false)
  } finally { await f.close() }
})

it('keeps model effort inside another Codex table when updating the start profile', async () => {
  const f = await ownerFixture()
  try {
    await f.command({ kind: 'gatewayConnect', ticket: (await f.command(codex)).ticket })
    const profile = join(f.root, '.codex/smart-flash.config.toml')
    const tail = '\n[profiles.own]\nmodel_reasoning_effort = "high"\n'
    const edited = read(profile).replace(/^model = .*/m, 'model = "other"') + tail
    writeFileSync(profile, edited)
    expect(await restart(f)).toMatchObject({ changed: false })
    expect(read(profile)).toContain(tail)
  } finally { await f.close() }
})

it('upgrades a legacy receipt only after checking the original files', async () => {
  version.old = false
  const f = await ownerFixture()
  try {
    const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: (await f.command(codex)).ticket })
    const receipt = join(f.root, 'gateway/connection-' + clientId + '.json')
    const { mainDigest, createdDigest, extraDigest, ...legacy } = JSON.parse(read(receipt))
    writeFileSync(receipt, JSON.stringify(legacy))
    expect((await restart(f)).changed).toBeFalsy()
    expect(JSON.parse(read(receipt))).toMatchObject({ mainDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      extraDigest: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(await f.command({ kind: 'gatewayCheck', clientId })).toEqual({ ok: true })
    expect((await f.command({ kind: 'gatewayDisconnect', clientId })).ok).toBe(true)
    expect(existsSync(join(f.root, '.codex/config.toml'))).toBe(false)
  } finally { await f.close() }
})

it.each([codex, claude])('recognizes pre-digest $harnessId output from before the template changes', async cmd => {
  version.old = false
  const f = await ownerFixture()
  try {
    const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: (await f.command(cmd)).ticket })
    const path = join(f.root, cmd === codex ? '.codex/config.toml' : 'gateway/sf-claude')
    // This receipt predates both numbers. Its start file did not name them either.
    const start = cmd === codex ? join(f.root, '.codex/smart-flash.config.toml') : path
    writeFileSync(start, read(start).replace(newLines, ''))
    const current = read(path)
    const legacy = cmd === codex ? current + 'request_max_retries = 0\nstream_max_retries = 0\n'
      : current.replace(/^p=\$PATH:;.*\n/m, '').replace(/^(?:export |unset )(?:CLAUDE_CODE_(?:PROVIDER_|SUBAGENT_|AUTO_MODE_|WEB_SEARCH_|DISABLE_1M_CONTEXT|DISABLE_MODEL_ACCESS_FALLBACK|DISABLE_AGENT_PROGRESS_SUMMARIES|SUBPROCESS_ENV_SCRUB)|ANTHROPIC_DEFAULT_(?:FABLE_)?MODEL).*\n/gm, '')
    expect(legacy).not.toBe(current)
    writeFileSync(path, legacy)
    const receipt = join(f.root, 'gateway/connection-' + clientId + '.json')
    const { port, target, owned, created, extra } = JSON.parse(read(receipt))
    writeFileSync(receipt, JSON.stringify({ port, target, owned, created, extra }))
    expect((await restart(f)).changed).toBeFalsy()
    expect(read(path)).toBe(current)
    expect(await f.command({ kind: 'gatewayCheck', clientId })).toEqual({ ok: true })
    expect((await f.command({ kind: 'gatewayDisconnect', clientId })).ok).toBe(true)
    expect(existsSync(path)).toBe(false)
  } finally { await f.close() }
})

// Cline and VS Code rewrite their files. That must not count as an edit by the user, and VS Code's own name for the saved key must stay.
const rewrites: Record<string, (text: string) => string> = {
  cline: text => text.replace(/"updatedAt": "[^"]+"/, '"updatedAt": "2026-12-28T01:02:03.004Z"'),
  'copilot-byok': text => JSON.stringify([{ name: 'Mine', vendor: 'ollama', apiKey: JSON.parse(text)[0].apiKey },
    ...JSON.parse(text.replace(/chat\.lm\.secret\.[^}"]+/, 'chat.lm.secret.-5d8adf3a'))], null, '\t'),
}
it.each(Object.keys(older))('writes the new settings for %s after an update and keeps what is around them', async harnessId => {
  const f = await ownerFixture()
  try {
    const wire = (Object.keys(wireOf) as (keyof typeof wireOf)[]).find(k => wireOf[k] === getHarness(harnessId)!.wires[0])!
    const preview = await f.command({ ...codex, harnessId, wire })
    const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: preview.ticket })
    const file = join(f.root, preview.target.slice(2)), toml = file.endsWith('.toml')
    const before = read(file)
    writeFileSync(file, toml ? '# mine\n[mine]\na = 1\n\n' + before : rewrites[harnessId]!(before))
    const [pattern, old] = older[harnessId]!
    expect(read(file).replaceAll('\t', '  ')).toContain(old)
    expect(await restart(f)).toMatchObject({ changed: false, updateFailed: false })
    const next = read(file)
    expect(next).not.toContain(old)
    expect(next).toMatch(pattern)
    if (toml) expect(next).toMatch(/^# mine\n\[mine\]\na = 1\n/)
    if (harnessId === 'copilot-byok') expect(next).toMatch(/"Mine"[^]*chat\.lm\.secret\.-5d8adf3a/)
    expect(await f.command({ kind: 'gatewayCheck', clientId })).toEqual({ ok: true })
    expect((await f.command({ kind: 'gatewayDisconnect', clientId })).ok).toBe(true)
    if (toml) expect(read(file).trim()).toBe('# mine\n[mine]\na = 1')
    else if (harnessId === 'copilot-byok') expect(JSON.parse(read(file))).toEqual([{ name: 'Mine', vendor: 'ollama', apiKey: JSON.parse(before)[0].apiKey }])
  } finally { await f.close() }
})

// The commands of these tools changed. A start file from the last public release has no digest in its receipt.
it.each([['opencode', 'sf-opencode'], ['hermes', 'sf-hermes'], ['mistral-vibe', 'sf-mistral-vibe'], ['zeroclaw', 'sf-zeroclaw']])(
  'brings the start file of %s from the last release up to date', async (harnessId, name) => {
    version.old = false
    const f = await ownerFixture()
    try {
      const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: (await f.command({ ...codex, harnessId, wire: 'openai-chat' })).ticket })
      const path = join(f.root, 'gateway', name), current = read(path), receipt = join(f.root, 'gateway/connection-' + clientId + '.json')
      const { mainDigest, createdDigest, extraDigest, extra, ...legacy } = JSON.parse(read(receipt))
      writeFileSync(path, oldStart(harnessId!, current))
      writeFileSync(receipt, JSON.stringify({ ...legacy, extra }))
      const connection = await restart(f)
      expect(connection).toMatchObject({ changed: false, updateFailed: false })
      expect(connection.launch).toBe("'" + path + "'")
      expect(read(path)).toBe(current)
      expect(runs(path)).toBe(true)
      expect(await f.command({ kind: 'gatewayCheck', clientId })).toEqual({ ok: true })
      expect((await f.command({ kind: 'gatewayDisconnect', clientId })).ok).toBe(true)
      expect(existsSync(path)).toBe(false)
    } finally { await f.close() }
  })

// Before 0.9.0 these tools were not told the window and the output limit of the model. Each pattern takes out what is new.
const untold: [string, RegExp?, string?][] = [
  ['opencode', /,\n *"limit": \{[^}]*\}/], ['pi', /,\n *"contextWindow": \d+,\n *"maxTokens": \d+/], ['oh-my-pi', /\n *(?:contextWindow|maxTokens): \d+/g],
  ['hermes', /:\n *context_length: \d+/, ': {}'], ['continue', /\n *defaultCompletionOptions:(?:\n *(?:contextLength|maxTokens): \d+)+/],
  ['qwen-code', /,\n *"samplingParams": \{[^}]*\}/], ['codebuddy', /\n *"maxOutputTokens": \d+,/], ['kimi-cli', /\nmax_output_size = \d+/],
  ['codex-cli'], ['claude-code'], ['codewhale'], ['copilot-cli'],
]
const newLines = /^(?:export (?:CLAUDE_CODE_(?:MAX|DISABLE_1M_CONTEXT)|KIMI_MODEL_MAX|HERMES_MAX|CODEWHALE_MAX|COPILOT_PROVIDER_MAX_PROMPT)(?:_|=).*|model_context_window = .*)\n/gm
function oldStart(id: string, script: string) {
  const old = previousLaunch(script).replace(/^p=\$PATH:;.*\n/m, '').replace(newLines, '')
  // A command without any setting of its own had no second look at the token either.
  return id === 'hermes' || id === 'codewhale' ? old.replace(/^export SMART_FLASH_\w+="\$\{.*\n/m, '') : old
}
it.each(untold)('tells %s the window and the limit of the model after an update from the last release', async (harnessId, added, without = '') => {
  version.old = false
  const f = await ownerFixture()
  try {
    const wire = (Object.keys(wireOf) as (keyof typeof wireOf)[]).find(k => wireOf[k] === getHarness(harnessId)!.wires[0])!
    const preview = await f.command({ ...codex, harnessId, wire }), { clientId } = await f.command({ kind: 'gatewayConnect', ticket: preview.ticket })
    const receipt = join(f.root, 'gateway/connection-' + clientId + '.json')
    const { mainDigest, createdDigest, extraDigest, ...legacy } = JSON.parse(read(receipt))
    expect(legacy.contextWindow).toBeGreaterThan(0)
    const main = preview.target && join(f.root, preview.target.slice(2)), current = main && read(main)
    if (main && added) {
      expect(current).toMatch(added)
      // Old Hermes profiles had neither a context_length nor a request-level output cap.
      const old = current.replace(added, without)
      writeFileSync(main, harnessId === 'hermes' ? old.replace(/\n +extra_body:\n +max_tokens: \d+/, '') : old)
    }
    const start = legacy.extra && (harnessId === 'codex-cli' ? join(f.root, '.codex/smart-flash.config.toml') : join(f.root, 'gateway', legacy.extra))
    const script = start && read(start)
    writeFileSync(start, oldStart(harnessId, script))
    writeFileSync(receipt, JSON.stringify(legacy))
    expect(await restart(f)).toMatchObject({ changed: false, updateFailed: false })
    if (main) expect(read(main)).toBe(current)
    expect(read(start)).toBe(script)
    expect(await f.command({ kind: 'gatewayCheck', clientId })).toEqual({ ok: true })
    expect((await f.command({ kind: 'gatewayDisconnect', clientId })).ok).toBe(true)
    expect([main, start].filter(path => path && existsSync(path))).toEqual([])
  } finally { await f.close() }
})

it.each(['main', 'start'])('leaves an edited %s file of the last release alone', async kind => {
  version.old = false
  const f = await ownerFixture()
  try {
    const preview = await f.command({ ...codex, harnessId: 'hermes', wire: 'openai-chat' }), { clientId } = await f.command({ kind: 'gatewayConnect', ticket: preview.ticket })
    const receipt = join(f.root, 'gateway/connection-' + clientId + '.json'), file = kind === 'main' ? join(f.root, preview.target.slice(2)) : join(f.root, 'gateway/sf-hermes')
    const { mainDigest, createdDigest, extraDigest, ...legacy } = JSON.parse(read(receipt))
    const edited = kind === 'main' ? read(file).replace(/context_length: \d+/, 'context_length: 5000') : read(file) + '# mine\n'
    expect(edited).not.toBe(read(file))
    writeFileSync(file, edited)
    writeFileSync(receipt, JSON.stringify(legacy))
    expect((await restart(f)).changed).toBe(true)
    expect(read(file)).toBe(edited)
  } finally { await f.close() }
})

// These two had a script that relied on the settings of the user, where another model may come first. Now they get a file with only ours.
it.each(['ours', 'no digest', 'edited'].flatMap(kind => [['continue', kind], ['nanobot', kind]]))('gives %s a settings file of its own in place of its script (%s)', async (harnessId, kind) => {
  version.old = false
  const f = await ownerFixture()
  try {
    const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: (await f.command({ ...codex, harnessId, wire: 'openai-chat' })).ticket })
    const own = join(f.root, harnessId === 'continue' ? 'gateway/sf-continue.yaml' : '.nanobot/smart-flash.json')
    const script = join(f.root, 'gateway/sf-' + harnessId), receipt = join(f.root, 'gateway/connection-' + clientId + '.json')
    const current = read(own), { extraDigest, extraBytes, ...legacy } = JSON.parse(read(receipt))
    if (harnessId === 'continue') expect(current).toMatch(/^name: Smart Flash\n[^]*\nmodels:\n  - name: Smart Flash\n/)
    else expect(JSON.parse(current)).toMatchObject({ agents: { defaults: { modelPreset: 'smart_flash' } }, modelPresets: { smart_flash: { model } }, providers: { smart_flash: {} } })
    const { was } = launcher(join(f.root, 'gateway'), { homedir: f.root, env: {} }, false, getHarness(harnessId!)!,
      { port: legacy.port, model, wire: 'chat', tokenEnvVar: tokenVariable(harnessId!), lang: 'en' }).extra!
    const body = kind === 'no digest' ? oldStart(harnessId!, was!.body) : was!.body
    expect(body).toContain(harnessId === 'continue' ? 'exec cn --config ~/.continue/config.yaml' : 'exec nanobot agent')
    unlinkSync(own)
    writeFileSync(script, body + (kind === 'edited' ? '# mine\n' : ''), { mode: 0o700 })
    writeFileSync(receipt, JSON.stringify({ ...legacy, extra: 'sf-' + harnessId, ...(kind !== 'no digest' && written({ body })) }))
    const connection = await restart(f)
    expect(connection.changed).toBe(kind === 'edited')
    expect([own, script].map(path => existsSync(path))).toEqual(kind === 'edited' ? [false, true] : [true, false])
    if (kind === 'edited') return
    expect(connection.launch).toBe((harnessId === 'continue' ? 'cn' : 'nanobot agent --classic') + " --config '" + own + "'")
    expect(read(own)).toBe(current)
    expect(await f.command({ kind: 'gatewayCheck', clientId })).toEqual({ ok: true })
    expect((await f.command({ kind: 'gatewayDisconnect', clientId })).ok).toBe(true)
    expect(existsSync(own)).toBe(false)
  } finally { await f.close() }
})

it('gives nanobot a start file when it had none, but never replaces one that someone else made', async () => {
  version.old = false
  const f = await ownerFixture()
  try {
    const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: (await f.command({ ...codex, harnessId: 'nanobot', wire: 'openai-chat' })).ticket })
    const path = join(f.root, '.nanobot/smart-flash.json'), receipt = join(f.root, 'gateway/connection-' + clientId + '.json')
    const { extra, extraDigest, ...legacy } = JSON.parse(read(receipt))
    unlinkSync(path)
    writeFileSync(receipt, JSON.stringify(legacy))
    expect(await restart(f)).toMatchObject({ changed: false, updateFailed: false })
    expect(JSON.parse(read(receipt)).extra).toBe('~/.nanobot/smart-flash.json')
    writeFileSync(path, 'mine')
    writeFileSync(receipt, JSON.stringify(legacy))
    expect((await restart(f)).changed).toBe(true)
    expect(read(path)).toBe('mine')
  } finally { await f.close() }
})

it.each(removable)('recognizes the receipt after restart and cleans up %s', async harnessId => {
  version.old = false
  const f = await ownerFixture()
  try {
    const wire = (Object.keys(wireOf) as (keyof typeof wireOf)[]).find(k => wireOf[k] === getHarness(harnessId)!.wires[0])!
    const preview = await f.command({ ...codex, harnessId, wire })
    expect(preview).toMatchObject({ ok: true, action: 'created' })
    const made = await f.command({ kind: 'gatewayConnect', ticket: preview.ticket })
    expect(made.ok, made.error).toBe(true)
    const { clientId } = made
    const config = join(f.root, preview.target.slice(2)), original = read(config)
    const connection = await restart(f)
    expect(connection).toMatchObject({ changed: false, updateFailed: false })
    expect(connection.launch).not.toMatch(/dsh-smart-flash|node_modules/)
    expect(read(config)).toBe(original)
    expect(await f.command({ kind: 'gatewayCheck', clientId })).toEqual({ ok: true })
    expect((await f.command({ kind: 'gatewayDisconnect', clientId })).ok).toBe(true)
    expect(existsSync(config)).toBe(false)
  } finally { await f.close() }
})
