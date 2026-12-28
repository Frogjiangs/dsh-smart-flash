import type { Event, Json, Usage } from './harness-port.js'

export type NormalizedEvent = Event & { readonly input?: Record<string, Json> }
type ErrorClass<E extends Error> = new (code: string, message: string, status?: number) => E
export interface CodecStream<E extends Error> {
  push(event: Event): string[]
  readonly finished: boolean
  readonly error: E | undefined
}

export declare function mergeUsage(previous: Usage | undefined, update: Usage): Usage
export declare function totalInput(usage: Usage): number | undefined
export declare function createCodecStream<E extends Error & { code: string }>(
  CodecError: ErrorClass<E>,
  encode: (event: NormalizedEvent) => string[],
): CodecStream<E>
export declare function aggregateStream<T, E extends Error>(
  events: Iterable<Event>,
  encoder: CodecStream<E> & { readonly finalResponse: T | null },
  CodecError: ErrorClass<E>,
): T
