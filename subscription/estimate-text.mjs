/** Fast lower-bound token estimate for one string, sampling at most 512 code units to account for CJK density. */
export function estimateTextTokens(text) {
  const len = text.length
  if (len === 0) return 0
  const step = len <= 512 ? 1 : Math.floor(len / 512)
  let sampled = 0
  let wide = 0
  for (let i = 0; i < len; i += step) {
    sampled++
    if (text.charCodeAt(i) >= 0x2E80) wide++
  }
  const wideRatio = sampled > 0 ? wide / sampled : 0
  const tokensPerChar = 0.25 * (1 - wideRatio) + 0.8 * wideRatio
  return Math.ceil(len * tokensPerChar)
}
