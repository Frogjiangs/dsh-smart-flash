import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { expectedIds } from './catalog.mjs'
import { home, run, secret, token } from './fixtures.mjs'

const script = fileURLToPath(new URL('../../../../../scripts/smart-flash-cli.mjs', import.meta.url))
const fake = { id: 'fixture', label: 'Fixture', category: 'cli', transport: 'http', wires: ['chat', 'responses'], shells: ['sh'] }
const source = {
  getHarness: id => ['fixture', 'alias'].includes(id) ? fake : undefined,
  listHarnesses: () => [fake],
  renderHarnessPlan(id, options) {
    return { guide: { text: 'guide', snippet: options.model, steps: [options.wire] }, internal: secret }
  },
}

export function registerCommands(test) {
  for (const lang of ['en', 'zh']) test('catalogue, filters, preview and help in ' + lang, async () => {
    const deps = { get env() { throw Error(secret) } }
    const list = (...args) => run(['init', '--list', '--lang', lang, '--json', ...args], deps)
    const { harnesses, text } = await list()
    assert.deepEqual(harnesses.map(row => row.id).sort(), [...expectedIds].sort())
    assert.ok(!text.includes('factory-droid'))
    assert.equal((await run(['init', 'factory-droid'], deps)).clientId, 'droid')
    const unknown = await run(['init', 'unknown-fixture', '--lang', lang], deps)
    assert.equal(unknown.error, 'harness')
    assert.ok(unknown.text.startsWith(lang === 'zh' ? '未知客户端' : 'Unknown client'))
    assert.ok(!unknown.text.includes('unknown-fixture'))
    const help = await run(['init', '--help', '--lang', lang], deps)
    assert.doesNotMatch(help.text, /含 Oh My Pi|including Oh My Pi/)
    assert.match(help.text, lang === 'zh' ? /支持 --write 的客户端：.*oh-my-pi.*nanocoder/ : /Clients that support --write: .*oh-my-pi.*nanocoder/)
    for (const row of harnesses) {
      assert.ok(help.text.includes(row.id))
      assert.deepEqual(Object.keys(row), ['id', 'label', 'category', 'transport', 'wires', 'defaultWire', 'writeFormats', 'status'])
      assert.equal(row.defaultWire, row.wires[0] ?? null)
      if (!row.writeFormats.length) assert.equal((await run(['init', row.id, '--write'], deps)).error, 'WRITE_UNSUPPORTED')
      const preview = await run(['init', row.id, '--lang', lang], deps)
      assert.equal(preview.clientId, row.id)
      assert.equal(preview.wire, row.defaultWire)
      assert.equal(preview.transport, row.transport)
      assert.ok(preview.steps.length > 0)
      assert.ok(!('patch' in preview))
    }
    for (const category of ['cli', 'ext', 'framework', 'ide', 'mcp']) {
      assert.deepEqual((await list('--category', category)).harnesses, harnesses.filter(row => row.category === category))
    }
  })

  test('bad options, duplicate flags, mixed modes, credentials and untrusted inputs fail before rendering', async () => {
    let calls = 0
    const deps = { renderHarnessPlan() { calls++; throw Error(secret) } }
    for (const args of [
      ['init', '--list', 'generic'], ['init', '--list', '--write'], ['init', '--list', '--port=1'],
      ['init', '--list', '--category=unknown'], ['init', '--list', '--list'], ['init', '--list', '--json', '--json'],
      ['init', '--category=cli'], ['init', 'zed', '--dry-run'], ['init', 'zed', '--write', '--help'],
      ['init', 'aider', '--opencode-version=2'], ['init', 'opencode', '--opencode-version=0'],
      ['doctor', '--list'], ['doctor', 'cursor', '--port=9'], ['doctor', 'generic', '--shell=sh'],
      ['doctor', '--write'], ['doctor', '--offline=false'], ['doctor', 'generic', 'opencode'], ['doctor', '--port=65536'],
      ['paths', '--offline'], ['serve', '--host=localhost'], ['probe', '--wire=messages'], ['init', 'aider', '--', 'z'],
      ...['--unknown', '--model=' + token, '--model=x/' + token, '--token-env=' + token, '--token-env=no-key',
        '--model=../bad', '--model=bad//model', '--model=C:/file', '--port=0', '--port=1e3', '--shell=cmd',
        '--lang=bad', '--port=', '--token=secret', '--config=/tmp/path', '--host=localhost', '--context-window=0',
        '--offline', '--wire=gemini', '--api-key=' + secret].map(arg => ['init', 'aider', arg]),
      ['init', 'roo-code', '--context-window=12'],
      ['init', 'zed', '--context-window=9007199254740992'], ['init', 'generic', '--port', '1', '--port=1'],
      ['init', 'generic', '--wire', 'chat', '--wire=responses'], ['init', 'cursor', '--wire=chat'],
    ]) assert.equal((await run(args, deps)).ok, false, args[0] + ' ' + args[1])
    assert.equal(calls, 0)
    assert.equal((await run(['init', 'aider', '--wire=gemini'])).error, 'UNSUPPORTED_WIRE')
  })

  test('registry aliases and injected renderers select supported wires and project only public guide fields', async () => {
    const deps = { registry: source }
    const result = await run(['init', 'alias', '--wire=responses', '--model=x/y:2', '--shell=sh'], deps)
    assert.equal(result.clientId, 'fixture')
    assert.deepEqual(result.steps, ['responses'])
    assert.equal(result.snippet, 'x/y:2')
    assert.equal((await run(['init', 'alias', '--shell=pwsh'], deps)).error, 'args')
    assert.equal((await run(['init', 'fixture', '--wire=gemini'], deps)).error, 'UNSUPPORTED_WIRE')
    deps.renderHarnessPlan = () => { throw Error(secret) }
    assert.equal((await run(['init', 'alias'], deps)).error, 'failed')
  })

  test('terminal guide prompts only for preview and closes on EOF or cancellation', async () => {
    async function choose(answers, args = [], input = true, output = true) {
      const stdin = new PassThrough(), stderr = new PassThrough()
      stdin.isTTY = input
      stderr.isTTY = output
      const result = run(['init', ...args], { registry: source, stdin, stderr })
      setImmediate(() => stdin.end(answers))
      const report = await result
      let prompts = ''
      // One read() returns everything on Node 24 and a single chunk on Node 26.
      for (let chunk; (chunk = stderr.read()) !== null;) prompts += chunk
      return { report, prompts }
    }
    const done = await choose('1\n1\n2\n')
    assert.equal(done.report.wire, 'responses')
    assert.match(done.prompts, /Choose a category[\s\S]*Choose a client[\s\S]*Choose a wire/)
    assert.ok(!done.report.write)
    for (const response of ['', '1\n', '1\n1\n0\n', '\x03']) assert.equal((await choose(response)).report.error, 'harness')
    for (const [args, input, output] of [[['--json'], true, true], [[], false, true], [[], true, false]]) {
      const { prompts, report } = await choose('1\n1\n2\n', args, input, output)
      assert.equal(report.error, 'harness')
      assert.equal(prompts, '')
    }
  })

  test('noninteractive CLI writes exactly one JSON document on each exit path', () => {
    for (const [args, code] of [[['init'], 1], [['init', '--list'], 0], [['init', 'aider', '--wire=gemini'], 1],
      [['doctor', 'cursor', '--offline'], 0], [['init', 'generic', '--model', token], 1]]) {
      const result = spawnSync(process.execPath, [script, ...args, '--json', '--lang=zh'], { encoding: 'utf8', windowsHide: true })
      assert.equal(result.status, code)
      assert.equal(result.stderr, '')
      assert.equal(result.stdout.trim().split('\n').length, 1)
      const record = JSON.parse(result.stdout)
      assert.equal(record.ok, code === 0)
      assert.equal(record.lang, 'zh')
      assert.ok(!result.stdout.includes(token))
    }
  })

  test('Zed window fallback, explicit context and separate scoped Codex selection', async () => {
    for (const window of [undefined, 8192]) {
      const r = await run(['init', 'zed', ...(window ? ['--context-window', String(window)] : [])])
      assert.ok(r.snippet.includes(String(window ?? 128000)))
    }
    const codex = await run(['init', 'codex-cli', '--model=test/model'])
    assert.match(codex.launch, /codex -c 'model_provider="smart_flash"' -m 'test\/model'/)
    assert.doesNotMatch(codex.snippet, /export |\$env:|codex -c/)
  })

  test('legacy OpenCode v1 is selectable, recognized by doctor and never mixed with v2', () => home(async deps => {
    const args = ['init', 'opencode', '--opencode-version=1']
    assert.ok(JSON.parse((await run(args, deps)).snippet).provider.smart_flash)
    assert.ok(JSON.parse((await run(['init', 'opencode'], deps)).snippet).providers.smart_flash)
    assert.equal((await run([...args, '--write'], deps)).ok, true)
    assert.equal((await run(['doctor', 'opencode', '--offline'], deps)).ok, true)
    assert.equal((await run(['init', 'opencode', '--write'], deps)).error, 'CONFIG_CONFLICT')
  }))
}
