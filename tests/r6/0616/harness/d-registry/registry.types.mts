import {
  getHarness, HARNESS_IDS, listHarnesses, renderHarnessConfig, renderHarnessPlan, renderCodexLaunch,
  type HarnessId, type HarnessConfig, type HarnessPatch, type DirectClientId, type DispatchClientId,
} from '../../../../../subscription/harness/client-templates.mjs'
import { formatHarnessInitGuide } from '../../../../../subscription/probe-format-i18n.mjs'

type Same<A, B> = [A, B] extends [B, A] ? true : false
const expected = [
  'claude-code', 'codex-cli', 'gemini-cli', 'opencode', 'crush', 'goose', 'aider', 'qwen-code', 'droid', 'pi',
  'openhands', 'plandex', 'mistral-vibe', 'hermes', 'oh-my-pi', 'kimi-cli', 'forgecode', 'letta-code', 'codebuddy',
  'iflow', 'junie-cli', 'command-code', 'mimo-code', 'grok-build', 'codewhale', 'nanocoder', 'cline', 'open-interpreter', 'deepagents', 'jcode',
  'openclaude', 'gajae-code', 'docker-agent', 'octofriend', 'mini-swe-agent', 'roo-code', 'zoo-code', 'kilo-code', 'continue', 'copilot-byok', 'jetbrains-ai', 'avante-nvim',
  'codecompanion-nvim', 'gptel', 'zed', 'void', 'trae', 't3-code', 'qoder', 'toad', 'warp', 'openclaw', 'generic', 'nanoclaw',
  'zeroclaw', 'cherry-studio', 'nanobot', 'picoclaw', 'ironclaw', 'nullclaw', 'qwenpaw', 'workbuddy', 'amp', 'augment', 'cursor', 'windsurf', 'kiro', 'antigravity',
  'copilot-cli', 'rovo-dev', 'amazon-q', 'claude-desktop',
] as const satisfies readonly HarnessId[]
export const allIds: Same<typeof expected[number], typeof HARNESS_IDS[number]> = true
export const categories: Same<HarnessId, DirectClientId | DispatchClientId | 't3-code' | 'qoder' | 'toad'> = true
export const config: HarnessConfig = { port: 8123, model: 'model', tokenEnv: 'CUSTOM', wire: 'responses', shell: 'pwsh' }
export const text: string = renderHarnessConfig('codex-cli', config)
export const commands: string[] = [
  renderHarnessConfig('cursor'), renderHarnessConfig('windsurf'), renderHarnessConfig('t3-code'),
  renderHarnessConfig('qoder-cli', { lang: 'zh' }), renderCodexLaunch(), renderCodexLaunch(config),
]
export const localized = formatHarnessInitGuide('codex-cli', text, 'zh', renderCodexLaunch(config))
export const patches: (HarnessPatch | undefined)[] = listHarnesses({ category: 'cli' })
  .map(row => renderHarnessPlan(row.id, { port: 8123, model: 'flash' }).patch)
export const native = renderHarnessPlan('pi-mono', { ...config, wire: 'gemini' })
export const byName: HarnessId = getHarness('赫尔墨斯').id
export const alias: HarnessId = getHarness('cherry').id

export function checkPatch(patch: HarnessPatch) {
  switch (patch.targetId) {
    case 'codex-cli': return patch.value.env_key
    case 'continue': return patch.value.apiKey
    case 'opencode': return patch.ownedPath === 'provider.smart_flash' ? patch.value.options.apiKey : patch.value.env[0]
    case 'hermes': return patch.value.key_env
    case 'oh-my-pi':
    case 'pi': return patch.value.apiKey
    case 'goose': case 'mistral-vibe': case 'junie-cli': case 'kilo-code': case 'command-code': case 'crush': case 'mimo-code':
    case 'kimi-cli': case 'grok-build': case 'codewhale': case 'qwen-code': case 'droid': case 'codebuddy':
    case 'nanocoder': case 'cline': case 'copilot-byok': case 'open-interpreter': case 'deepagents': case 'jcode':
    case 'gajae-code': case 'docker-agent': case 'octofriend': case 'mini-swe-agent': case 'nullclaw': return patch.ownedPath
    case 'zed': case 'openclaw': case 'nanobot': case 'zeroclaw': case 'aider': return patch.ownedPaths
    default: return patch satisfies never
  }
}

// @ts-expect-error direct recipes require settings
renderHarnessConfig('claude-code')
// @ts-expect-error aliases are excluded from the canonical ID union
export const duplicate: HarnessId = 'codex'
// @ts-expect-error no arbitrary shell commands
renderHarnessPlan('aider', { ...config, shell: 'bash' })
