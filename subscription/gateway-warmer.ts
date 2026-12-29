import { createHash, randomUUID } from 'node:crypto'
import type { LiveKeepWarm } from './contracts.ts'
import { asObject } from './files.ts'
import { chatEvents } from './gateway-events.ts'
import type { GatewayLeases } from './gateway-leases.ts'
import type { GatewayBinding, GatewayRoutes } from './gateway-routes.ts'
import { encodeRequest, type GatewayTransport } from './gateway-transport.ts'
import type { GatewayTurn } from './harness/gateway-server.mjs'
import type { FinishReason, TurnMessage, Usage } from './harness/harness-port.js'
import type { Lines } from './lines.ts'
import { WARM_EVERY_MS } from './profiles/cache-life.ts'
import { isValidCredentialForKind } from './profiles/catalog-0615.mjs'
import { nearlyUsed } from './profiles/gateway-policy.ts'
import type { RequestTrace } from './run-log.ts'
import { waitFor } from './wait-for.ts'

/**
 * Keeps the cache of a chat in a connected tool while the person is away: the last request goes out again, asking for one token.
 *
 * What it costs, with one full reread as 1 (measured on OpenCode Go, docs/HOW-IT-WORKS.md): a ping is 1/50, and in 1 of 80 cases
 * it finds the cache gone after 30 minutes and pays the reread. Together 0.0325, so three pings 0.0975. Left alone, 7 of 8 caches
 * are gone after 2 hours and all after 3. Pings at 30, 60 and 90 minutes carry a chat to 3 hours (after 90 minutes without one
 * 2 of 18 were lost), and pay off if one person in nine comes back. A fourth only helps the few who come back later still.
 *
 * Each ping also reads about 270 tokens at the very end that never get into the cache. For all three together to stay below 15 %
 * of a reread, 0.0975 n + 822 <= 0.15 n, a chat needs 16,000 tokens.
 */
export const TOOL_WARM = { pings: 3, minTokens: 16_000, maxChats: 32, maxBytes: 64 * 1024 * 1024,
  /** A program goes on at once. Somebody who reads the answer first and then writes takes longer than this. */
  personMs: 10_000, retryMs: 4 * 60_000, timeoutMs: 60_000 }

type Stats = Pick<LiveKeepWarm, 'sessions' | 'warms' | 'lastWarmAt' | 'lastHit'>
  & { usage: NonNullable<LiveKeepWarm['usage']>; skipped: NonNullable<LiveKeepWarm['skipped']> }
type Why = keyof Stats['skipped']
export type ToolWarmth = Readonly<Stats>
export const noWarmth = (): Stats =>
  ({ sessions: 0, warms: 0, usage: { samples: 0, cacheSamples: 0, input: 0, cacheRead: 0, output: 0 }, skipped: {} })

export interface GatewayWarmerDeps {
  lines: Lines
  resolveCredential(ref: string): Promise<{ value?: unknown } | null | undefined>
  transport: GatewayTransport
  /** The switch of the user (includes shared OFF from another DSH instance). */
  on(): boolean
  /** Monotonic counter incremented on every shared OFF so brief OFF->ON clears prior chats. */
  offEpoch?(): number
  /** The gateway is running and still the one this belongs to. */
  ready(): boolean
  nextSeat(): string
  stats: Stats
  trace?(chat: string): RequestTrace | undefined
  onChange?(): void
  /** The account now holds this chat in its cache for a while. */
  onWarm?(turn: GatewayTurn, row: GatewayBinding, forMs: number): void
}

type Staged = { row: GatewayBinding; body: Buffer; sessionHeader?: string; bytes: number }
/** Only times, scope and a prefix digest, no text. */
type Known = { scope: string; named: boolean; ended: number; stopped: boolean; person: boolean; count: number; prefix: string }
type Chat = {
  row: GatewayBinding; body: Buffer | undefined; sessionHeader?: string
  turn: GatewayTurn; key: string; named: boolean; count: number; prefix: string
  every: number; bytes: number; since: number; touched: number; next: number; left: number
}

