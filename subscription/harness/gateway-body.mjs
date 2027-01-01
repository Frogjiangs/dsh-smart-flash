import { validateGatewayHop } from './anti-loop.mjs'

/** Takes a request that will be refused and drops it, within reason. A tool that is still sending would lose the answer. */
export async function dropBody(req, limit, { maxBytes = limit * 8, timeoutMs, idleMs, signal } = {}) {
  if (req.complete || req.readableEnded) return true
  if (signal?.aborted || req.destroyed) return false
  if (Number(req.headers?.['content-length']) > maxBytes) return false
  return new Promise(resolve => {
    let bytes = 0, done = false, totalTimer, idleTimer
    const finish = complete => {
      if (done) return
      done = true
      clearTimeout(totalTimer)
      clearTimeout(idleTimer)
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('close', onClose)
      req.off('error', onError)
      signal?.removeEventListener('abort', onAbort)
      if (!complete && !req.complete && !req.destroyed) req.pause?.()
      resolve(complete)
    }
    const resetIdle = () => {
      if (!(idleMs > 0)) return
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => finish(false), idleMs)
      idleTimer.unref?.()
    }
    const onData = chunk => {
      if ((bytes += chunk.length) > maxBytes) return finish(false)
      resetIdle()
    }
    const onEnd = () => finish(true)
    const onClose = () => finish(Boolean(req.complete || req.readableEnded))
    const onError = () => finish(false)
    const onAbort = () => finish(false)
    if (timeoutMs > 0) {
      totalTimer = setTimeout(() => finish(false), timeoutMs)
      totalTimer.unref?.()
    }
    resetIdle()
    signal?.addEventListener('abort', onAbort, { once: true })
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('close', onClose)
    req.on('error', onError)
    req.resume?.()
  })
}

/** Reads one request and its size. Undefined when it is over the limit. */
export async function readBody(req, limit) {
  const declared = Number(req.headers['content-length']), chunks = []
  if (declared > limit) return void await dropBody(req, limit)
  let bytes = 0, overflow = false, whole = declared >= 0 ? Buffer.allocUnsafeSlow(declared) : undefined
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if (whole) chunk.copy(whole, bytes)
    else chunks.push(chunk)
    bytes += chunk.length
    if (bytes > limit) { chunks.length = 0; overflow = true; break }
  }
  if (overflow) return void await dropBody(req, limit)
  if (req.rawTrailers.length) {
    validateGatewayHop([...req.rawHeaders, ...req.rawTrailers])
    throw new Error('Unexpected trailers')
  }
  // One copy after the other: with pictures each may have 64 MB.
  whole ??= Buffer.concat(chunks, bytes)
  chunks.length = 0
  const text = new TextDecoder('utf-8', { fatal: true }).decode(whole)
  whole = undefined
  return { bytes, data: JSON.parse(text) }
}

/** Most requests are far below this. They neither wait nor count. */
export const usual = 1024 * 1024

/**
 * A few large requests at once could use up the memory of DSH. Each counts from the moment it is read until its answer begins,
 * because it may have to go out again until then. Over the limit the next ones wait before they are read.
 */
export function createRoom(limit, waitMs) {
  const queue = new Set()
  let held = 0
  const fits = bytes => !held || held + bytes <= limit
  function drain() {
    for (const next of queue) {
      if (next.signal?.aborted) { queue.delete(next); next.enter(); continue }
      if (!fits(next.bytes)) return
      queue.delete(next)
      next.enter(hold(next.bytes))
    }
  }
  function hold(bytes) {
    held += bytes
    return (left = 0) => {
      if (left < usual) left = 0
      if (left >= bytes) return
      held -= bytes - left
      bytes = left
      drain()
    }
  }
  /** Gives the function that makes room again, all or down to what is left. Undefined if there was no room in time. */
  return (bytes, signal) => {
    if (bytes < usual) return () => {}
    if (signal?.aborted) return
    if (!queue.size && fits(bytes)) return hold(bytes)
    return new Promise(resolve => {
      const next = { bytes, signal, enter(free) { clearTimeout(timer); signal?.removeEventListener('abort', leave); resolve(free) } }
      const leave = () => { if (!queue.delete(next)) return; next.enter(); drain() }
      const timer = setTimeout(leave, waitMs)
      signal?.addEventListener('abort', leave, { once: true })
      queue.add(next)
    })
  }
}
