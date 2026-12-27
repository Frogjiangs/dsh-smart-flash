// @vitest-environment jsdom
/** 安全检查 · “像不像密钥”只有 `subscription/secret-shape.ts` 一份规矩，这份题从六个用它的地方外面考。
 * 上半：真样子的假 Key（跑的时候现编，不写在文件里），原样、截断、夹在句子里、编码过，一段都不能露出来。
 * 下半：平常的英文、中文、型号、日期、网址、错误名、版本号，一个字都不能少。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { redactSecrets } from '../../../subscription/failures.ts'
import { hideSecrets } from '../../../subscription/secret-shape.ts'
import { createDifferences, describeShape } from '../../../subscription/differences.ts'
import { safeCode, safeId, safeText as logName } from '../../../subscription/run-log.ts'
import { safeText as panelText } from '../../../subscription/client-live.tsx'
import { labelProblem, refOk } from '../../../subscription/client-providers.ts'
import type { DifferenceItem } from '../../../subscription/contracts.ts'
import { cleanups, click, makeView, mountDock } from '../subscription-ui/fixture.tsx'

/** 同一个种子编出同一批 Key。 */
function maker(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return (from: string, n: number) => Array.from({ length: n }, () => from[Math.floor(next() * from.length)]).join('')
}
const HEX = '0123456789abcdef', UP = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', AN = `${UP}${UP.toLowerCase()}0123456789`, URL64 = `${AN}-_`
type Run = ReturnType<typeof maker>
/** 用户的三家在最前；后面是别家的样子，粘错地方也不能露。 */
const KEYS: Record<string, (r: Run) => string> = {
  'Ollama Cloud': r => `${r(HEX, 32)}.${r(URL64, 24)}`,
  'DeepSeek 官方': r => `sk-${r(HEX, 32)}`,
  'OpenCode Go 48': r => `sk-${r(AN, 48)}`,
  'OpenCode Go 64': r => `sk-${r(AN, 64)}`,
  JWT: r => [`{"alg":"HS256","kid":"${r(AN, 8)}"}`, `{"sub":"${r(AN, 12)}","iat":17660${r('0123456789', 5)}}`].map(b64url).concat(r(URL64, 43)).join('.'),
  OpenAI: r => `sk-proj-${r(URL64, 60)}`,
  Anthropic: r => `sk-ant-api03-${r(URL64, 60)}`,
  OpenRouter: r => `sk-or-v1-${r(HEX, 64)}`,
  GitHub: r => `ghp_${r(AN, 36)}`,
  'GitHub 细分': r => `github_pat_${r(AN, 22)}_${r(AN, 40)}`,
  GitLab: r => `glpat-${r(URL64, 20)}`,
  Slack: r => `xoxb-${r('0123456789', 12)}-${r(AN, 24)}`,
  AWS: r => `AKIA${r(`${UP}234567`, 16)}`,
  Google: r => `AIza${r(URL64, 35)}`,
  Groq: r => `gsk_${r(AN, 52)}`,
  HuggingFace: r => `hf_${r(AN, 34)}`,
  xAI: r => `xai-${r(AN, 80)}`,
  npm: r => `npm_${r(AN, 36)}`,
}
const b64 = (s: string) => Buffer.from(s).toString('base64'), b64url = (s: string) => Buffer.from(s).toString('base64url')
/** [夹着 Key 的文字, 里面不能露的那段] */
const FORMS: Record<string, (k: string) => readonly [string, string]> = {
  原样: k => [k, k],
  大写: k => [k.toUpperCase(), k.toUpperCase()],
  截断一半: k => [half(k), half(k)],
  'Bearer 原样': k => [`Bearer ${k}`, k],
  'Bearer 截断一半': k => [`Bearer ${half(k)}`, half(k)],
  英文句子: k => [`Incorrect API key provided: ${k}. Check it, then try again.`, k],
  中文句子: k => [`服务商说“${k}”这个 Key 不对`, k],
  JSON: k => [`{"api_key":"${k}"}`, k],
  粘在名字后: k => [`KEY_${k}`, k],
  网址参数: k => [`?key=${k}&page=2`, k],
  'URL 编码': k => [encodeURIComponent(`Bearer ${k}`), k],
  '逐字 URL 编码': k => { const s = [...k].map(c => `%${c.charCodeAt(0).toString(16)}`).join(''); return [s, s] },
  Base64: k => [b64(k), b64(k)],
  'Base64 截断一半': k => [half(b64(k)), half(b64(k))],
  // 前 10 个字只是 “Bearer ”。
  'Base64 带 Bearer': k => [b64(`Bearer ${k}`), b64(`Bearer ${k}`).slice(10)],
}
const half = (s: string) => s.slice(0, Math.ceil(s.length / 2))
/** 露出连着的 10 个字就算漏（厂家前缀本身不算）。 */
const shows = (out: string, secret: string): boolean => {
  const from = /^(?:sk-(?:proj|ant-api03|or-v1)-|github_pat_|xoxb-)/i.exec(secret)?.[0].length ?? 0
  for (let i = from; i + 10 <= secret.length; i++) if (out.includes(secret.slice(i, i + 10))) return true
  return false
}