const msgDigest = ({ role, blocks }: TurnMessage) =>
  createHash('sha256').update(JSON.stringify([role, blocks.map(b => [b.kind, b.id, b.name, b.value])])).digest('base64url')
/** Full message-history prefix hash, independent of the tool schema. */
function prefixHash(messages: readonly TurnMessage[], count = messages.length): string {
  const h = createHash('sha256')
  for (let i = 0; i < count; i++) h.update(msgDigest(messages[i]!)).update('\0')
  return h.digest('base64url')
}

/** Something the user wrote, not the result of a tool. */
function asks({ messages }: GatewayTurn) {
  const since = messages.slice(messages.findLastIndex(m => m.role === 'assistant') + 1).flatMap(m => m.role === 'user' || m.role === 'tool' ? m.blocks : [])
  return since.some(b => b.kind === 'text') && !since.some(b => b.kind === 'result')
}

const maxSpan = (chat: Chat) => TOOL_WARM.pings * chat.every + TOOL_WARM.retryMs
const cutAt = (chat: Chat) => chat.since + maxSpan(chat)
const warmEvery = (route: string) => WARM_EVERY_MS[route]
const capMap = <K, V>(map: Map<K, V>, key: K, value: V, max = 512) => {
  map.delete(key)
  map.set(key, value)
  if (map.size > max) map.delete(map.keys().next().value!)
}

