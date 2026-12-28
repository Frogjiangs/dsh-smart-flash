import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import { communityTarget } from '../../../scripts/cli/community-targets.mjs'

function context(platform, env = {}, root = platform === 'win32' ? 'C:\\Users\\fake' : '/users/fake') {
  const p = platform === 'win32' ? win32 : posix
  const absolute = value => {
    if (!p.isAbsolute(value)) throw new Error('CONFIG_UNSAFE')
    return p.resolve(value)
  }
  return { p, root, env, platform, absolute }
}
const at = (c, path) => c.p.join(c.root, ...path.split('/'))
const file = (id, c) => {
  const { directory, name } = communityTarget(id, c)
  return c.p.join(directory, name)
}

// [Linux, macOS, Windows]; one entry means the same place everywhere.
const defaults = {
  goose: ['.config/goose/custom_providers/smart_flash.json', undefined, 'AppData/Roaming/Block/goose/config/custom_providers/smart_flash.json'],
  'mistral-vibe': ['.vibe/config.d/smart-flash.toml'],
  'junie-cli': ['.junie/models/smart-flash.json'],
  'kilo-code': ['.config/kilo/kilo.json'],
  'command-code': ['.commandcode/providers.json'],
  crush: ['.config/crush/crush.json'],
  'mimo-code': ['.config/mimocode/mimocode.jsonc'],
  'kimi-cli': ['.kimi-code/config.toml'],
  codewhale: ['.codewhale/config.toml'],
  'qwen-code': ['.qwen/settings.json'],
  droid: ['.factory/settings.json'],
  codebuddy: ['.codebuddy/models.json'],
  nanocoder: ['.config/nanocoder/agents.config.json', 'Library/Preferences/nanocoder/agents.config.json', 'AppData/Roaming/nanocoder/agents.config.json'],
}
const overrides = {
  goose: ['GOOSE_PATH_ROOT'],
  'mistral-vibe': ['VIBE_HOME', 'VIBE_PROVIDERS', 'VIBE_MODELS'],
  'junie-cli': ['JUNIE_HOME'],
  'kilo-code': ['KILO_CONFIG', 'KILO_CONFIG_DIR', 'KILO_CONFIG_CONTENT'],
  crush: ['CRUSH_GLOBAL_CONFIG', 'CRUSH_GLOBAL_DATA'],
  'mimo-code': ['MIMOCODE_HOME', 'MIMOCODE_CONFIG_DIR', 'MIMOCODE_CONFIG', 'MIMOCODE_CONFIG_CONTENT'],
  'kimi-cli': ['KIMI_CODE_HOME'],
  codewhale: ['CODEWHALE_HOME', 'CODEWHALE_CONFIG_PATH', 'DEEPSEEK_CONFIG_PATH'],
  'qwen-code': ['QWEN_HOME'],
  codebuddy: ['CODEBUDDY_CONFIG_DIR'],
  nanocoder: ['NANOCODER_CONFIG_DIR', 'NANOCODER_PROVIDERS', 'NANOCODER_PROVIDERS_FILE'],
}

