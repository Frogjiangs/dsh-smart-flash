import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { asObject } from './files.ts'
import type { GatewayTurn } from './harness/gateway-server.mjs'
import { imageAddressNote, imageNote, imageRefusedNote, imageStoredNote } from './harness/request-controls.mjs'
import { isPublicAddress } from './quota-adapters/http.mjs'

export type Picture = { readonly url: string; readonly detail?: string }
/** The address in two parts, so that a large picture is not copied to look at it. */
type Source = { head: string; data: string; detail?: string }

/** The provider opens this address itself. One of this computer or its network says nothing there, or reaches a machine it must not. */
function isPublicWeb(address: string) {
  try {
    const { protocol, username, password, hostname } = new URL(address), host = hostname.replace(/^\[|\]$|\.$/g, '')
    if (protocol !== 'https:' || username || password) return false
    return isIP(host) ? isPublicAddress(host) : host.includes('.') && !/\.(?:localhost|local|internal|intranet|lan|home|corp|home\.arpa)$/i.test(host)
  } catch { return false }
}

/** Each protocol writes a picture in its own way. The text says why one cannot go on. */
function sourceOf(value: unknown): Source | string {
  const part = asObject(value), source = asObject(part?.source) ?? asObject(part?.image_url) ?? part
  const mime = source?.media_type ?? source?.mimeType, detail = source?.detail
  const more = (detail === 'low' || detail === 'high' || detail === 'auto') && { detail }
  if (typeof source?.data === 'string' && typeof mime === 'string') {
    return /^image\//i.test(mime) ? { head: 'data:' + mime + ';base64,', data: source.data } : imageStoredNote
  }
  const url = typeof value === 'string' ? value : source?.url ?? source?.fileUri ?? part?.image_url
  // A file ID or a gs:// address opens only at the service that stored it.
  if (typeof url !== 'string' || !/^(?:data|https?|ftp):/i.test(url)) return imageStoredNote
  return /^data:image\//i.test(url) || isPublicWeb(url) ? { head: '', data: url, ...more } : imageAddressNote
}

/** The picture as Chat writes it, or the sentence in its place. */
export function pictureOf(value: unknown): Picture | string {
  const source = sourceOf(value)
  if (typeof source === 'string') return source
  const { head, data, ...more } = source
  return { url: head + data, ...more }
}

/** Every decoder keeps the type. An address alone does not make a picture: search results have one too. */
export const isPicture = (part: any) => ['image', 'image_url', 'input_image'].includes(part?.type)

function* all({ messages, wire }: GatewayTurn) {
  for (const { role, blocks } of messages) for (const { kind, value } of blocks) {
    if (kind === 'image' && role === 'user') yield value
    // The answer of a Gemini tool is JSON of any shape. Its pictures come as parts of their own.
    if (kind !== 'result' || wire === 'gemini') continue
    const parts = Array.isArray(value) ? value : asObject(value)?.content
    if (Array.isArray(parts)) yield* parts.filter(isPicture)
  }
}

function digest({ head, data }: Source) {
  const hash = createHash('sha256').update(head)
  for (let i = 0; i < data.length; i += 65_536) hash.update(data.slice(i, i + 65_536))
  return hash.digest('base64url')
}

function put<V>(map: Map<string, V>, key: string, value: V) {
  map.delete(key)
  map.set(key, value)
  if (map.size > 4096) map.delete(map.keys().next().value!)
}

type Memory = {
  /** By provider, model and picture: it was taken, or refused all by itself. */
  known: Map<string, boolean>
  /** By chat and picture: left out there for whatever reason. The chat keeps its sentence, so that its cache stays. Others never notice. */
  local: Map<string, true>
}

/**
 * The pictures of one request. A tool sends its whole chat again each time, so one picture that the provider refuses would end the
 * chat. The request then goes once more without it, and from then on a sentence stands in its place, always the same one.
 */
function openPictures(turn: GatewayTurn, { known, local }: Memory) {
  // By the value itself, not by its text. That may be megabytes long.
  const digests = new Map<unknown, string>()
  let bytes = 0
  for (const value of all(turn)) {
    const source = sourceOf(value)
    if (typeof source === 'string') continue
    bytes += source.data.length
    if (!digests.has(value)) digests.set(value, digest(source))
  }
  if (!digests.size) return
  // Only an explicit session ID carries local omissions across turns. A soft prefix stays isolated to this request.
  const chat = turn.affinity?.kind === 'session-hint' && turn.affinity.branch ? JSON.stringify([turn.affinity.branch]) : undefined
  const left = new Set<string>(), shown = new Set<string>()
  let route = '', sees = false, sent = 0, alone: string | undefined
  const out = (id: string) => left.has(id) || (chat !== undefined && local.has(chat + id)) || known.get(route + id) === false
  return {
    /** The time a slow line needs to send them, on top of the time for an answer. */
    extraMs: Math.min(60_000, Math.ceil(bytes / 250)),
    to(row: { sees: boolean; ep: { route: string }; target: { model: string } }) {
      sees = row.sees
      route = JSON.stringify([row.ep.route, row.target.model])
      shown.clear()
      sent = 0
    },
    /** The sentence in place of a picture, if it has to stay out. */
    note(value: unknown) {
      const id = digests.get(value)
      if (!sees) return imageNote
      if (id === undefined || out(id)) return imageRefusedNote
      shown.add(id)
      sent++
    },
    /** The provider answered: keep in mind what it took and what it did not. */
    answered() {
      for (const id of shown) put(known, route + id, true)
      if (chat !== undefined) for (const id of left) put(local, chat + id, true)
      // Without this one picture the same provider answers. Anything less proves nothing about it.
      if (sees && alone?.startsWith(route) && !known.get(alone)) put(known, alone, false)
      digests.clear()
    },
    /** Leaves out what may have caused this refusal, or everything the last time. False when no picture did: then nothing would change. */
    without(error: unknown, last: boolean) {
      const info = asObject(error), rest = [...shown]
      if (!rest.length || !info?.refused || info.status !== 400 || (info.code === 'CONTEXT_TOO_LONG' && !info.bytes)) return false
      // A picture nobody has sent here before is the likely cause. A request that is too big loses the old ones first.
      const some = last ? [] : rest.filter(id => !!known.get(route + id) === !!info.bytes), drop = some.length ? some : rest
      for (const id of last ? digests.values() : drop) left.add(id)
      alone = sent === 1 && !info.bytes ? route + rest[0] : undefined
      return true
    },
  }
}

/** Only digests are kept, in memory, until DSH closes. */
export function createPictures() {
  const memory: Memory = { known: new Map(), local: new Map() }
  return (turn: GatewayTurn) => openPictures(turn, memory)
}
export type Pictures = NonNullable<ReturnType<ReturnType<typeof createPictures>>>
