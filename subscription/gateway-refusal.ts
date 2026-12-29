// A provider may echo private request fields. Consult only the error, never the rest of the envelope.
function reason(body: string) {
  if (!/^\s*[\[{]/.test(body)) return { message: body }
  try {
    const data = JSON.parse(body), error = data.error ?? data
    const message = typeof error === 'string' ? error : error.message
    return { message: typeof message === 'string' ? message : '', code: error.code, type: error.type }
  } catch { return { message: '' } }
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
  const { message, code, type } = reason(body)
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
