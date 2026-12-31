import assert from 'node:assert/strict'
import * as legacy from '../../../../../subscription/harness/client-templates.mjs'
import {
  HARNESS_IDS, HARNESS_ROWS, getHarness, isWrite30, listHarnesses, renderHarnessPlan,
} from '../../../../../subscription/harness/templates/index.mjs'
import { PROBE_I18N, formatHarnessInitGuide } from '../../../../../subscription/probe-format-i18n.mjs'

const categories = {
  cli: 'claude-code codex-cli gemini-cli opencode crush goose aider qwen-code droid pi openhands plandex mistral-vibe ' +
    'hermes oh-my-pi kimi-cli forgecode letta-code codebuddy iflow junie-cli command-code mimo-code grok-build codewhale nanocoder ' +
    'copilot-cli cline open-interpreter deepagents jcode openclaude gajae-code docker-agent octofriend mini-swe-agent',
  ext: 'roo-code zoo-code kilo-code continue copilot-byok jetbrains-ai avante-nvim codecompanion-nvim gptel',
  ide: 'zed void trae t3-code qoder toad warp',
  framework: 'openclaw generic nanoclaw zeroclaw cherry-studio nanobot picoclaw ironclaw nullclaw qwenpaw workbuddy',
  mcp: 'amp augment cursor windsurf kiro antigravity rovo-dev amazon-q claude-desktop',
}

const aliases = {
  nanobot: 'hkuds-nanobot', 'copilot-cli': 'github-copilot-cli', cline: 'cline-cli', 'open-interpreter': 'interpreter', deepagents: 'dcode deepagents-code',
  'claude-code': 'claude', 'codex-cli': 'codex', 'gemini-cli': 'gemini', crush: 'charm-crush', goose: 'block-goose',
  'qwen-code': 'qwen', droid: 'factory-droid', pi: 'pi-mono pi-coding-agent', 'mistral-vibe': 'vibe',
  hermes: 'hermes-agent nous-hermes 赫尔墨斯', 'oh-my-pi': 'omp', 'kimi-cli': 'kimi kimi-code', forgecode: 'forge',
  'letta-code': 'letta', codebuddy: 'codebuddy-cli', iflow: 'iflow-cli', 'junie-cli': 'junie', 'roo-code': 'roo', 'zoo-code': 'zoo zoocode', 'kilo-code': 'kilo',
  'copilot-byok': 'vscode-copilot copilot vscode', 'jetbrains-ai': 'jetbrains', 'avante-nvim': 'avante mcphub-nvim neovim nvim',
  'codecompanion-nvim': 'codecompanion', gptel: 'emacs-gptel', void: 'void-editor', 't3-code': 't3',
  qoder: 'qoder-cli qoder-ide', toad: 'toad-acp', warp: 'warp-ai warp-terminal', 'cherry-studio': 'cherrystudio cherry', amp: 'sourcegraph-amp',
  augment: 'auggie augment-cli augment-code', kiro: 'kiro-cli', antigravity: 'agy antigravity-ide antigravity-cli antigravity-app', 'rovo-dev': 'rovodev atlassian-rovo', 'amazon-q': 'q-cli amazon-q-cli',
  openclaude: 'open-claude', 'gajae-code': 'gjc gajae', 'docker-agent': 'cagent', octofriend: 'octo', 'mini-swe-agent': 'mini mswea',
  ironclaw: 'near-ironclaw', qwenpaw: 'copaw',
}

