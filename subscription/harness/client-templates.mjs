import { renderHarnessPlan } from './templates/index.mjs'

export * from './templates/index.mjs'

/** Legacy callers consume a single text snippet, including Zed’s JSONC launch hint. */
export function renderHarnessConfig(clientId, options) {
  const { guide } = renderHarnessPlan(clientId, options)
  if (guide.clientId === 'zed') return '// ' + guide.steps.at(-1) + '\n' + guide.snippet
  return guide.snippet
}
