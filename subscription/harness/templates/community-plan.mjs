import { COMMUNITY_WIRES, renderCommunity } from './community.mjs'
import { renderAgentLaunch } from './launchers.mjs'

/** Clients whose files the CLI can extend. The format is that of the file on disk. */
export const COMMUNITY_FORMATS = Object.freeze({
  goose: 'json', 'mistral-vibe': 'toml', 'junie-cli': 'json', 'kilo-code': 'json', 'command-code': 'json',
  crush: 'json', 'mimo-code': 'json', 'kimi-cli': 'toml', 'grok-build': 'toml', codewhale: 'toml',
  'qwen-code': 'json', droid: 'json', codebuddy: 'json', nanocoder: 'json',
  cline: 'json', 'copilot-byok': 'json', 'open-interpreter': 'toml', deepagents: 'toml', jcode: 'toml',
  'gajae-code': 'yaml', 'docker-agent': 'yaml', octofriend: 'json', 'mini-swe-agent': 'yaml', nullclaw: 'json',
})
const appended = ['qwen-code', 'droid', 'codebuddy', 'nanocoder', 'copilot-byok', 'octofriend']

export const isCommunity = id => Object.hasOwn(COMMUNITY_FORMATS, id)
const limited = ['kilo-code', 'mimo-code', 'droid', 'copilot-byok', 'copilot-cli']
/** Told since 0.9.0 / 0.9.2. The upgrade renders older files without it. */
const limitedLater = [
  'claude-code', 'opencode', 'pi', 'oh-my-pi', 'hermes', 'continue', 'qwen-code', 'codebuddy', 'kimi-cli', 'codewhale',
  'openclaude', 'gajae-code', 'docker-agent', 'mini-swe-agent',
]
/** Crush and Deep Agents Code send no limit over Chat. */
export const tookOutputLimit = (id, wire) => limited.includes(id) || (['crush', 'deepagents'].includes(id) && wire === 'messages')
export const takesOutputLimit = (id, wire) => limitedLater.includes(id) || tookOutputLimit(id, wire)
export const communityWires = id => id === 'grok-build' ? ['chat'] : COMMUNITY_WIRES[id]

// Checked against docs.grok.com and the user guide on 2026-12-27. Only Chat is offered.
function grok(options) {
  const { base, model, tokenEnv, contextWindow, lang } = options
  const fields = {
    model, base_url: base, name: 'Smart Flash', env_key: tokenEnv, api_backend: 'chat_completions', context_window: contextWindow,
  }
  return {
    snippet: ['[model.smart-flash]', ...Object.entries(fields).map(([key, v]) => key + ' = ' + JSON.stringify(v))].join('\n'),
    ownedPath: 'model.smart-flash', value: { 'model.smart-flash': fields },
    instructions: [lang === 'zh'
      ? '请用下方命令启动。它会检查 ' + tokenEnv + '，并仅为本次运行清除 XAI_API_KEY 和 GROK_CODE_XAI_API_KEY。'
      : 'Use the command below. It checks ' + tokenEnv + ' and clears XAI_API_KEY and GROK_CODE_XAI_API_KEY for this launch only.'],
    launch: renderAgentLaunch(options),
  }
}

/** Render one of these clients from normalized settings, or return undefined for any other ID. */
export function renderCommunityClient(options) {
  return options.id === 'grok-build' ? grok(options) : renderCommunity(options)
}

/** The recipe and the write boundary build the same intent, so a changed value or path is refused. */
export function communityIntent(id, { ownedPath, value }) {
  const format = COMMUNITY_FORMATS[id]
  const operation = ownedPath === '$file' ? 'create-file' : appended.includes(id) ? 'append-item'
    : format === 'toml' ? 'append-tables' : 'insert-provider'
  return { targetId: id, format, operation, ownedPath, value }
}
