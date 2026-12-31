/** From 0.4 on, DSH drops the oldest messages from a summary request that would not fit the declared window, whole, and then
 * replaces them with that summary (`dsh-compaction-basic` region.ts, oldestToOmit). The model never sees them again; they stay
 * in the session log. This reads that log and DSH's own token meter to say so, before and after. It changes nothing. */
import { LIVE_CONTEXT_WINDOW } from './channels-helpers.ts'
import { COMPACTION_PRESET_CAPS, type LiveCompaction, type LiveLeftOut, type LiveView } from './contracts.ts'

/** What DSH cuts a tool result to before it drops messages: 2,048 characters. */
const CUT_RESULT_TOKENS = 520
const NOTE_TOKENS = 17
/** After so many failed attempts in a row DSH stops compacting this chat, and then drops nothing. An attempt that does not get
 * the chat below the limit counts too. One request that does not fit is enough. Reopening the chat starts the count again. */
const GIVES_UP = 3
/** The note goes away once the text was sent again, or after this many further messages. */
const SAID_FOR = 3

type Block = { type: string; text?: string }
type Event = { seq: number; type: string; data: {
  source?: { kind?: string; compactionId?: unknown; sourceCommandId?: unknown }; content?: readonly Block[]; omittedSeqs?: readonly number[]; shadowedTokenCount?: number
  sourceCommandId?: unknown; error?: string; header?: { config?: { provider?: string; model?: string } }
  usage?: { inputTokens?: number; outputTokens?: number }; message?: { content?: readonly Block[] }
} }
type Session = { readonly seq: number; eventAt(seq: number): Event | undefined; requestHeader(): { tools?: readonly unknown[] } | undefined }
export type Meter = { measure(session: never): { totalTokens: number; surfaceTokens: number; nodes: readonly { seq: number; tokens: number; heuristicTokens: number }[] } }
type Lost = { messages: number; chars: number; tokens: number; after: number }
type Kept = { upTo: number; tokens: number; failed: number; inStep?: boolean; model?: string; omitted?: readonly number[]; replaced?: number; lost?: Lost; next?: { key: string; value: Omit<Lost, 'after'> | undefined } }

const textOf = (e: Event | undefined) => (e?.data.content ?? []).map(b => b.type === 'text' ? b.text ?? '' : '').join('\n')
const typed = (e: Event | undefined) => e?.type === 'user/message' && e.data.source?.kind === 'user'
const checkpoint = (e: Event | undefined) => e?.type === 'user/message' && e.data.source?.compactionId !== undefined

