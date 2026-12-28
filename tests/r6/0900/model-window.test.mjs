// A model has a context window and an output limit. The coding tools are told both, and a refusal for length reads like one they know.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { configTarget } from '../../../scripts/cli/config-targets.mjs'
import { parseToml, parseYaml } from '../../../scripts/cli/config-blocks.mjs'
import { DEFAULT_MODEL as model, formats } from '../../../scripts/cli/usage.mjs'
import { chatEvents } from '../../../subscription/gateway-events.ts'
import { refusal } from '../../../subscription/gateway-refusal.ts'
import { createGatewayTransport } from '../../../subscription/gateway-transport.ts'
import { cleanErrorCode } from '../../../subscription/gateway-telemetry.mjs'
import { createFullGatewayOptions, createGateway } from '../../../subscription/harness/gateway-server.mjs'
import * as gemini from '../../../subscription/harness/gemini-generate.mjs'
import { checkModelControls } from '../../../subscription/harness/model-controls.mjs'
import { createResponsesStreamEncoder, decodeResponsesRequest } from '../../../subscription/harness/openai-responses.mjs'
import { getHarness, listHarnesses, renderHarnessPlan, takesContextWindow, takesOutputLimit } from '../../../subscription/harness/templates/index.mjs'
import { panelLaunch, renderCodexLaunch, renderCopilotLaunch } from '../../../subscription/harness/templates/launchers.mjs'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { home, run } from '../0616/harness/e-cli/fixtures.mjs'

const window = 131072, output = 16384, env = 'SMART_FLASH_TOKEN'
const plan = (id, extra) => renderHarnessPlan(id, { port: 18432, model, tokenEnv: env, wire: getHarness(id).defaultWire, ...extra })
const script = (id, extra, windows = false) => {
  const { command, script: text } = panelLaunch(id, plan(id, { ...(getHarness(id).shells.length && { shell: 'sh' }), ...extra }).guide, model, env, windows)
  return text ?? command
}
const entry = v => v.models[model], first = v => v.models[0]

