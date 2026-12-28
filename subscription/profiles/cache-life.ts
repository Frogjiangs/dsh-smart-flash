/** How often an idle chat is kept warm, by provider, from measuring how long its cache lasts. A provider that is not
 * listed has not been measured and gets the short default (session-warmer.ts). */
export const WARM_EVERY_MS: Readonly<Partial<Record<string, number>>> = {
  // 2026-12-28, one OpenCode Go account: 1 of 80 lost at 30 minutes, 2 of 42 at 45, 6 of 52 at 60, 7 of 8 at 120. With 30,
  // one missed ping still leaves most caches alive.
  go: 30 * 60_000,
}
