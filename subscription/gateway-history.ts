import type { GatewayHistory, GatewayTurn } from './harness/gateway-server.mjs'
import type { Block, TurnMessage } from './harness/harness-port.js'
import { groupedName } from './harness/request-controls.mjs'

// A few screenshots alone pass 4 MB. The oldest answers go first.
const maxBytes = 32 * 1024 * 1024
type Entry = { clientId: string; model: string; key: string; session?: string; expires: number; data: string; bytes: number }
type Output = {
  type: string; id: string; namespace?: string; name: string; call_id: string; arguments: string
  content?: { text?: string; refusal?: string }[]
  summary?: { type: string; text: string }[]
}

function outputBlocks(output: Output[]): Block[] {
  const blocks: Block[] = []
  for (const item of output) {
    if (item.type === 'function_call') {
      blocks.push({ kind: 'call', name: groupedName(item.namespace, item.name), id: item.call_id, value: item.arguments, replayRef: item.id })
    } else if (item.type === 'message') {
      for (const part of item.content ?? []) {
        if (part.text !== undefined) blocks.push({ kind: 'text', value: part.text })
        if (part.refusal !== undefined) blocks.push({ kind: 'refusal', value: part.refusal })
      }
    } else if (item.type === 'reasoning' && item.summary) {
      blocks.push({ kind: 'reasoning', value: { summary: item.summary } })
    }
  }
  return blocks
}

/** Only this exact decoded turn can publish its selected binding after the HTTP response finishes. */
export function createGatewayHistory(valid?: (clientId: string, model: string, key: string) => boolean) {
  const entries = new Map<string, Entry>(), bindings = new WeakMap<GatewayTurn, { key: string; session?: string }>()
  let size = 0
  const remove = (id: string) => {
    size -= entries.get(id)?.bytes ?? 0
    entries.delete(id)
  }
  const find = (clientId: string, model: string, id: string) => {
    const entry = entries.get(id)
    if (!entry || entry.clientId !== clientId || entry.model !== model) return
    if (entry.expires <= Date.now() || (valid && !valid(clientId, model, entry.key))) { remove(id); return }
    return entry
  }
  const api: GatewayHistory = {
    resolve(clientId, model, id): TurnMessage[] | undefined {
      const entry = find(clientId, model, id)
      if (entry) return JSON.parse(entry.data)
    },
    remember(turn, response, instructionsIndex) {
      const { id, status, output } = response as { id: string; status: string; output: Output[] }
      const clientId = turn.session.scope, model = turn.model, bound = bindings.get(turn), key = bound?.key ?? '', session = bound?.session
      if (!id || status !== 'completed' || turn.controls?.store === false || !Array.isArray(output)
        || (valid && (!key || !valid(clientId, model, key)))) return
      const strip = instructionsIndex !== undefined && turn.messages[0]?.role === 'system'
      const messages = strip ? turn.messages.slice(1) : [...turn.messages]
      const blocks = outputBlocks(output)
      if (blocks.length) messages.push({ role: 'assistant', blocks })
      const data = JSON.stringify(messages), bytes = Buffer.byteLength(data) + Buffer.byteLength(key + (session ?? '') + id + clientId + model)
      if (bytes > maxBytes) return
      remove(id)
      while (entries.size >= 64 || size + bytes > maxBytes) remove(entries.keys().next().value!)
      size += bytes
      entries.set(id, { clientId, model, key, session, expires: Date.now() + 300_000, data, bytes })
    },
    drop(clientId) { for (const [id, entry] of entries) if (entry.clientId === clientId) remove(id) },
    clear() { entries.clear(); size = 0 },
  }
  return {
    ...api,
    bind: (turn: GatewayTurn, key: string, session?: string) =>
      bindings.set(turn, { key, session: session && /^[A-Za-z0-9_-]{43}$/.test(session) ? session : undefined }),
    previous: (turn: GatewayTurn, id: string) => {
      const entry = find(turn.session.scope, turn.model, id)
      return entry && { key: entry.key, session: entry.session }
    },
  }
}