export function createLeftOut(meter: () => Meter | undefined) {
  const known = new WeakMap<object, Kept>()

  /** Follow the log from where the last look ended. */
  function catchUp(session: Session, k: Kept, trigger: number): void {
    for (; k.upTo < session.seq; k.upTo++) {
      const e = session.eventAt(k.upTo)
      if (!e) continue
      if (e.type === 'assistant/message' && e.data.usage) k.tokens = (e.data.usage.inputTokens ?? 0) + (e.data.usage.outputTokens ?? 0)
      else if (e.type === 'compaction/summary') { k.omitted = e.data.omittedSeqs; k.replaced = e.data.shadowedTokenCount }
      // Inside a step it is the rescue of a request that was too long, which DSH does not count.
      else if (e.type === 'step/start' || e.type === 'step/end') k.inStep = e.type === 'step/start'
      else if (e.type === 'compaction/end' && e.data.error && !k.inStep) k.failed = e.data.error.includes('summarization input of about') ? GIVES_UP : k.failed + 1
      else if (e.type === 'session/end-seed') k.failed = 0
      else if (e.type === 'request/header') { const c = e.data.header?.config, model = `${c?.provider}/${c?.model}`; if (model !== k.model) { k.model = model; k.failed = 0 } }
      else if (checkpoint(e)) {
        const kept = textOf(e), gone = (k.omitted ?? []).map(seq => session.eventAt(seq)).filter(typed).map(textOf).filter(text => text && !kept.includes(text))
        if (gone.length) k.lost = { messages: gone.length, chars: gone.reduce((n, text) => n + text.length, 0), tokens: k.tokens, after: 0 }
        k.failed = !k.inStep && e.data.source?.sourceCommandId === undefined && k.tokens - (k.replaced ?? 0) + kept.length / 4 >= trigger ? k.failed + 1 : 0
        k.omitted = undefined
      } else if (typed(e) && k.lost && (++k.lost.after > SAID_FOR || textOf(e).length * 2 >= k.lost.chars)) k.lost = undefined
    }
  }

  /** What the next message would cost: DSH compacts before it sends, and drops what the summary request cannot hold. */
  function ahead(session: Session, c: LiveCompaction): Omit<Lost, 'after'> | undefined {
    const limit = c.summaryTokens, m = limit === undefined ? undefined : meter()?.measure(session as never)
    if (limit === undefined || !m || m.totalTokens < c.triggerTokens) return
    const all = m.nodes.map(n => ({ ...n, event: session.eventAt(n.seq) })), tools = session.requestHeader()?.tools
    const head = all[0]?.event?.type === 'system/message' ? all.shift()! : undefined
    const toolTokens = tools?.length ? Math.ceil(JSON.stringify(tools).length / 4) + 4 : 0, fixed = toolTokens + (head?.tokens ?? 0)
    const scale = Math.max(1, m.totalTokens / Math.max(1, toolTokens + m.surfaceTokens)), fits = (n: number) => Math.ceil(scale * (fixed + n)) <= limit
    // Messages without an answer yet stay as they are.
    all.length = all.findLastIndex(n => n.event?.type === 'tool/result' || (n.event?.type === 'assistant/message' && !!n.event.data.message?.content?.length)) + 1
    const cost = all.map(n => n.event?.type === 'tool/result' ? Math.min(n.tokens, CUT_RESULT_TOKENS) : n.tokens)
    if (fits(cost.reduce((a, b) => a + b, 0))) return
    const lead = checkpoint(all[0]?.event) ? 1 : 0
    let used = lead ? cost[0]! : NOTE_TOKENS, from: number | undefined
    for (let i = all.length - 1; i >= lead && fits(used += cost[i]!); i--) if (all[i]!.event?.type !== 'tool/result') from = i
    // Nothing may be dropped, or nothing would fit: DSH then gives up and keeps the conversation as it is.
    if (from === undefined || from === lead) return
    // The newest messages are also written into the checkpoint word for word, while they fit.
    let quote = Math.min(32_768, Math.floor(c.declaredWindow * 0.16)), quoted = all.length
    while (quoted > 0 && (quote -= all[quoted - 1]!.event?.type === 'tool/result' ? 0 : all[quoted - 1]!.heuristicTokens) >= 0) quoted--
    const gone = all.slice(lead, Math.min(from, quoted)).map(n => n.event).filter(typed).map(textOf).filter(Boolean)
    return gone.length ? { messages: gone.length, chars: gone.reduce((n, text) => n + text.length, 0), tokens: Math.ceil(scale * (toolTokens + m.surfaceTokens)) } : undefined
  }

  /** `view`: which accounts can answer now, and whether Auto may charge. Switching the small account off must not leave the chat to
   * an account that cannot answer, or to the official balance. */
  return (session: unknown, c: LiveCompaction, windows: ReadonlyMap<string, number> | undefined, view?: Pick<LiveView, 'endpoints' | 'autoMayBill'>): LiveLeftOut | undefined => {
    if (!session || c.summaryTokens === undefined) return
    try {
      const s = session as Session
      let k = known.get(s)
      if (!k) known.set(s, k = { upTo: 0, tokens: 0, failed: 0 })
      catchUp(s, k, c.triggerTokens)
      const key = `${s.seq}:${c.declaredWindow}:${c.triggerTokens}:${c.summaryTokens}`
      if (k.next?.key !== key) k.next = { key, value: k.failed < GIVES_UP ? ahead(s, c) : undefined }
      const what = k.next.value ?? k.lost
      if (!what) return
      // Which subscription windows would hold it all: with the same room for the summary as now.
      const room = c.declaredWindow - c.summaryTokens, holds = (w: number) => w - room >= what.tokens
      const serves = (id: string) => !view || view.endpoints.some(e => e.id === id && (e.state === 'ready' || e.state === 'full'))
      // One below 128k is never used and never lowers the declared window (compaction.ts lineWindowOf).
      const lines = [...windows ?? []].filter(([, w]) => w >= LIVE_CONTEXT_WINDOW), cap = COMPACTION_PRESET_CAPS[c.preset]
      const small = lines.filter(([, w]) => !holds(w)).map(([id]) => id), bigger = lines.some(([id, w]) => holds(w) && serves(id)), preset = bigger && cap !== undefined && !holds(cap)
      return { when: k.next.value ? 'next' : 'gone', messages: what.messages, chars: what.chars,
        ...bigger && small.length ? { small } : {}, ...preset ? { preset: true as const } : {}, ...view?.autoMayBill && bigger && (small.length || preset) ? { pays: true as const } : {} }
    } catch { return }
  }
}
