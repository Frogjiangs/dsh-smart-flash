/** Stable numeric provider IDs on disk. Never derive these from catalog order or user-supplied account names. */
const providers = [
  ['Other'],
  ['OpenCode Go', 'go', 'opencode-go'],
  ['Ollama Cloud', 'ollama', 'ollama-cloud'],
  ['DeepSeek', 'deepseek-api', 'deepseek-official', 'deepseek'],
  ['Command Code', 'command-code'],
  ['Synthetic', 'synthetic'],
  ['NanoGPT', 'nanogpt-subscription', 'nanogpt'],
  ['MiMo', 'mimo-cn-personal', 'mimo-ams', 'mimo-sgp', 'mimo'],
  ['MiniMax', 'minimax-m-plan-cn', 'minimax-m-plan-global', 'minimax'],
  ['Kimi', 'kimi-code-plan-cn', 'kimi-code-plan-global', 'kimi'],
  ['Qwen', 'qwen-token-plan', 'qwen-token-plan-cn', 'qwen-bailian-token-global', 'qwen-bailian-token-cn',
    'qwen-token-plan-individual', 'qwen-token-plan-individual-cn'],
  ['Volcengine Ark', 'volcengine-ark-coding'],
]
const ids = new Map(providers.flatMap(([, ...routes], id) => routes.map(route => [route, id] as const)))
export const providerId = (route: string, quota?: string) => ids.get(route) ?? ids.get(quota ?? '') ?? 0
export const providerName = (id: number) => providers[id]?.[0]

// DeepSeek Flash, USD per million tokens, off-peak only.
// https://api-docs.deepseek.com/quick_start/pricing/
export const FLASH_PRICE_ON = '2026-12-28'
export const FLASH_PRICE = { hit: 0.003, miss: 0.15, output: 0.60 } as const
