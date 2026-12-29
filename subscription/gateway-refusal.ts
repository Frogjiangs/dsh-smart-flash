const BEFORE_JSON = /^(?:\s*|\s*\d{3}\s*:?\s*|\S+\s+API error \(\d{3}\):\s*)$/i
// A provider may echo private request fields. Consult only the error, never the rest of the envelope.
export function extractError(body: string): { message: string; code?: string; type?: string } {
  const at = body.search(/[\[{]/)
  if (at === -1 || !BEFORE_JSON.test(body.slice(0, at))) return { message: body }
  try {
    const data = JSON.parse(body.slice(at))
    const error = data && typeof data === 'object' && !Array.isArray(data)
      ? (Object.hasOwn(data, 'error') ? data.error : data) : undefined
    if (typeof error === 'string') return { message: error }
    if (!error || typeof error !== 'object') return { message: '' }
    const message = typeof error.message === 'string' ? error.message : ''
    const code = typeof error.code === 'string' || typeof error.code === 'number' ? String(error.code) : undefined
    const type = typeof error.type === 'string' ? error.type : undefined
    return { message, ...(code !== undefined && { code }), ...(type !== undefined && { type }) }
  } catch { return { message: '' } }
}

export const RATE_LIMIT_TEXT = /每(?:分钟|秒)|\b(?:(?:requests|tokens)\s+per\s+(?:minute|second)|per-(?:minute|second)|[rt]pm)\b/i

type Failure = { code?: string; status?: number; message?: string }
export function providerError(f: Failure) {
  const { code, type, message } = extractError(f.message ?? '')
  const codes = [code, f.code].flatMap(c => typeof c === 'string' ? [c.trim().toLowerCase()] : [])
  return { message, codes, type, rate: RATE_LIMIT_TEXT.test(message) }
}

/** Match only error fields from the selected product. The adapter sometimes has a code without HTTP status. */
export function planError(allowed: readonly string[] | undefined, failure: Failure): 'quota' | 'model' | undefined {
  if (!allowed?.length) return
  const { status } = failure, { codes, message, rate } = providerError(failure)
  if (rate) return
  const matches = (n: number) => status === undefined || status === n
  if (allowed.includes('quote_exceeded')) {
    if (matches(402) && codes.includes('quote_exceeded')) return 'quota'
    if (status === 404 && codes.some(c => c === 'model_not_available' || c === 'unsupported_model')) return 'model'
  }
  if (allowed.includes('insufficient_quota') && matches(429) && codes.includes('insufficient_quota')) return 'quota'
  if (allowed.includes('20097') && (status === undefined || [400, 402, 403, 429].includes(status))
    && (codes.includes('20097') || /\bmonth\s+allocated\s+quota\s+exceeded\b/i.test(message))) return 'quota'
}

// The client can use the pair to choose how much to compact. A request ID, an account number or a
// number from quoted input must never be sent back as a token count.
function tokenCounts(text: string) {
  const chat = /\bmaximum context length is ([\d,]+) tokens[.,] (?:However, )?your (?:messages resulted in|request(?:ed| has)) ([\d,]+) tokens/i.exec(text)
  const pair = chat ? [chat[2]!, chat[1]!] : (
    /\bprompt is too long: ([\d,]+) tokens > ([\d,]+)\b/i.exec(text) ??
    /\binput token count \(([\d,]+)\) exceeds the maximum number of tokens allowed \(([\d,]+)\)/i.exec(text) ??
    /\binput \(([\d,]+) tokens\) is longer than the model's context length \(([\d,]+) tokens\)/i.exec(text)
  )?.slice(1)
  if (!pair) return
  const [input, limit] = pair.map(n => Number(n.replaceAll(',', ''))) as [number, number]
  if (Number.isSafeInteger(input) && Number.isSafeInteger(limit) && limit > 0 && input > limit) return [input, limit]
}

const overflow = [
  /\b(?:prompt|input|messages?|conversation)(?: (?:length|size))? (?:is |are )?too long\b/i,
  /\bcontext[ _-]?(?:length|window|size|limit)[ _-](?:exceeded|exceeds (?:the )?limit|is too (?:long|large))\b/i,
  /\bexceed\w*\b.{0,40}\b(?:context (?:length|window|size|limit)|token limit|max(?:imum)? (?:(?:input|prompt) length|(?:number of )?tokens?))\b/i,
  /\b(?:prompt|input|messages?|conversation|request) exceed\w* (?:the )?max(?:imum)? length\b/i,
  /\bmaximum context length is [\d,]+ tokens.{0,50}\byour (?:messages|request)\b/i,
  /(?:输入|消息|上下文|提示词?)(?:内容|长度|文本|总长度)?(?:超长|过长|超过|超出)|(?:超过|超出).{0,16}上下文/,
]

export function refusal(status: number, body = '') {
  const { message, code, type } = extractError(body)
  const sizes = tokenCounts(message)
  const output = /max_(?:completion_|output_|new_)?tokens|completion tokens/i.test(message)
  const explicit = code === 'context_length_exceeded' || type === 'context_length_exceeded'
  const matched = overflow.some(pattern => pattern.test(message))
  const tooLong = status === 413 || explicit || sizes ||
    ((!output || /your request has [\d,]+ input tokens/i.test(message)) && matched)
  return Object.assign(Error('UPSTREAM_REFUSED'), { refused: true, status: 400,
    code: tooLong ? 'CONTEXT_TOO_LONG' : 'UNSUPPORTED_PARAMETER', ...(sizes && { sizes }),
    // Only the status says so: it may be the bytes of the pictures and not the length of the chat.
    ...(status === 413 && !explicit && !sizes && !matched && { bytes: true }) })
}
