import { mapping, parseYaml } from '../scripts/cli/config-blocks.mjs'

const ours = ['', 'auto', 'main', 'custom:smart_flash']
const word = (v: unknown) => typeof v === 'string' ? v.trim() : ''
/** One place to send requests to, or a list of them. "main" and "auto" follow the model of the chat. An address wins over a name. */
const away = (v: unknown): boolean => typeof v === 'string' ? !ours.includes(word(v).toLowerCase())
  : Array.isArray(v) ? v.some(away)
  : mapping(v) && (!!word(v.base_url) || !ours.includes(word(v.provider).toLowerCase()) || away(v.fallback_chain))

/**
 * The user's own Hermes settings that send some requests to another service even when the chat runs on Smart Flash.
 * Only the names of the settings leave this function, never an address, a key or the name of the service.
 */
export function hermesElsewhere(text: string): string[] {
  const { auxiliary, ...root } = parseYaml(text, 'hermes').root
  const tasks = mapping(auxiliary) ? Object.keys(auxiliary).filter(task => /^\w{1,40}$/.test(task) && away(auxiliary[task])) : []
  return [...tasks.map(task => 'auxiliary.' + task), ...['fallback_providers', 'fallback_model', 'delegation'].filter(name => away(root[name]))]
}
