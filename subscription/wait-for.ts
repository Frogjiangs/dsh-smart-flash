/** Whichever comes first: the work is done, its time is up, or someone stops it. Written once, because each of the three
 * is easy to get half right: a timer or a listener left behind, or a stop nobody hears. */

export const TIMEOUT = Symbol('timeout')
export const STOPPED = Symbol('stopped')

/**
 * @param work - its value or its error when it comes first, as if awaited. Coming second does not cancel it, and an error
 *   it has then is nobody's. Absent: only the time and the stop count.
 * @param o.ms - {@link TIMEOUT} after this long. Absent, or not a time above zero: it may take forever.
 * @param o.signal - {@link STOPPED} once it aborts; at once when it already has.
 * @param o.late - the stop counts one turn of the event loop later: what was already on its way still comes first.
 */
export function waitFor<T = never>(
  work: Promise<T> | undefined,
  o: { ms?: number; signal?: AbortSignal; late?: boolean },
): Promise<T | typeof TIMEOUT | typeof STOPPED> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let turn: ReturnType<typeof setImmediate> | undefined
  let onStop = (): void => {}
  const end = new Promise<typeof TIMEOUT | typeof STOPPED>((resolve) => {
    onStop = o.late === true ? () => { turn ??= setImmediate(() => resolve(STOPPED)) } : () => resolve(STOPPED)
    if (o.signal?.aborted) return onStop()
    o.signal?.addEventListener('abort', onStop, { once: true })
    if (o.ms === undefined || !(o.ms > 0) || !Number.isFinite(o.ms)) return
    timer = setTimeout(() => resolve(TIMEOUT), o.ms)
    ;(timer as unknown as { unref?: () => void }).unref?.()
  })
  // Handed on as it is: one more async layer would let others in the same turn go first.
  const first = work === undefined ? end : Promise.race([work, end])
  const clear = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    if (turn !== undefined) clearImmediate(turn)
    o.signal?.removeEventListener('abort', onStop)
  }
  first.then(clear, clear)
  return first
}