const wires = ['chat', 'responses', 'messages', 'gemini']
const expected = {
  c: 'aider cline jcode plandex mistral-vibe kimi-cli forgecode letta-code codebuddy iflow jetbrains-ai void warp zeroclaw nanobot picoclaw grok-build nanocoder openhands workbuddy',
  cr: 'junie-cli command-code open-interpreter', m: 'claude-code nullclaw', r: 'codex-cli', g: 'gemini-cli',
  cm: 'crush goose deepagents roo-code zoo-code kilo-code continue trae avante-nvim codecompanion-nvim gptel mimo-code nanoclaw ironclaw',
  crm: 'opencode hermes zed droid copilot-byok codewhale copilot-cli openclaude docker-agent octofriend mini-swe-agent qwenpaw', cmg: 'qwen-code cherry-studio',
  crmg: 'pi oh-my-pi openclaw generic gajae-code',
  '': 't3-code qoder toad ' + categories.mcp,
}
const fixtures = {
  c: 'hermes kimi-cli cline openclaw nanobot zeroclaw continue copilot-byok',
  cm: 'pi oh-my-pi roo-code kilo-code avante-nvim codecompanion-nvim',
  crm: 'opencode', r: 'codex-cli', m: 'claude-code', g: 'gemini-cli',
}
// Open Interpreter prefers Responses; OpenClaude prefers Messages.
const first = { 'open-interpreter': 'responses', openclaude: 'messages' }
const options = { port: 19001, model: 'flash-1214', tokenEnv: 'CUSTOM_TOKEN' }
const cjk = /[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/u
const writable = ['opencode', 'codex-cli', 'continue', 'pi', 'oh-my-pi', 'hermes', 'goose', 'mistral-vibe', 'junie-cli', 'kilo-code',
  'command-code', 'crush', 'mimo-code', 'kimi-cli', 'grok-build', 'codewhale', 'qwen-code', 'droid', 'codebuddy', 'nanocoder',
  'zed', 'openclaw', 'nanobot', 'zeroclaw', 'aider', 'cline', 'copilot-byok', 'open-interpreter', 'deepagents', 'jcode',
  'gajae-code', 'docker-agent', 'octofriend', 'mini-swe-agent', 'nullclaw']

export function registerRegistry(test) {
  test('72 unique, immutable rows in stable category order', () => {
    assert.equal(new Set(HARNESS_IDS).size, 72)
    assert.deepEqual(HARNESS_ROWS.filter(row => row.retired).map(row => row.id), ['plandex', 'iflow', 'roo-code', 'void'])
    assert.deepEqual(HARNESS_IDS, Object.values(categories).join(' ').split(' '))
    assert.equal(HARNESS_IDS, legacy.HARNESS_IDS)
    assert.equal(HARNESS_ROWS, listHarnesses())
    assert.ok(Object.isFrozen(HARNESS_ROWS) && Object.isFrozen(HARNESS_IDS))
    assert.deepEqual(Object.keys(PROBE_I18N.en), Object.keys(PROBE_I18N.zh))
    assert.doesNotMatch(JSON.stringify(PROBE_I18N.en), cjk)
    // Product and feature names stay in English.
    for (const [key, label] of Object.entries(PROBE_I18N.zh)) {
      // Keep the two distinct plan names searchable, only in their respective notices.
      const plan = key === 'overagePostpaid' ? '火山方舟 Agent Plan' : key === 'arkCodingUnconfirmed' ? '火山方舟 Coding Plan' : undefined
      if (plan) assert.ok(label.includes(plan), key)
      const text = plan ? label.replace(plan, '') : label
      assert.doesNotMatch(text.replace(/MiniMax M Plan|Kimi Code|Extra Usage|Use balance|Flash 1214|Smart Flash|chutes\.ai\/account\/access\//g, ''), /[A-Za-z]/)
    }
    for (const [category, names] of Object.entries(categories)) {
      for (const lang of ['en', 'zh']) {
        const rows = listHarnesses({ category, lang })
        assert.deepEqual(rows.map(row => row.id), names.split(' '))
        for (const row of rows) {
          assert.equal(row.category, category)
          assert.equal(getHarness(row.id, lang), row)
          for (const item of [row, row.wires, row.shells, row.writeFormats, row.aliases, row.fixtureWires]) assert.ok(Object.isFrozen(item))
          if (lang === 'en') assert.doesNotMatch(JSON.stringify(row), cjk)
          else assert.match(row.note, cjk)
        }
      }
    }
  })

  test('all Bridge spellings resolve without alias rows or ambiguous keys', () => {
    const seen = new Set(HARNESS_IDS)
    for (const [id, names] of Object.entries(aliases)) {
      for (const alias of names.split(' ')) {
        assert.ok(!seen.has(alias))
        seen.add(alias)
        assert.equal(getHarness(alias), getHarness(id), alias)
        assert.equal(getHarness(' ' + alias.toUpperCase() + ' ').id, id)
        const plan = JSON.stringify(renderHarnessPlan(alias, options)), auggie = ['auggie', 'augment-cli'].includes(alias)
        if (id === 'augment') assert.equal(plan.includes('--client augment '), !auggie, alias)
        // Bridge has its own client for Auggie CLI. No other alias changes the plan.
        if (!auggie) assert.deepEqual(JSON.parse(plan), renderHarnessPlan(id, options))
      }
    }
    for (const row of HARNESS_ROWS) {
      for (const alias of row.aliases) assert.ok(aliases[row.id].split(' ').includes(alias))
    }
    assert.equal(getHarness('unknown'), undefined)
    assert.throws(() => renderHarnessPlan('unknown', options), /Unknown harness/)
  })

  for (const [letters, group] of Object.entries(expected)) {
    for (const id of group.split(' ')) {
      test(id + ' supports exactly its advertised wires, localized steps and credential references', () => {
        const row = getHarness(id)
        const supported = wires.filter(wire => letters.includes(wire[0]))
        assert.deepEqual([...row.wires].sort(), [...supported].sort())
        assert.equal(row.defaultWire, first[id] ?? supported[0] ?? null)
        assert.equal(row.wires[0] ?? null, row.defaultWire)
        const tested = Object.entries(fixtures).find(([, ids]) => ids.split(' ').includes(id))?.[0] ?? ''
        assert.deepEqual(row.fixtureWires, wires.filter(w => tested.includes(w[0])))
        assert.equal(row.status, tested ? 'fixture' : 'guide')
        for (const wire of [...wires, 'unknown'].filter(w => !supported.includes(w))) {
          assert.throws(() => renderHarnessPlan(id, { ...options, wire }), { code: 'UNSUPPORTED_WIRE' })
        }
        const secret = 'sk-fixture-do-not-print'
        for (const wire of supported.length ? supported : [undefined]) {
          const guides = []
          for (const lang of ['en', 'zh']) {
            const plan = renderHarnessPlan(id, { ...options, lang, wire, token: secret, get env() { assert.fail() } })
            const { guide, patch } = plan
            guides.push(guide)
            assert.equal(guide.clientId, id)
            assert.equal(guide.lang, lang)
            assert.equal(guide.transport, row.transport)
            assert.equal(guide.wire, wire ?? null)
            assert.equal(guide.status, wire && tested.includes(wire[0]) ? 'fixture' : 'guide')
            assert.equal(guide.text, guide.lines.join('\n'))
            assert.ok(guide.snippet && guide.text.includes(guide.snippet))
            assert.ok(!JSON.stringify(plan).includes(secret))
            if (lang === 'en') assert.doesNotMatch(JSON.stringify(plan), cjk)
            else assert.match(guide.text, cjk)
            assert.equal(Boolean(patch), writable.includes(id))
            assert.deepEqual(row.writeFormats, patch ? [patch.format] : [])
            if (patch) assert.deepEqual(Object.keys(patch), ['targetId', 'format', 'operation', 'ownedPath', ...(isWrite30(id) ? ['ownedPaths'] : []), 'value'])
            if (wire) {
              assert.match(guide.text, /127\.0\.0\.1:19001/)
              assert.match(guide.text, /CUSTOM_TOKEN/)
              // Letta Code asks for the model after it has connected.
              if (id !== 'letta-code') assert.match(guide.text, /flash-1214/)
              assert.doesNotMatch(guide.text, /0\.0\.0\.0|localhost|v1\/v1|\?key=/)
            } else {
              assert.match(guide.snippet, /Harness Bridge MCP/)
              assert.match(guide.snippet, /stdio/)
              assert.doesNotMatch(guide.text, /https?:\/\/|TOKEN|Bearer|\btoken\b|19001|flash-1214|令牌|\/sse/i)
              assert.equal(row.transport, row.category === 'mcp' ? 'bridge-mcp' : 'acp')
            }
          }
          assert.equal(guides[0].steps.length, guides[1].steps.length)
        }
        assert.equal(renderHarnessPlan(id, options).guide.wire, row.defaultWire)
      })
    }
  }

  test('legacy setup and formatter overloads keep dispatch, ACP and launch separate', () => {
    for (const id of ['cursor', 'windsurf', 't3-code']) {
      assert.match(legacy.renderHarnessConfig(id), /Bridge MCP/)
      assert.deepEqual(legacy.renderHarnessConfig(id), legacy.renderHarnessConfig(id, options))
    }
    const acp = formatHarnessInitGuide('t3-code', 'snippet')
    assert.equal(acp.mode, 'direct')
    assert.equal(acp.transport, 'acp')
    assert.match(acp.steps.join(' '), /ACP/)
    assert.doesNotMatch(acp.steps.join(' '), /gateway/i)
    const guide = formatHarnessInitGuide('codex-cli', 'TOML', 'zh-CN', 'codex')
    assert.match(guide.text, /配置片段：\nTOML\n启动命令：\ncodex/)
    assert.equal(formatHarnessInitGuide('cursor', '').mode, 'bridge-mcp')
  })

  test('rejects invalid settings without echoing their values', () => {
    for (const bad of ['', 'A'.repeat(43), 'x;id', 'a\nb', 'foo-bar', 42]) {
      assert.throws(() => legacy.renderCodexLaunch({ tokenEnvVar: bad }))
      assert.throws(() => renderHarnessPlan('aider', { ...options, tokenEnv: bad }))
    }
    for (const [key, values] of Object.entries({
      model: ['', 'x\ny', 'x;echo', 'a'.repeat(43), 'x'.repeat(129)], port: [0, 65536, 1.5, '19001'],
      contextWindow: [-1, 0, 2.5], shell: ['bash', 'sh;id', ''],
    })) for (const value of values) assert.throws(() => renderHarnessPlan('aider', { ...options, [key]: value }))
    assert.throws(() => renderHarnessPlan('generic', { ...options, wire: 'gemini', model: 'models/flash' }))
    assert.throws(() => renderHarnessPlan('openclaw', { ...options, shell: 'pwsh' }))
    assert.throws(() => renderHarnessPlan('opencode', { ...options, opencodeVersion: 3 }))
    assert.throws(() => renderHarnessPlan('opencode', { ...options, opencodeVersion: 1, wire: 'messages' }), { code: 'UNSUPPORTED_WIRE' })
  })
}