export function createGatewayWarmer(d: GatewayWarmerDeps, routes: GatewayRoutes, leases: GatewayLeases, generation: AbortSignal) {
  const known = new Map<string, Known>(), chats = new Map<string, Chat>(), busy = new Map<string, number>()
  const latestTurn = new Map<string, number>(), scopeEpoch = new Map<string, number>(), unnamedEpoch = new Map<string, number>()
  const stagedHooks = new Set<{ scope: string; release(): void }>()
  let running: { chat: Chat; stop(): void } | undefined, ticking = false, timer: ReturnType<typeof setTimeout> | undefined, armedAt = Infinity
  let waitingReals = 0, stagedBytes = 0, globalEpoch = 0, turnSeq = 0, seenOffEpoch = d.offEpoch?.() ?? 0
  const { stats } = d
  const changed = () => { stats.sessions = chats.size; d.onChange?.() }
  const isBusy = (key: string) => (busy.get(key) ?? 0) > 0
  const storedBytes = () => [...chats.values()].reduce((sum, c) => sum + c.bytes, 0)
  function skip(why: Why) { stats.skipped[why] = (stats.skipped[why] ?? 0) + 1; changed() }
  function drop(chat: Chat) {
    if (chats.get(chat.key) !== chat) return
    chats.delete(chat.key)
    chat.body = undefined
    if (running?.chat === chat) running.stop()
    changed()
  }
  function evictTo(maxStored: number, maxCount = TOOL_WARM.maxChats) {
    let total = storedBytes()
    for (const old of [...chats.values()]) {
      if (total <= maxStored && chats.size <= maxCount) break
      total -= old.bytes
      drop(old)
    }
  }
  function clear() {
    globalEpoch++
    running?.stop()
    clearTimeout(timer)
    for (const h of [...stagedHooks]) h.release()
    known.clear()
    latestTurn.clear()
    if (!chats.size) return
    for (const c of chats.values()) c.body = undefined
    chats.clear()
    changed()
  }
  /** Checks both the live switch (incl. local unsaved OFF) and the shared monotonic off-epoch. */
  function syncOff(): boolean {
    const next = d.offEpoch?.()
    if (next !== undefined && next < 0) { clear(); return false }
    if (next !== undefined && next !== seenOffEpoch) {
      seenOffEpoch = next
      clear()
    }
    if (!d.on()) { clear(); return false }
    return true
  }

  function arm() {
    clearTimeout(timer)
    armedAt = Infinity
    if (ticking || generation.aborted || !syncOff() || waitingReals > 0) return
    const at = Math.min(...[...chats.values()].filter(c => !isBusy(c.key)).map(c => c.next))
    if (at === Infinity) return
    armedAt = at
    timer = setTimeout(() => {
      armedAt = Infinity
      ticking = true
      void tick().finally(() => { ticking = false; arm() })
    }, Math.max(0, at - Date.now()))
    timer.unref()
  }
  async function tick() {
    for (;;) {
      if (generation.aborted || !d.ready() || waitingReals > 0) return
      if (!syncOff()) return
      const now = Date.now(), chat = [...chats.values()].filter(c => !isBusy(c.key) && c.next <= now).sort((a, b) => a.next - b.next)[0]
      if (!chat) return
      // Never extend warming past the 3-hour window from the last real answer.
      if (now > cutAt(chat)) { drop(chat); skip('idle'); continue }
      // The computer slept, or no ping got through. The cache is gone, and reading it all again is what this should save.
      if (now - chat.touched > 3 * chat.every) { drop(chat); skip('expired'); continue }
      chat.next = now + TOOL_WARM.retryMs
      await ping(chat)
    }
  }

  /** The same account under the same grant, if it may be used at this moment. */
  const find = ({ turn, row }: Chat) => routes.candidates(turn).find(r => r.account === row.account
    && r.generation === row.generation && r.target.model === row.target.model)

  async function ping(chat: Chat) {
    const controller = new AbortController(), stop = controller.signal, timeout = setTimeout(() => { controller.abort() }, TOOL_WARM.timeoutMs)
    const endAt = cutAt(chat)
    let lease: ReturnType<GatewayLeases['reserve']> | undefined, trace: RequestTrace | undefined, usage: Usage | undefined
    let state: Parameters<NonNullable<typeof lease>['finish']>[0] = 'unknown', yielded = false, why: Why = 'failed'
    const settle = (rests?: { ms: number; guess: boolean }) => { lease?.finish(state, usage, rests) }
    // Gives the seat back at once, before the provider has noticed anything.
    const run = running = { chat, stop() { yielded = true; state = 'cancelled'; controller.abort(); settle() } }
    generation.addEventListener('abort', run.stop, { once: true })
    const alive = () => !stop.aborted && !generation.aborted && syncOff() && d.ready() && waitingReals === 0
      && !isBusy(chat.key) && chats.get(chat.key) === chat && chat.body !== undefined && Date.now() <= endAt
    try {
      const { id } = chat.row.ep
      // Nobody has used the gateway for a while, so its accounts were not read either.
      await waitFor(d.lines.refreshGatewayMeter(id, chat.row.model, stop).catch(() => {}), { signal: stop })
      if (!alive()) return
      const row = find(chat)
      if (!row && !routes.holding()(chat.row)) { why = 'line'; return drop(chat) }
      if (!row || nearlyUsed(row.meter, Date.now())) { why = 'quota'; return }
      why = 'room'
      // Clamp lease deadline to the 94-min send window (+1 ms so an exact 94m00.000s send still admits).
      const deadline = Math.min(Date.now() + TOOL_WARM.timeoutMs, endAt + 1), turn = { ...chat.turn, requestId: randomUUID(), deadline }
      const seat = d.lines.tryGatewaySeat({ ids: new Set([id]), model: row.model, sessionId: d.nextSeat(), deadline, warm: true,
        occupant: { committed: false, preempt: run.stop } })
      if (!seat) return
      lease = leases.reserve(seat, row, turn)
      why = 'failed'
      trace = d.trace?.(chat.key)
      trace?.leased(seat)
      const key = await waitFor(d.resolveCredential(row.ref), { signal: stop }), apiKey = typeof key === 'symbol' ? undefined : key?.value
      if (!alive() || !isValidCredentialForKind(row.product.credentialKind, apiKey)) return
      const checkKey = row.mixed || row.product.overageConsent || row.product.requireFreshWindows || row.product.billingBoundary === 'requires-proof'
      const approved = () => !checkKey || routes.matchesCredential(row, apiKey)
      const admit = () => alive() && approved() && !nearlyUsed(find(chat)?.meter, Date.now()) && lease!.admit()
      if (!chat.body || !approved()) return
      // Reconstruct the exact encoded body (identical to the last real request except max_tokens: 1).
      const payload = JSON.parse(chat.body.toString('utf8')) as Record<string, unknown>
      const bytes = d.transport(payload, { ...row, apiKey, sessionHeader: chat.sessionHeader }, admit, stop)
      const iterator = bytes[Symbol.asyncIterator](), source = { [Symbol.asyncIterator]: () => ({ async next() {
        const chunk = await waitFor(iterator.next(), { signal: stop })
        if (typeof chunk === 'symbol') throw Error('STOPPED')
        return chunk
      } }) }
      try {
        for await (const event of chatEvents(source, 'chat', turn.requestId)) {
          if (event.kind === 'usage') usage = { ...usage, ...event.usage }
          if (event.kind === 'finish' && lease.sent && !yielded) state = 'ok'
        }
      } finally { void iterator.return?.().catch(() => {}) }
    } catch (error) {
      const info = asObject(error), delay = Number(info?.retryMs)
      if (!yielded && lease?.sent && (info?.refused || info?.status === 429)) {
        state = 'refused'
        const told = Number.isSafeInteger(delay) && delay > 0 ? delay : 0
        settle(info.status === 429 || info.quota ? { ms: told || 60_000, guess: !told } : undefined)
      }
    } finally {
      clearTimeout(timeout)
      generation.removeEventListener('abort', run.stop)
      controller.abort()
      running = undefined
      settle()
      if (yielded) why = 'yield'
      if (lease?.sent) finished(chat, state === 'ok', why, usage)
      else {
        if (Date.now() > endAt && chats.get(chat.key) === chat) { drop(chat); why = 'idle' }
        skip(why)
      }
      syncOff()
      const fullUsage = usage?.input !== undefined && usage.output !== undefined ? {
        inputTokens: usage.input, outputTokens: usage.output, cacheReadTokens: usage.cacheRead, cacheWriteTokens: usage.cacheWrite } : undefined
      trace?.finished({ state: lease?.sent ? state : 'unsent', usage: fullUsage })
    }
  }

  /** Once sent to the provider, a failed/cut/timed-out/yielded ping ends this snapshot instead of resending. */
  function finished(chat: Chat, ok: boolean, why: Why, usage?: Usage) {
    chat.left--
    const now = Date.now()
    const { input, output, cacheRead, cacheWrite = 0 } = usage ?? {}
    const all = input !== undefined ? input + (cacheRead ?? 0) + cacheWrite : undefined
    if (all !== undefined && output !== undefined) {
      const sum = stats.usage
      sum.samples++
      sum.input += all
      sum.output += output
      if (cacheRead !== undefined && all > 0) {
        sum.cacheSamples++
        sum.cacheRead += cacheRead
      }
    }
    if (!ok) {
      skip(why)
      drop(chat)
      return
    }
    chat.touched = now
    chat.next = now + chat.every
    stats.warms++
    stats.lastWarmAt = now
    const hit = cacheRead !== undefined && all !== undefined && all > 0 ? cacheRead / all : undefined
    stats.lastHit = hit
    // Require reliable hit data >= 50 %; missing or low cache hit stops warming this chat.
    const lost = hit === undefined || hit < 0.5
    if (!lost && chats.get(chat.key) === chat) d.onWarm?.(chat.turn, chat.row, 3 * chat.every)
    if (lost) skip('expired')
    if (lost || chat.left <= 0 || chat.next > cutAt(chat)) drop(chat)
    changed()
  }

  function compact(turn: GatewayTurn, key: string, named: boolean) {
    const scope = turn.session.scope
    if (named) {
      capMap(latestTurn, key, ++turnSeq)
      const old = chats.get(key)
      if (old) drop(old)
      return
    }
    const msgs = turn.messages
    const unnamedChats = [...chats.values()].filter(c => !c.named && c.row.scope === scope)
    const matched = unnamedChats.filter(c => c.count > 0 && msgs.length >= c.count && prefixHash(msgs, c.count) === c.prefix)
    const matchedKnown = [...known.entries()].filter(([, k]) => !k.named && k.scope === scope
      && k.count > 0 && msgs.length >= k.count && prefixHash(msgs, k.count) === k.prefix).map(([k]) => k)
    // Only do a targeted drop when a single warmed chat uniquely matches the full history prefix.
    if (matched.length === 1) {
      for (const k of new Set([matched[0]!.key, ...matchedKnown])) capMap(latestTurn, k, ++turnSeq)
      drop(matched[0]!)
      return
    }
    // Ambiguous, rewritten history, or only matched a non-warmed `known` entry -> clear all unnamed chats in this scope.
    unnamedEpoch.set(scope, (unnamedEpoch.get(scope) ?? 0) + 1)
    for (const c of unnamedChats) drop(c)
  }

  /** A tool asks something. Pause every warm ping until this request has a seat or finishes. */
  function begin(turn: GatewayTurn) {
    waitingReals++
    running?.stop()
    let waiting = true
    const seated = () => { if (!waiting) return; waiting = false; waitingReals--; arm() }
    const rewait = () => { if (!waiting) { waiting = true; waitingReals++ } running?.stop() }
    const noop = { seated, waiting: rewait, stage() {}, clearStaged() {}, answered() {}, end: seated }
    const { session, affinity, tools } = turn
    if (!syncOff()) return noop
    if (!affinity || session.background) return noop
    const named = affinity.kind === 'session-hint', key = named ? affinity.key : affinity.branch
    if (turn.purpose === 'compaction') { compact(turn, key, named); return noop }
    // Only verified interactive tools with tools attached can be kept warm.
    if (session.unattended || !tools.length) return noop

    const now = Date.now(), scope = session.scope, was = known.get(key)
    const msgCount = turn.messages.length, prefix = named || !msgCount ? '' : prefixHash(turn.messages, msgCount)
    // Without an id of its own, a chat is only the same one if its history prefix continues where the last answer ended.
    const same = was && (named || (was.count > 0 && msgCount > was.count && prefixHash(turn.messages, was.count) === was.prefix))
    const person = !!same && (was.person || (was.stopped && now - was.ended >= TOOL_WARM.personMs && asks(turn)))
    const myTurn = ++turnSeq, myGlobal = globalEpoch, myScope = scopeEpoch.get(scope) ?? 0
    const myUnnamed = named ? 0 : (unnamedEpoch.get(scope) ?? 0)
    capMap(latestTurn, key, myTurn)
    busy.set(key, (busy.get(key) ?? 0) + 1)
    const isCurrent = () => !generation.aborted && syncOff() && globalEpoch === myGlobal
      && (scopeEpoch.get(scope) ?? 0) === myScope && (named || (unnamedEpoch.get(scope) ?? 0) === myUnnamed)
      && latestTurn.get(key) === myTurn
    let staged: Staged | undefined, answer: { usage?: Usage; reason: FinishReason } | undefined
    const hook = { scope, release() {
      if (!staged) return
      stagedBytes -= staged.bytes
      staged = undefined
      stagedHooks.delete(hook)
    } }
    return {
      seated, waiting: rewait,
      stage(row: GatewayBinding, request: Record<string, unknown>, sessionHeader?: string) {
        hook.release()
        if (!person || !warmEvery(row.ep.route) || !isCurrent()) return
        const parts = encodeRequest({ ...request, max_tokens: 1 })
        const length = parts.reduce((sum, b) => sum + b.byteLength, 0)
        const bytes = length + 256
        if (bytes > TOOL_WARM.maxBytes) return
        if (storedBytes() + stagedBytes + bytes > TOOL_WARM.maxBytes) evictTo(Math.max(0, TOOL_WARM.maxBytes - stagedBytes - bytes))
        if (stagedBytes + bytes > TOOL_WARM.maxBytes) return
        // A short encoded part may pin a whole shared Buffer pool for the life of the chat.
        const body = Buffer.allocUnsafeSlow(length)
        let offset = 0
        for (const part of parts) offset += part.copy(body, offset)
        staged = { row, body, sessionHeader, bytes }
        stagedBytes += bytes
        stagedHooks.add(hook)
      },
      clearStaged: () => hook.release(),
      answered(usage: Usage | undefined, reason: FinishReason) { if (isCurrent()) answer = { usage, reason } },
      end() {
        seated()
        const leftBusy = (busy.get(key) ?? 1) - 1
        if (leftBusy > 0) busy.set(key, leftBusy)
        else busy.delete(key)
        const snapshot = staged
        hook.release()
        if (!isCurrent()) return arm()
        const ended = Date.now()
        if (!answer) {
          const held = chats.get(key)
          if (held && held.next < ended) held.next = ended + TOOL_WARM.retryMs
          return arm()
        }
        capMap(known, key, { scope, named, ended, stopped: answer.reason !== 'tool', person, count: msgCount, prefix })
        keep(key, named, msgCount, prefix, turn, snapshot, answer.usage, person, ended)
        arm()
      },
    }
  }

  function keep(key: string, named: boolean, count: number, prefix: string, turn: GatewayTurn, snapshot: Staged | undefined,
    usage: Usage | undefined, person: boolean, now: number) {
    const held = chats.get(key)
    if (held) drop(held)
    if (!person || !snapshot) return
    const every = warmEvery(snapshot.row.ep.route)
    const tokens = (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0)
    if (!every || tokens < TOOL_WARM.minTokens || snapshot.bytes > TOOL_WARM.maxBytes) return
    const { requestId, session, step, model, wire, deadline, affinity } = turn
    chats.set(key, { key, named, count, prefix, turn: { requestId, session, step, model, wire, deadline, affinity, messages: [], tools: [] },
      row: snapshot.row, body: snapshot.body, sessionHeader: snapshot.sessionHeader, bytes: snapshot.bytes,
      every, since: now, touched: now, next: now + every, left: TOOL_WARM.pings })
    evictTo(Math.max(0, TOOL_WARM.maxBytes - stagedBytes), TOOL_WARM.maxChats)
    changed()
  }

  /** Lets go of every chat whose tool was disconnected or whose account was switched off or given another key. */
  function sweep(only?: (row: GatewayBinding) => boolean) {
    if (!chats.size) return
    const holds = only ?? routes.holding()
    let dropped = false
    for (const chat of [...chats.values()]) if (!holds(chat.row)) { drop(chat); dropped = true }
    if (dropped || Date.now() > armedAt) arm()
  }
  function forget(clientId: string) {
    scopeEpoch.set(clientId, (scopeEpoch.get(clientId) ?? 0) + 1)
    for (const h of [...stagedHooks]) if (h.scope === clientId) h.release()
    for (const [k, v] of known) if (v.scope === clientId) { known.delete(k); latestTurn.delete(k) }
    sweep(row => row.scope !== clientId)
  }
  generation.addEventListener('abort', clear, { once: true })
  return { begin, sweep, clear, forget, syncSwitch() { syncOff() }, yield() { running?.stop() } }
}
export type GatewayWarmer = ReturnType<typeof createGatewayWarmer>

