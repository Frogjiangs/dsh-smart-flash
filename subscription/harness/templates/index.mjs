import { formatHarnessInitGuide, normalizeLang } from '../../probe-format-i18n.mjs'
import { getHarness } from './catalog.mjs'
import { settingsFor } from './providers.mjs'
import { renderCliAgent } from './cli-agents.mjs'
import { communityIntent, isCommunity, renderCommunityClient, takesOutputLimit as communityLimit, tookOutputLimit } from './community-plan.mjs'
import { isWrite30, renderWrite30Recipe, write30Intent, write30TakesOutputLimit } from './write30-recipes.mjs'
import { renderExtension } from './ide-extensions.mjs'
import { bridgeClient, renderIdeOrFramework, renderLocalHandoff } from './ides-and-frameworks.mjs'

export { HARNESS_IDS, HARNESS_ROWS, getHarness, listHarnesses } from './catalog.mjs'
export { COPILOT_CLEAR, renderCodexLaunch, renderCopilotLaunch } from './launchers.mjs'
export { isCommunity } from './community-plan.mjs'
export { isWrite30 } from './write30-recipes.mjs'
export const takesOutputLimit = (id, wire) => communityLimit(id, wire) || write30TakesOutputLimit(id, wire)
const windowed = ['claude-code', 'codex-cli', 'opencode', 'pi', 'oh-my-pi', 'hermes', 'continue', 'copilot-cli', 'plandex', 'openclaude']
const noWindow = ['docker-agent', 'mini-swe-agent', 'nullclaw']
/** Gemini CLI, OpenHands and non-windowed recipes have no setting for it. */
export const takesContextWindow = id => (isCommunity(id) && !noWindow.includes(id)) || isWrite30(id) || windowed.includes(id)
/** Which of the two numbers a release before 0.9.0 wrote. MiMo Code got both or none. */
export const formerLimits = (id, wire, output) => ({
  window: ((isCommunity(id) && !noWindow.includes(id)) || isWrite30(id)) && (id !== 'mimo-code' || !!output),
  output: tookOutputLimit(id, wire) || write30TakesOutputLimit(id, wire),
})

function recipe(row, settings, requested) {
  if (row.transport !== 'http') return renderLocalHandoff({ ...settings, id: bridgeClient(row.id, requested) })
  if (isCommunity(row.id)) return renderCommunityClient(settings)
  if (row.category === 'cli') return renderCliAgent(settings)
  if (row.category === 'ext') return renderExtension(settings)
  return renderIdeOrFramework(settings)
}

// All paths here are logical keys. The CLI alone chooses files and applies changes.
function intent(row, { ownedPath, value }) {
  if (isCommunity(row.id)) return communityIntent(row.id, { ownedPath, value })
  const targetId = row.id
  const operation = targetId === 'continue' ? 'append-model'
    : targetId === 'codex-cli' ? 'append-table' : 'insert-provider'
  return { targetId, format: row.patch, operation, ownedPath, value }
}

/** Render from caller-supplied public settings only. Never resolve the named credential. */
export function renderHarnessPlan(id, options = {}) {
  const lang = normalizeLang(options.lang)
  const row = getHarness(id, lang)
  if (!row) throw new RangeError(lang === 'zh' ? '未知客户端。' : 'Unknown harness')
  const settings = settingsFor(row, {
    lang, shell: options.shell, port: options.port, model: options.model, wire: options.wire,
    tokenEnv: options.tokenEnv, tokenEnvVar: options.tokenEnvVar, opencodeVersion: options.opencodeVersion,
    maxContextTokens: options.maxContextTokens, contextWindow: options.contextWindow,
    maxOutputTokens: options.maxOutputTokens, images: options.images,
  })
  // settingsFor checks the port but does not return it.
  const result = isWrite30(row.id) ? renderWrite30Recipe(row.id, { ...settings, port: options.port }) : recipe(row, settings, id)
  const formatted = formatHarnessInitGuide(row.id, result.snippet, lang, result.launch, result.instructions)
  const status = row.fixtureWires.includes(settings.wire) ? 'fixture' : 'guide'
  const guide = Object.freeze({ ...formatted, wire: settings.wire, status, ...(result.beside && { beside: result.beside }) })
  if (!row.patch) return { guide }
  return { guide, patch: isWrite30(row.id) ? write30Intent(row.id, result) : intent(row, result) }
}