// Where each tool keeps the two numbers in its file.
const files = {
  opencode: v => [entry(v).limit?.context, entry(v).limit?.output], pi: v => [first(v).contextWindow, first(v).maxTokens],
  'oh-my-pi': v => [first(v).contextWindow, first(v).maxTokens], hermes: v => [entry(v).context_length],
  continue: v => [v.defaultCompletionOptions?.contextLength, v.defaultCompletionOptions?.maxTokens],
  'qwen-code': v => [v.generationConfig.contextWindowSize, v.generationConfig.samplingParams?.max_tokens],
  codebuddy: v => [v.maxInputTokens, v.maxOutputTokens],
  'kimi-cli': v => [v['models.smart-flash'].max_context_size, v['models.smart-flash'].max_output_size],
  'mimo-code': v => [entry(v).limit?.context, entry(v).limit?.output],
}
// What the start file sets for one run.
const starts = {
  'claude-code': ['CLAUDE_CODE_MAX_CONTEXT_TOKENS', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS'],
  'copilot-cli': ['COPILOT_PROVIDER_MAX_PROMPT_TOKENS', 'COPILOT_PROVIDER_MAX_OUTPUT_TOKENS'],
  'kimi-cli': ['KIMI_MODEL_MAX_CONTEXT_SIZE', 'KIMI_MODEL_MAX_OUTPUT_SIZE'],
  hermes: [undefined, 'HERMES_MAX_TOKENS'], codewhale: [undefined, 'CODEWHALE_MAX_OUTPUT_TOKENS'],
}

test('every tool with a place for them gets the real window and output limit', () => {
  for (const [id, read] of Object.entries(files)) {
    const got = read(plan(id, { contextWindow: window, maxOutputTokens: output }).patch.value)
    assert.deepEqual(got, [window, output].slice(0, got.length), id)
  }
  for (const [id, [size, limit]] of Object.entries(starts)) for (const windows of [false, true]) {
    const text = script(id, { contextWindow: window, maxOutputTokens: output }, windows)
    const value = name => new RegExp((windows ? 'set "' : 'export ') + name + "='?(\\d+)").exec(text)?.[1]
    // Copilot CLI counts only what goes in.
    if (size) assert.equal(value(size), String(id === 'copilot-cli' ? window - output : window), id)
    assert.equal(value(limit), String(output), id)
  }
  assert.match(plan('codex-cli', { contextWindow: window }).guide.launch, / -c model_context_window=131072$/m)
  // The option exists for exactly these tools, and each of them changes with the number.
  const changes = (id, one, two) => assert.notEqual(JSON.stringify(plan(id, one)), JSON.stringify(plan(id, two)), id + ' ' + one.wire)
  for (const { id, wires } of listHarnesses()) {
    // Aider keeps a short summary of its own and has no place for the window.
    if (takesContextWindow(id) && id !== 'aider') changes(id, { contextWindow: window }, { contextWindow: 64000 })
    for (const wire of wires) if (takesOutputLimit(id, wire)) changes(id, { wire, contextWindow: window, maxOutputTokens: 7777 }, { wire, contextWindow: window, maxOutputTokens: 6666 })
  }
})

test('direct launch renderers reject invalid window values before printing a command', () => {
  for (const render of [renderCodexLaunch, renderCopilotLaunch]) for (const knownWindow of ['8192 extra', 0, -1, 3.5]) {
    assert.throws(() => render({ knownWindow }), RangeError)
  }
})

test('a renderer cannot change the requested limits or credential variable in place', () => home(async deps => {
  const result = await run(['init', 'pi', '--write', '--dry-run', '--context-window', '80000'], {
    ...deps, renderHarnessPlan(id, settings) {
      settings.contextWindow = 1234
      settings.tokenEnv = 'OTHER_TOKEN'
      return renderHarnessPlan(id, settings)
    },
  })
  assert.equal(result.ok, false)
}))

test('init help lists the clients with an output setting and the two Messages-only exceptions', async () => {
  for (const lang of ['en', 'zh']) {
    const { text } = await run(['init', '--help', '--lang', lang], {})
    const list = text.split('\n').find(line => line.includes('--max-output-tokens') && line.includes('claude-code'))
    assert.ok(list)
    assert.match(list, /crush.*deepagents.*messages/i)
    for (const { id, wires } of listHarnesses()) if (wires.some(w => takesOutputLimit(id, w))) assert.ok(list.includes(id), id)
  }
})

test('a number nobody reported is not made up', () => {
  for (const id of ['opencode', 'pi', 'oh-my-pi', 'hermes', 'continue']) {
    const got = files[id](plan(id).patch.value)
    assert.deepEqual(got, got.map(() => undefined), id)
  }
  assert.doesNotMatch(script('claude-code'), /MAX_CONTEXT|MAX_OUTPUT/)
  assert.doesNotMatch(script('copilot-cli'), /MAX_PROMPT|MAX_OUTPUT/)
  assert.doesNotMatch(plan('codex-cli').guide.launch, /model_context_window/)
  assert.deepEqual(files['mimo-code'](plan('mimo-code').patch.value), [undefined, undefined])
  // With only the window known MiMo Code would otherwise send up to 1M.
  assert.deepEqual(files['mimo-code'](plan('mimo-code', { contextWindow: window }).patch.value), [window, 8192])
  // A limit above what these ask for by themselves would only take room from the conversation.
  const high = { contextWindow: 1_000_000, maxOutputTokens: 384_000 }
  assert.doesNotMatch(script('claude-code', high) + script('hermes', high) + script('codewhale', high), /MAX_OUTPUT|HERMES_MAX/)
  assert.equal(files['qwen-code'](plan('qwen-code', high).patch.value)[1], undefined)
})

test('the numbers are written, repeat as a no-op and pass doctor', async () => {
  const parse = { json: JSON.parse, yaml: text => parseYaml(text).root, toml: text => parseToml(text).root }
  for (const id of Object.keys(files)) for (const wire of getHarness(id).wires) await home(async own => {
    const args = ['init', id, '--write', '--wire', wire, '--context-window', String(window), '--max-output-tokens', String(output)]
    const made = await run(args, own)
    assert.equal(made.write?.status, 'created', id + ' ' + made.error)
    const text = readFileSync(configTarget(id, own).file, 'utf8')
    assert.match(JSON.stringify(parse[formats[id]](text)), /131072/, id)
    assert.equal((await run(args, own)).write.status, 'unchanged', id)
    const { ok, checks } = await run(['doctor', id, '--offline', '--wire', wire], own)
    assert.ok(ok, id + ' ' + JSON.stringify(checks))
    assert.equal((await run(['remove', id], own)).ok, true, id)
  })
})

const words = [
  "This model's maximum context length is 131072 tokens. However, your messages resulted in 140211 tokens. Please reduce the length of the messages.",
  'Invalid request: Your request exceeded model token limit: 262144 (requested: 270001)',
  'invalid params, context window exceeds limit (2013)', '{"error":{"code":"1261","message":"Prompt exceeds max length"}}',
  'prompt too long; exceeded max context length by 1200 tokens', '{"error":{"code":"context_length_exceeded"}}',
  "The input (140211 tokens) is longer than the model's context length (131072 tokens).", 'prompt is too long: 205000 tokens > 200000 maximum',
  'The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).', '{"message":"\\u8f93\\u5165\\u8d85\\u957f"}', '输入内容超过模型上下文长度限制',
  "'max_tokens' is too large: 100000. This model's maximum context length is 131072 tokens and your request has 40000 input tokens.",
]
const others = ['', 'Unsupported parameter: tool_choice', 'max_tokens is too large: 500000. This model supports at most 131072 completion tokens',
  'max_tokens exceeds the maximum number of tokens (65536)', 'Invalid JSON in input[3].content', 'temperature must be between 0 and 2', 'The image is too large']

test('the Responses stream never repeats an error message from the engine', () => {
  const encoder = createResponsesStreamEncoder({ model })
  const frames = encoder.push({ kind: 'error', code: 'context_length_exceeded', message: 'private text' }).join('')
  assert.doesNotMatch(frames, /private text/)
  assert.match(frames, /Your input exceeds the context window/)
})

test('a field name, a quoted request or an output limit is not a context overflow', () => {
  for (const text of ['Tool name exceeds maximum length of 64', 'messages[0].name exceeds max length', 'Unsupported parameter: context_window',
    'Invalid context length setting', 'max_tokens must be less than the context length',
    'Input exceeds maximum number of images', '输入图片超过 5 张', 'Message name is too long', 'Unknown context_size',
    '{"error":{"message":"Bad format"},"input":"Prompt is too long"}', '{"error":{"message":"unsupported","param":"context_length"}}']) {
    assert.equal(refusal(400, text).code, 'UNSUPPORTED_PARAMETER', text)
  }
})

test('a refusal keeps only the pair of token counts, never other numbers in the message or envelope', () => {
  const other = { request_id: 152433, prompt: 'private 149123', error: { code: '1261', message: 'Prompt exceeds max length' } }
  assert.doesNotMatch(JSON.stringify(refusal(400, JSON.stringify(other))), /152433|149123|1261|private/)
  other.error.message = 'prompt is too long: 141234 tokens > 131072 maximum. Account 150005'
  assert.deepEqual(refusal(400, JSON.stringify(other)).sizes, [141234, 131072])
})

test('only a refusal for length is one', () => {
  for (const text of words) for (const status of [400, 422]) assert.equal(refusal(status, text).code, 'CONTEXT_TOO_LONG', text)
  for (const text of others) assert.equal(refusal(400, text).code, 'UNSUPPORTED_PARAMETER', text)
  assert.equal(refusal(413).code, 'CONTEXT_TOO_LONG')
  // The text itself may hold a prompt or a key.
  const error = refusal(400, 'prompt is too long: 205,000 tokens > 200000 maximum. request sk-abcdef-1234567 id 1767814588123 secret-words')
  assert.deepEqual({ ...error, message: error.message }, { refused: true, status: 400, code: 'CONTEXT_TOO_LONG', sizes: [205000, 200000], message: 'UPSTREAM_REFUSED' })
  assert.equal(cleanErrorCode('CONTEXT_TOO_LONG', 400), 'REQUEST_TOO_LARGE')
})

test('the transport reads the reason of a refusal, and a stream may refuse too', async () => {
  const product = getCatalogProfile('go'), target = { ref: 'opencode-go', model: product.supportedModelIds[0], baseURL: product.exactBases[0] }, binding = { product, apiKey: 'offline-key', target }
  const ask = async (statusCode, parts) => {
    const response = Object.assign((async function* () { yield* parts.map(p => Buffer.from(p)) })(), { statusCode, headers: {}, destroy() {} })
    const stream = createGatewayTransport({ resolve: async () => [{ address: '8.8.8.8', family: 4 }], send: async () => response })
    try { for await (const _ of stream({ model: target.model }, binding, () => true, new AbortController().signal)) { /* nothing */ } } catch (error) { return error }
  }
  assert.equal((await ask(400, ['prompt is ', 'too long'])).code, 'CONTEXT_TOO_LONG')
  assert.equal((await ask(422, ['no such field'])).code, 'UNSUPPORTED_PARAMETER')
  assert.equal((await ask(400, [' '.repeat(16384) + 'prompt is too long'])).code, 'UNSUPPORTED_PARAMETER')
  assert.equal((await ask(413, [])).status, 400)
  const events = async function* (text) { yield Buffer.from('data: ' + text + '\n\n') }
  const drain = async text => { for await (const _ of chatEvents(events(text), 'chat', 'r')) { /* nothing */ } }
  await assert.rejects(drain('{"error":{"message":"context window exceeds limit (2013)"}}'), { code: 'CONTEXT_TOO_LONG', refused: true })
  await assert.rejects(drain('{"error":{"message":"busy"}}'), { message: 'INVALID_UPSTREAM_STREAM' })
})

// Checked with the real programs on 2026-12-28. Claude Code, OpenCode, Pi, Oh My Pi, Hermes, Cline, Copilot CLI, Qwen Code and CodeBuddy
// shorten the chat and go on after these words. Codex names the reason and needs its code.
test('each wire refuses a chat that is too long in the words of its own service', async t => {
  let text = words[0]
  const engine = { async *run() { yield { kind: 'start', id: 'x' }; throw refusal(400, text) } }
  const rows = [{ id: 'small', contextWindow: window, capabilities: { wires: ['chat', 'responses', 'messages', 'gemini'] } }, { id: 'unknown', capabilities: { wires: ['chat', 'messages'] } }]
  const base = createFullGatewayOptions()
  const gateway = await createGateway(engine, createFullGatewayOptions({ ...base.codecs, gemini }, { listModels: () => rows }))
  t.after(() => gateway.close())
  const token = gateway.issueToken('claude-code'), other = gateway.issueToken('pi')
  let n = 0
  const post = async (path, body, bearer = token) => {
    const res = await fetch('http://127.0.0.1:' + gateway.port + path, { method: 'POST', headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return [res.status, (await res.json()).error]
  }
  const messages = () => [{ role: 'user', content: 'hi ' + ++n }], type = 'invalid_request_error', code = 'context_length_exceeded'
  const long = 'prompt is too long: 140211 tokens > 131072 maximum'
  for (const stream of [false, true]) {
    assert.deepEqual(await post('/v1/chat/completions', { model: 'small', messages: messages(), stream }), [400, { type, code, message: words[0], param: 'messages' }])
    assert.deepEqual(await post('/v1/responses', { model: 'small', input: 'hi ' + ++n, stream }), [400, { type, code, param: 'input',
      message: 'Your input exceeds the context window of this model. Please adjust your input and try again.' }])
    assert.deepEqual(await post('/v1/messages', { model: 'small', max_tokens: 9, messages: messages(), stream }), [400, { type, code, message: long, param: 'messages' }])
    assert.deepEqual(await post('/v1beta/models/small:' + (stream ? 'streamGenerateContent?alt=sse' : 'generateContent'), { contents: [{ role: 'user', parts: [{ text: 'hi ' + ++n }] }] }),
      [400, { code: 400, status: 'INVALID_ARGUMENT', message: 'The input token count (140211) exceeds the maximum number of tokens allowed (131072).' }])
  }
  // A provider that names no numbers.
  text = '{"request_id":152433,"error":{"code":"1261","message":"Prompt exceeds max length. Account 149123"}}'
  assert.equal((await post('/v1/messages', { model: 'unknown', max_tokens: 9, messages: messages() }))[1].message, 'prompt is too long')
  assert.equal((await post('/v1/messages', { model: 'small', max_tokens: 9, messages: messages() }))[1].message, 'prompt is too long')
  text = 'Prompt exceeds max length'
  assert.equal((await post('/v1/messages', { model: 'unknown', max_tokens: 9, messages: messages() }))[1].message, 'prompt is too long')
  assert.equal((await post('/v1/chat/completions', { model: 'small', messages: messages() }))[1].message, "This model's maximum context length is 131072 tokens. Please reduce the length of the messages.")
  // The very same chat again is not one that got shorter. MiMo Code would repeat it without end.
  const same = { model: 'small', messages: [{ role: 'user', content: 'same' }] }
  assert.equal((await post('/v1/chat/completions', same))[1].code, code)
  assert.equal((await post('/v1/chat/completions', same, other))[1].code, code)
  assert.deepEqual((await post('/v1/chat/completions', same)), [400, { type, code: 'CONTEXT_TOO_LONG', message: 'CONTEXT TOO LONG' }])
})

test('Codex can start with a model that cannot think', () => {
  const turn = reasoning => ({ ...decodeResponsesRequest({ model: 'm', input: 'hi', reasoning }), wire: 'responses' })
  const row = { id: 'm', capabilities: { reasoning: false } }
  assert.deepEqual(checkModelControls(turn({ summary: 'auto' }), row).turn.controls.reasoning, {})
  // Asking for a certain amount of thinking still fails.
  for (const reasoning of [{ effort: 'high', summary: 'auto' }, { summary: 'detailed' }]) assert.throws(() => checkModelControls(turn(reasoning), row), { code: 'UNSUPPORTED_REASONING' })
})