/** One figure for the panel, and next to it how much of it belongs to the tools. */
export function addWarmth(desktop: LiveKeepWarm, tools: ToolWarmth): LiveKeepWarm {
  const { sessions, warms, usage, skipped, lastWarmAt, lastHit } = tools
  if (!sessions && !warms && !usage.samples && !Object.keys(skipped).length) return desktop
  const later = (lastWarmAt ?? 0) > (desktop.lastWarmAt ?? 0), { lastHit: hit, ...rest } = desktop, newest = later ? lastHit : hit
  const sum = <T extends object>(a: T | undefined, b: T): T =>
    Object.fromEntries([...new Set([...Object.keys(a ?? {}), ...Object.keys(b)])].map(k =>
      [k, ((a as Record<string, number> | undefined)?.[k] ?? 0) + ((b as Record<string, number>)[k] ?? 0)])) as T
  return { ...rest, sessions: desktop.sessions + sessions, warms: desktop.warms + warms, ...(later && { lastWarmAt }),
    ...(newest !== undefined && { lastHit: newest }), ...((desktop.usage || warms || usage.samples) && { usage: sum(desktop.usage, usage) }),
    ...((desktop.skipped || Object.keys(skipped).length) && { skipped: sum(desktop.skipped, skipped) }),
    ...((sessions || warms) && { tools: { sessions, warms } }) }
}
