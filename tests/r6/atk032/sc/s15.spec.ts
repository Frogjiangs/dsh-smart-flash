/** atk032 sc · S15（花钱轴）:
 * 1) 静态检查：订阅/主源码（subscription/、src/）去掉注释后，没有任何读取 auth.headers 或账号凭据/令牌的地方
 *    （deepseekAuth / DeepSeekRequestAuth / resolveAuth / onRequestError / x-dsh-auth-token / credentials.yaml …）。
 * 2) 运行时：账号服务投影里塞进令牌形状哨兵和 x-dsh-auth-token 字段、上游 401 原文回显令牌形状、余额读取失败也回显令牌；
 *    请求结束后扫描错误文字、面板视图、诊断差异文件、lines.json、本地运行日志（logs/run-*.jsonl）、会话文件与 console，
 *    令牌形状与 x-dsh-auth-token 必须 0 处。纯离线 hostFixture + MessagesDouble + fetch 计数桩。 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { messagesError } from '../../official-balance/messages-double.ts'
import { closeOpenHosts, makeAccountHost } from './harness.ts'

afterEach(closeOpenHosts)

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const ACCOUNT_TOKEN = 'sk-' + 'accountsentinel0123456789abcdefTESTONLY'
const UPSTREAM_SECRET = 'sk-' + 'upstreamsentinel9876543210fedcbaTESTONLY'
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJURVNUT05MWSJ9.c2lnbmF0dXJl'
const HEADER_NAME = 'x-dsh-auth-token'

const SHAPES: readonly RegExp[] = [
  /\bsk[-_][A-Za-z0-9._-]{10,}/i,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{12,}/,
  /\bgh[pousr]_[A-Za-z0-9]{10,}/i,
]

/** Remove // and block comments while leaving string literals intact enough for identifier scans. */
function stripComments(text: string): string {
  let out = ''
  let i = 0
  let state: 'code' | 'line' | 'block' | 'sq' | 'dq' | 'tpl' = 'code'
  while (i < text.length) {
    const c = text[i]!
    const n = text[i + 1]
    if (state === 'code') {
      if (c === '/' && n === '/') { state = 'line'; i += 2; continue }
      if (c === '/' && n === '*') { state = 'block'; i += 2; continue }
      if (c === "'") { state = 'sq'; out += c; i++; continue }
      if (c === '"') { state = 'dq'; out += c; i++; continue }
      if (c === '`') { state = 'tpl'; out += c; i++; continue }
      out += c; i++; continue
    }
    if (state === 'line') { if (c === '\n') { state = 'code'; out += '\n' } i++; continue }
    if (state === 'block') { if (c === '*' && n === '/') { state = 'code'; i += 2; continue } if (c === '\n') out += '\n'; i++; continue }
    out += c
    if (c === '\\') { out += text[i + 1] ?? ''; i += 2; continue }
    if ((state === 'sq' && c === "'") || (state === 'dq' && c === '"') || (state === 'tpl' && c === '`')) state = 'code'
    i++
  }
  return out
}

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  const walk = async (d: string): Promise<void> => {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      const full = join(d, entry.name)
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') await walk(full) }
      else if (/\.(?:ts|tsx|mjs|js)$/.test(entry.name)) out.push(full)
    }
  }
  await walk(dir)
  return out.sort()
}

async function allFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  const walk = async (d: string): Promise<void> => {
    let entries
    try { entries = await readdir(d, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = join(d, entry.name)
      if (entry.isDirectory()) await walk(full)
      else out.push(full)
    }
  }
  await walk(dir)
  return out.sort()
}