export function registerPaths(test) {
  test('community clients resolve to their default files on three systems', () => {
    for (const [i, platform] of ['linux', 'darwin', 'win32'].entries()) {
      for (const [id, paths] of Object.entries(defaults)) {
        const c = context(platform), result = communityTarget(id, c)
        assert.equal(file(id, c), at(c, paths[i] ?? paths[0]), id + ' ' + platform)
        assert.match(result.display, /^(?:~|%APPDATA%)\/.+\/$/)
        assert.ok(!result.display.includes('fake') && !result.display.includes('\\'))
        for (const other of [...result.competing ?? [], ...result.guardFiles ?? []]) {
          assert.ok(c.p.isAbsolute(other) && other !== file(id, c), other)
        }
      }
    }
  })

  test('base directory variables apply only where the client reads them', () => {
    for (const platform of ['linux', 'darwin', 'win32']) {
      const c = context(platform)
      c.env = { XDG_CONFIG_HOME: at(c, 'xdg'), APPDATA: at(c, 'roaming') }
      for (const [id, path] of Object.entries({
        'kilo-code': 'xdg/kilo/kilo.json', crush: 'xdg/crush/crush.json', 'mimo-code': 'xdg/mimocode/mimocode.jsonc',
        goose: platform === 'win32' ? 'roaming/Block/goose/config/custom_providers/smart_flash.json' : 'xdg/goose/custom_providers/smart_flash.json',
        nanocoder: { linux: 'xdg', darwin: 'Library/Preferences', win32: 'roaming' }[platform] + '/nanocoder/agents.config.json',
        'qwen-code': '.qwen/settings.json',
      })) assert.equal(file(id, c), at(c, path), id + ' ' + platform)
      assert.equal(communityTarget('crush', c).display, '$XDG_CONFIG_HOME/crush/')
      c.env = { XDG_CONFIG_HOME: 'relative' }
      assert.throws(() => communityTarget('crush', c), /CONFIG_UNSAFE/)
    }
    assert.throws(() => communityTarget('nanocoder', context('linux', { XDG_CONFIG_HOME: '' })), /CONFIG_CONFLICT/)
    assert.throws(() => communityTarget('nanocoder', context('win32', { APPDATA: '' })), /CONFIG_CONFLICT/)
    assert.ok(communityTarget('nanocoder', context('darwin', { XDG_CONFIG_HOME: '' })))
  })

  test('override variables and unknown clients are refused', () => {
    for (const platform of ['linux', 'darwin', 'win32']) {
      for (const [id, names] of Object.entries(overrides)) {
        for (const name of names) {
          const c = context(platform)
          c.env = { [name]: at(c, 'elsewhere') }
          assert.throws(() => communityTarget(id, c), /CONFIG_CONFLICT/, name)
          c.env = { [name]: '' }
          assert.ok(communityTarget(id, c), name)
        }
      }
      for (const id of ['command-code', 'codewhale']) {
        const c = context(platform)
        c.env = { HOME: at(c, 'elsewhere'), USERPROFILE: c.root }
        assert.throws(() => communityTarget(id, c), /CONFIG_CONFLICT/)
        c.env.HOME = c.root + c.p.sep
        assert.ok(communityTarget(id, c))
      }
      for (const id of ['', 'constructor', '__proto__', 'opencode', 'grok-build']) {
        assert.throws(() => communityTarget(id, context(platform)), /WRITE_UNSUPPORTED/)
      }
    }
    for (const [id, name, bad, good] of [
      ['junie-cli', 'JUNIE_MODEL_DEFAULT_LOCATIONS', 'false', 'true'], ['mimo-code', 'MIMOCODE_MIMO_ONLY', '1', 'false'],
    ]) {
      assert.throws(() => communityTarget(id, context('linux', { [name]: bad })), /CONFIG_CONFLICT/)
      assert.ok(communityTarget(id, context('linux', { [name]: good })))
    }
  })

  test('Crush guards the data file that overrides its settings', () => {
    const guard = c => communityTarget('crush', c).guardFiles
    const linux = context('linux'), windows = context('win32')
    assert.deepEqual(guard(linux), ['/users/fake/.local/share/crush/crush.json'])
    assert.deepEqual(guard(windows), ['C:\\Users\\fake\\AppData\\Local\\crush\\crush.json'])
    windows.env = { LOCALAPPDATA: 'D:\\local' }
    assert.deepEqual(guard(windows), ['D:\\local\\crush\\crush.json'])
    windows.env.XDG_DATA_HOME = 'D:\\data'
    assert.deepEqual(guard(windows), ['D:\\data\\crush\\crush.json'])
  })

  test('existing settings are offered as alternatives, competitors or guards without touching disk', () => {
    const root = mkdtempSync(join(tmpdir(), 'smart-flash-paths-'))
    try {
      const c = context(process.platform, {}, root)
      for (const id of Object.keys(defaults)) communityTarget(id, c)
      assert.deepEqual(readdirSync(root), [])
      for (const [id, path, field] of [
        ['kilo-code', '.config/kilo/kilo.jsonc', 'alternatives'],
        ['kilo-code', '.config/kilo/opencode.json', 'competing'],
        ['kilo-code', '.kilo/kilo.jsonc', 'guardFiles'],
        ['mimo-code', '.config/mimocode/config.json', 'alternatives'],
        ['mimo-code', '.mimocode/mimocode.json', 'guardFiles'],
        ['crush', '.config/crush/crushrc', 'competing'],
        ['mistral-vibe', '.vibe/config.toml', 'guardFiles'],
        ['codewhale', '.deepseek/config.toml', 'guardFiles'],
        ['droid', '.factory/settings.local.json', 'guardFiles'],
      ]) {
        const existing = at(c, path)
        mkdirSync(join(existing, '..'), { recursive: true })
        writeFileSync(existing, '{}')
        const result = communityTarget(id, c)
        const found = Object.fromEntries(['alternatives', 'competing', 'guardFiles'].map(key => [key,
          (result[key] ?? []).map(value => key === 'alternatives' ? join(result.directory, value) : value).filter(existsSync)]))
        assert.deepEqual(found, { alternatives: [], competing: [], guardFiles: [], [field]: [existing] }, path)
        rmSync(existing)
      }
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
}