const dir = mkdtempSync(join(tmpdir(), 'sf-key-shapes-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
let files = 0
function noted(text: string): string {
  const book = createDifferences({ file: join(dir, `${files++}.json`), pluginVersion: '1.0.0', dshVersion: '1.0.0' })
  book.note('unknown_error', text, text, text)
  return `${JSON.stringify(book.list())} ${describeShape({ [text]: 1 })}`
}
/** 每个用规矩的地方：给它一段文字，它会写出去或显示出来的是什么。 */
const PLACES: Record<string, (text: string, key: string) => string> = {
  '报错（知道这个 Key）': (t, k) => redactSecrets(t, [k]),
  '报错（不知道这个 Key）': t => redactSecrets(t),
  加账号时的报错: t => hideSecrets(t),
  差异文件: t => noted(t),
  运行记录: t => `${logName(t, 400)} ${safeId(t)} ${safeCode(t)}`,
  面板上的话: t => panelText(t, 400) ?? '',
  账号名和供应商名: t => (labelProblem(t) === null || refOk(t) ? t : ''),
}
const EACH = 12
/** 本来就认不出的，逐条写明（合成一份以前的旧规矩也都漏）；清单外漏一个就红，清单里的哪天认得了也会红，提醒划掉。
 * 数字是 12 个里漏几个，不写就是全漏。 */
const ALL = Object.keys(KEYS).join('、'), NO_PREFIX = 'Ollama Cloud、GitLab、AWS'
const GAPS: Record<string, Record<string, string>> = {
  '报错（知道这个 Key）': { 'Base64 截断一半': ALL },
  '报错（不知道这个 Key）': { 截断一半: NO_PREFIX, Base64: ALL, 'Base64 截断一半': ALL, 'Base64 带 Bearer': ALL },
  加账号时的报错: { 截断一半: NO_PREFIX, '逐字 URL 编码': ALL, Base64: ALL, 'Base64 截断一半': ALL, 'Base64 带 Bearer': ALL },
  差异文件: { 'Base64 截断一半': 'GitLab 8、AWS' },
  运行记录: { 'Base64 截断一半': 'GitLab 8、AWS' },
  面板上的话: { 截断一半: 'Ollama Cloud、GitLab', '逐字 URL 编码': ALL.replace('JWT、', ''), Base64: ALL, 'Base64 截断一半': ALL, 'Base64 带 Bearer': ALL },
  账号名和供应商名: {
    原样: 'GitLab 7', 大写: 'GitLab 7、Slack 1、Google 2', 截断一半: 'GitLab、Slack、Google 3、HuggingFace、npm', 粘在名字后: 'GitLab 7',
    'Base64 截断一半': 'GitLab、AWS、HuggingFace 1', 'Base64 带 Bearer': 'AWS 2',
  },
}

describe('真样子的假 Key 一段都不露', () => {
  it.each(Object.keys(PLACES))('%s', place => {
    const leaked: Record<string, string> = {}
    for (const [name, make] of Object.entries(KEYS)) {
      const r = maker(name.length * 7919 + name.charCodeAt(0))
      const keys = Array.from({ length: EACH }, () => make(r))
      for (const [form, put] of Object.entries(FORMS)) {
        const n = keys.filter(k => { const [text, secret] = put(k); return shows(PLACES[place]!(text, k), secret) }).length
        if (n) leaked[form] = `${leaked[form] ? `${leaked[form]}、` : ''}${name}${n < EACH ? ` ${n}` : ''}`
      }
    }
    expect(leaked).toEqual(GAPS[place])
  })
  it('没有厂家前缀的乱码：差异文件和运行记录也一个不漏', () => {
    const group = (r: Run, from: string, n: number, size: number, by: string) => Array.from({ length: n }, () => r(from, size)).join(by)
    const bare: Record<string, (r: Run) => string> = {
      '字母数字 32': r => r(AN, 32), '字母数字 48': r => r(AN, 48), '小写数字 32': r => r(`${UP.toLowerCase()}0123456789`, 32), '带 +/ 的': r => `${r(`${AN}+/`, 43)}=`, '带 -_ 的': r => r(URL64, 32),
      '十六进制 20': r => r(HEX, 20), UUID: r => [8, 4, 4, 4, 12].map(n => r(HEX, n)).join('-'), 五个一组: r => group(r, `${UP}0123456789`, 5, 5, '-'), 四个一组: r => group(r, `${UP}0123456789`, 6, 4, '-'),
      八个一组: r => group(r, `${UP.toLowerCase()}0123456789`, 4, 8, '_'), 数字: r => r('0123456789', 24), '大写开头接小写': r => `KEY_${r(UP.toLowerCase(), 28)}`,
    }
    const leaked: string[] = []
    for (const [name, make] of Object.entries(bare)) {
      const r = maker(name.length * 6007 + name.charCodeAt(0))
      for (let i = 0; i < 40; i++) {
        const key = make(r)
        for (const form of ['原样', '大写', '粘在名字后', '英文句子']) for (const place of ['差异文件', '运行记录']) {
          const [text, secret] = FORMS[form]!(key)
          if (!(form === '大写' && name === '大写开头接小写') && shows(PLACES[place]!(text, key), secret)) leaked.push(`${place} ${form} ${name} ${secret}`)
        }
      }
    }
    expect(leaked).toEqual([])
  })
})

/** 凭据不一定长得像密钥，写在哪儿就知道它是什么。[夹着凭据的话, 凭据, 遮完剩下的话] */
const PLACED: Record<string, (r: Run) => readonly [string, string, string]> = {
  代理网址里的用户名和密码: r => { const who = `${r(AN, 6)}:${r(AN, 9)}`; return [`connect ECONNREFUSED http://${who}@127.0.0.1:7890`, who, 'connect ECONNREFUSED http://***@127.0.0.1:7890'] },
  网址里只有令牌: r => { const t = value(r); return [`404 https://${t}@gate.example/v1/models`, t, '404 https://***@gate.example/v1/models'] },
  Windows域账号: r => { const who = `CORP\\${r(AN, 5)}:${r(AN, 9)}`; return [`proxy http://${who}@10.0.0.1:8080 refused`, who, 'proxy http://***@10.0.0.1:8080 refused'] },
  没有前缀的密钥: r => { const k = value(r); return [`Incorrect API key provided: ${k}. You can find`, k, 'Incorrect API key provided: *** You can find'] },
  网址参数: r => { const k = value(r); return [`404 https://gate.example/v1/models?key=${k}&page=2`, k, '404 https://gate.example/v1/models?key=***&page=2'] },
  请求头: r => { const k = value(r); return [`rejected header x-api-key: ${k}, check it`, k, 'rejected header x-api-key: ***, check it'] },
  JSON: r => { const k = value(r); return [`{"user":"a","password":"${k}"}`, k, '{"user":"a","password":"***"}'] },
  转义过的JSON: r => { const k = value(r); return [`{\\"client_secret\\":\\"${k}\\"}`, k, '{\\"client_secret\\":\\"***\\"}'] },
  Cookie: r => { const k = value(r); return [`Cookie: sid=${k}; path=/`, k, 'Cookie: ***; path=/'] },
  Basic: r => { const k = `${b64(`user7:${value(r)}`)}`; return [`Authorization: Basic ${k} was refused`, k, 'Authorization: Basic *** was refused'] },
}
const value = (r: Run) => `${r(AN, 10)}7k${r(AN, 8)}`

describe('不像密钥的凭据，看写在哪儿也遮得住', () => {
  it.each(Object.entries(PLACED))('%s', (_, make) => {
    const r = maker(20261222)
    for (let i = 0; i < EACH; i++) {
      const [text, secret, left] = make(r)
      expect([redactSecrets(text), hideSecrets(text)]).toEqual([left, left])
      expect(['面板上的话', '差异文件', '运行记录'].filter(place => shows(PLACES[place]!(text, ''), secret))).toEqual([])
    }
  })
})

const SENTENCES = [
  'The model is overloaded, please try again in 20 seconds.', 'Rate limit reached for requests per minute (RPM): 60 / 60, resets at 2026-12-22T09:00:00Z',
  'Your task-force and risk-management desk-booking request is not valid', 'Unknown parameter: reasoning_effort=xhigh, max_tokens=65536',
  'internationalization counterrevolutionaries misunderstandings', 'model deepseek-v4.1-flash-1214 not found, did you mean qwen3-coder-480b-a35b-instruct?',
  'claude-opus-5-6, gpt-6.1-terra-max, gemini-4-neon, kimi-k2-thinking, glm-4.6, minimax-m2, gpt-oss:120b-cloud',
  'request id 0b7e3a52-6c1d-4f0e-9a83-5d2f7c1e4b96', 'sha256 4f1c9b0e7d2a4c5f8e6b1a3d9c7f0e2b.', 'see https://ollama.com/settings/billing?tab=usage#plan or https://opencode.ai/zen/go',
  '这条线路的额度用完了，约 12月24日 09:00 恢复，请等额度恢复后再发', '服务商原文：余额不足，请充值后重试（错误码 1113）', '主账号 A1、备用账号 B2 都在 2026-12-22 09:30 恢复',
  'TypeError: Cannot read properties of undefined (reading "choices")', 'ERR_HTTP2_GOAWAY_SESSION: New streams cannot be created after receiving a GOAWAY',
  'password: field required', 'token: invalid, secret: missing', 'Basic authentication required', 'Authorization: failed', 'Cookie: session expired', 'invalid token: expected string, received undefined',
  '404 https://gate.example/v1/models?key=public&page=2', 'write to https://gate.example/?to=help@gate.example', 'see https://medium.com/@someone/post-12', 'secret: https://gate.example/v1/chat/completions',
  '请访问https://status.deepseek.com，或发邮件到api-service@deepseek.com', '详见https://open.bigmodel.cn，如有疑问请联系support@zhipuai.cn',
  'Incorrect API key provided. For details, see: https://help.aliyun.com/zh/model-studio/error-code#apikey-error',
  'connect ECONNREFUSED 127.0.0.1:11434', 'Unsupported authorization scheme, expected Bearer', 'DSH 0.3.0-rc.2 · Smart Flash 0.4.37 · Node v26.13.1 · Windows 10.0.26300',
]
const CODES = [
  'HTTP_429', 'HTTP 451', 'RATE_LIMIT_EXCEEDED', 'insufficient_quota', 'invalid_request_error', 'UND_ERR_CONNECT_TIMEOUT', 'ERR_TLS_CERT_ALTNAME_INVALID',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_HTTP2_STREAM_CANCEL', 'ERR_HTTP2_GOAWAY_SESSION', 'ERR_HTTP2_INVALID_SESSION', 'SMART_FLASH_LIVE_NO_ROUTE',
  'SMART_FLASH_LIVE_BROKEN', 'CONTEXT_WINDOW_EXCEEDED', 'TypeError',
]
const FIELDS = [
  'usage', 'window_reset', 'resetsAt', 'rolling', 'cacheCreationInputTokens', 'prompt_cache_hit_tokens', 'completion_tokens_details', 'subscriptionUsageWindowPercent',
  'x_ratelimit_remaining_tokens', 'monthlyIncludedUsd', 'object', 'is_live_stream', 'ephemeral_5m_input_tokens', 'limit_5h', 'v1_compatible_response_format_2',
]
const IDS = ['go', 'go-2', 'ollama-cloud-1', 'opencode-go-3', 'qwen-token-plan-cn-2', 'deepseek-api-1', 'my-company-gateway-2', 'opencode-go-subscription-2']
const NAMES = [
  'Go 账号 2', 'OpenCode Go 3', 'Ollama Cloud', '主力', '备用 Key 2', '本机第二个', '订阅 2026', '公司 desk 2', 'disk-backup', 'risk-team', 'task-force-2', 'OpenCodeGoSubscriptionBackup', 'OpenCodeGoAPIAccount', 'Qwen3 Coder',
  'DeepSeek 官方', 'my-own-go-key-no-2-of-3', 'opencode-go-subscription-2', '小明的 Go（到 2026-12-31）',
]

describe('平常的字一个都不误遮', () => {
  const kept = (words: readonly string[], show: (w: string) => string | undefined) => words.filter(w => show(w) !== w)
  it('报错和加账号时的报错', () => {
    const words = [...SENTENCES, ...CODES, ...FIELDS, ...IDS, ...NAMES]
    expect([kept(words, w => redactSecrets(w)), kept(words, hideSecrets)]).toEqual([[], []])
  })
  it('面板上的话（网址和本机地址本来就不显示）', () => {
    const words = [...SENTENCES.filter(s => !/https?:/.test(s)), ...CODES, ...IDS, ...NAMES]
    expect(kept(words, w => panelText(w))).toEqual([])
  })
  it('差异文件：错误名、字段名、线路', () => {
    const one = (kind: DifferenceItem['kind'], line: string, observed: string) => {
      const book = createDifferences({ file: join(dir, `${files++}.json`), pluginVersion: '1.0.0', dshVersion: '1.0.0' })
      book.note(kind, line, 'known', observed)
      return book.list()[0]
    }
    const got = [kept(CODES, w => one('schema_changed', 'go', w)?.observed), kept(FIELDS, w => /^object\{(.*):number\}$/.exec(describeShape({ [w]: 1 }))?.[1]),
      kept(IDS, w => one('schema_changed', w, 'HTTP 451')?.line)]
    expect(got).toEqual([[], [], []])
  })
  it('运行记录：账号名、线路、错误名', () => {
    const got = [kept(NAMES, w => logName(w)), kept(IDS, safeId), kept(CODES, safeCode)]
    expect(got).toEqual([[], [], []])
  })
  it('起账号名、填供应商名', () => {
    const got = [NAMES.filter(w => labelProblem(w) !== null), IDS.filter(w => !refOk(w))]
    expect(got).toEqual([[], []])
  })
})

it('面板的异常卡片和它复制出的排查草稿：Key 不露，草稿里错误名照写', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  let draft = ''
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (s: string) => { draft = s } } })
  /** 卡片上的字，和点「复制排查草稿」拿到的草稿。 */
  const card = async (line: string, observed: string) => {
    const d = await mountDock(container, makeView({ pick: 'go', differences: [{
      fingerprint: 'x', kind: 'unknown_error', line, expected: 'known', observed, count: 3, firstSeenAt: '2026-12-17T08:12:00.000Z',
      lastSeenAt: '2026-12-17T08:27:00.000Z', pluginVersion: '1.0.0', dshVersion: '1.0.0', status: 'unread',
    }] }))
    await click(d.trigger())
    draft = ''
    const shown = d.panel()!.querySelector('[data-sfl="diff-card"]')!, text = shown.textContent ?? ''
    await click(shown.querySelector<HTMLButtonElement>('[data-sfl="diff-action"]')!)
    expect(draft).toContain('\n实际结果　')
    while (cleanups.length) cleanups.pop()!()
    return { text, draft }
  }
  const leaked: string[] = []
  for (const [name, make] of Object.entries(KEYS)) {
    const key = make(maker(name.length * 104729))
    for (const form of ['原样', '截断一半', 'Bearer 截断一半', '粘在名字后', 'Base64']) {
      const [text, secret] = FORMS[form]!(key)
      const got = await card(text, text)
      if (shows(got.text, secret) || shows(got.draft, secret)) leaked.push(`${form} / ${name}`)
    }
  }
  const hidden: string[] = []
  for (const code of CODES) if (!(await card('go', code)).draft.includes(`\n实际结果　${code}\n`)) hidden.push(code)
  container.remove()
  expect([leaked, hidden]).toEqual([[], []])
})
