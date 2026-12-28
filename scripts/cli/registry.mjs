import * as templates from '../../subscription/harness/templates/index.mjs'
import { formatHarnessInitGuide } from '../../subscription/probe-format-i18n.mjs'
import { formats, requireOption, withWriteErrors } from './usage.mjs'

export async function registry(deps) {
  const source = deps.registry ?? (deps.listHarnesses ? deps : templates)
  function list(lang, category) {
    return source.listHarnesses({ lang, category }).filter(row => !category || row.category === category)
      .map(({ id, label, category, transport, wires, status }) => ({
        id, label, category, transport, wires, defaultWire: wires[0] ?? null,
        writeFormats: Object.hasOwn(formats, id) ? [formats[id]] : [], status: status ?? 'guide',
      }))
  }
  function get(id, lang) {
    const row = /^(?:[a-z][a-z0-9-]{0,63}|赫尔墨斯)$/i.test(id) && source.getHarness(id.toLowerCase(), lang)
    requireOption(row, 'harness')
    return row
  }
  async function plan(row, settings, requested = row.id) {
    if (deps.renderHarnessConfig) {
      const { lang, wire, ...options } = settings
      const snippet = deps.renderHarnessConfig(row.id, options)
      const launch = row.id === 'codex-cli' ? templates.renderCodexLaunch(options) : undefined
      return { guide: formatHarnessInitGuide(row.id, snippet, lang, launch) }
    }
    const render = deps.renderHarnessPlan ?? source.renderHarnessPlan ?? templates.renderHarnessPlan
    // Only a Bridge handoff depends on the alias. Every other recipe is keyed by the canonical ID.
    return withWriteErrors(() => render(row.transport === 'bridge-mcp' ? requested : row.id, { ...settings }))
  }
  return { list, get, plan }
}