describe('S15 · 令牌与 x-dsh-auth-token 不外泄', () => {
  it('静态：subscription/ 与 src/ 去掉注释后没有读取 auth.headers、deepseekAuth 或账号凭据的代码', async () => {
    const files = [
      ...await sourceFiles(join(ROOT, 'subscription')),
      ...await sourceFiles(join(ROOT, 'src')),
    ]
    expect(files.length, 'scanned source files').toBeGreaterThan(10)
    const FORBIDDEN: { name: string; re: RegExp }[] = [
      { name: 'auth.headers', re: /\bauth\s*\.\s*headers\b/ },
      { name: 'x-dsh-auth-token', re: /x-dsh-auth-token/i },
      { name: 'deepseekAuth', re: /\bdeepseekAuth\b/ },
      { name: 'DeepSeekRequestAuth', re: /\bDeepSeekRequestAuth\b/ },
      { name: 'resolveAuth', re: /\bresolveAuth\b/ },
      { name: 'onRequestError', re: /\bonRequestError\b/ },
      { name: 'credentials.yaml', re: /\.?credentials\.ya?ml\b/i },
      { name: 'readFile credentials', re: /readFile(?:Sync)?\s*\([^)]*credential/i },
      { name: 'ACCOUNT_TOKEN env', re: /DSH_ACCOUNT_TOKEN|DEEPSEEK_ACCOUNT_TOKEN/ },
    ]
    const hits: string[] = []
    for (const file of files) {
      const code = stripComments(await readFile(file, 'utf8'))
      const lines = code.split(/\r?\n/)
      lines.forEach((line, i) => {
        for (const rule of FORBIDDEN) if (rule.re.test(line)) hits.push(`${relative(ROOT, file)}:${i + 1} [${rule.name}] ${line.trim().slice(0, 160)}`)
      })
    }
    console.log('[sc][s15-static]', JSON.stringify({ files: files.length, hits }))
    expect(hits).toEqual([])
  })

  it('运行时：错误文字、面板视图、lines.json、运行日志、诊断/会话文件与 console 里令牌形状和 x-dsh-auth-token 均为 0 处', async () => {
    const consoleLines: string[] = []
    const capture = (level: 'log' | 'warn' | 'error' | 'info' | 'debug') => {
      const original = console[level].bind(console)
      return vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        consoleLines.push(args.map(a => { try { return typeof a === 'string' ? a : JSON.stringify(a) } catch { return String(a) } }).join(' '))
        original(...args)
      })
    }
    const spies = [capture('log'), capture('warn'), capture('error'), capture('info'), capture('debug')]
    const extra = { token: ACCOUNT_TOKEN, auth: { headers: { [HEADER_NAME]: ACCOUNT_TOKEN } }, jwt: JWT }
    let mode: '401' | '402' = '401'
    const h = await makeAccountHost({
      accountExtra: extra,
      messagesReply: () => mode === '401'
        ? messagesError(401, `invalid credential ${UPSTREAM_SECRET} Authorization: Bearer ${UPSTREAM_SECRET} JWT ${JWT}`)
        : messagesError(402, 'Insufficient Balance'),
    })
    const errorTexts: string[] = []
    let viewText = ''
    try {
      await h.waitAccount()
      await h.enableOfficial(true) // subscriptions off: the account official line is the only line
      await h.waitOfficialReady()
      const res = await h.send({ timeoutMs: 4000 })
      const last = res.last as { type?: string; reason?: { kind?: string; failure?: { code?: string; message?: string } } } | undefined
      const err = res.error instanceof Error ? `${res.error.name}: ${res.error.message}` : String(res.error)
      errorTexts.push(JSON.stringify({ last, err }))
      console.log('[sc][s15-runtime-finish]', JSON.stringify({ finish: last?.reason?.kind, code: last?.reason?.failure?.code, message: last?.reason?.failure?.message?.slice(0, 220) }))
      expect(last?.type).toBe('finish')
      expect(last?.reason?.kind).toBe('error')

      // A failing balance read whose error echoes a token-shaped secret must be redacted before it lands in the meter/view.
      h.account.balanceImpl = async () => { throw new Error(`balance failed Authorization: Bearer ${UPSTREAM_SECRET} ${JWT}`) }
      try { await h.invoke({ kind: 'refresh' }) } catch { /* TEST_ONLY */ }
      const view = await h.view()
      viewText = JSON.stringify(view)
      console.log('[sc][s15-runtime-meter]', JSON.stringify({ meter: view.meters['deepseek-api'] }))
      expect(JSON.stringify(view.meters['deepseek-api'] ?? {})).not.toContain('sk-')

      // A 402 from the account line makes the plugin write lines.json (officialOff) — scan that file too.
      mode = '402'
      const second = await h.send({ timeoutMs: 4000 })
      errorTexts.push(JSON.stringify(second.last ?? null), second.error instanceof Error ? second.error.message : String(second.error))
      const view402 = await h.view()
      viewText += JSON.stringify(view402)
      console.log('[sc][s15-runtime-402]', JSON.stringify({
        second: second.last, officialBalanceEnabled: h.service().officialBalanceEnabled(),
        meter: view402.meters['deepseek-api'], messages: h.counters.messages,
      }))
      expect(h.counters.messages).toBe(2)
    } finally {
      for (const s of spies) s.mockRestore()
    }
    const errorText = errorTexts.join('\n')

    // Let the run log's batched flush write its JSONL file.
    await new Promise<void>(resolve => setTimeout(resolve, 2300))
    const files = await allFiles(h.host.home)
    const scanned: { file: string; bytes: number; hits: string[] }[] = []
    const checkText = (label: string, text: string): string[] => {
      const found: string[] = []
      if (text.toLowerCase().includes(HEADER_NAME)) found.push(`${label}: literal ${HEADER_NAME}`)
      for (const secret of [ACCOUNT_TOKEN, UPSTREAM_SECRET, JWT]) {
        if (text.includes(secret)) found.push(`${label}: literal secret ${secret.slice(0, 18)}…`)
      }
      for (const re of SHAPES) {
        const m = re.exec(text)
        if (m !== null) found.push(`${label}: token-shape ${re.source} -> ${m[0].slice(0, 24)}…`)
      }
      return found
    }
    const hits: string[] = []
    hits.push(...checkText('error-text', errorText))
    hits.push(...checkText('panel-view', viewText))
    hits.push(...checkText('console', consoleLines.join('\n')))
    for (const file of files) {
      const info = await stat(file)
      const text = await readFile(file, 'utf8')
      const label = relative(h.host.home, file).replace(/\\/g, '/')
      const found = checkText(label, text)
      hits.push(...found)
      scanned.push({ file: label, bytes: info.size, hits: found })
    }
    const statePrefix = 'state/smart-flash-subscriptions/'
    const names = scanned.map(s => s.file)
    console.log('[sc][s15-scan]', JSON.stringify({
      scannedFiles: names,
      hasLinesJson: names.includes(`${statePrefix}lines.json`),
      runLogs: names.filter(n => n.startsWith(`${statePrefix}logs/run-`)),
      hasDifferences: names.includes(`${statePrefix}diffs.json`) || names.some(n => n.startsWith(statePrefix) && n.toLowerCase().includes('diff')),
      hits,
    }))
    expect(names.some(n => n.startsWith(`${statePrefix}logs/run-`)), 'run log JSONL was written and scanned').toBe(true)
    expect(names.includes(`${statePrefix}lines.json`), 'lines.json was written and scanned').toBe(true)
    expect(hits, 'token shapes / x-dsh-auth-token anywhere in outputs or state files').toEqual([])
  }, 20_000)
})
