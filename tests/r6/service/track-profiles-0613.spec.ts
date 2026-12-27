/** Track 6 (0.6.13) · 供应商静态档案（F-03 / F-04 UI 侧）、密钥脱敏（F-07）与差异白名单（F-10）。 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createDifferences } from '../../../subscription/differences.ts'
import { doubleNow } from '../../../subscription/double-hours.ts'
import { redactSecrets } from '../../../subscription/failures.ts'
import {
  BUILTIN_PROFILE_DEFS,
  CUSTOM_HOST_RULES,
  matchCustomHost,
  maxOutputCapOf,
  peakHoursFor,
  quotaDisplayModeOf,
} from '../../../subscription/profiles/builtin.ts'
import {
  hideSecrets,
  holdsKey,
  holdsSecret,
  keyStub,
  typedKey,
} from '../../../subscription/secret-shape.ts'

const HOUR = 3_600_000
const MONDAY = Date.UTC(2026, 11, 21) // 2026-12-21 Monday 00:00 UTC

const temps: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sf-t6-0613-'))
  temps.push(dir)
  return dir
}
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('F-03 · Qwen Token Plan 峰时与输出上限 + Synthetic 输出上限', () => {
  it('BUILTIN_PROFILE_DEFS 为 qwen-token-plan 与 qwen-token-plan-cn 声明峰时与 384_000 输出上限', () => {
    for (const id of ['qwen-token-plan', 'qwen-token-plan-cn'] as const) {
      const def = BUILTIN_PROFILE_DEFS.find(p => p.id === id)
      expect(def, id).toBeDefined()
      expect(def?.peakHours, id).toEqual([[1, 4], [6, 10]])
      expect(def?.maxOutputCap, id).toBe(384_000)
      expect(peakHoursFor(id), id).toEqual([[1, 4], [6, 10]])
    }
  })

  it('qwen-token-plan 与 qwen-token-plan-cn 周中峰时 2×、平峰与周末 1×、非 DeepSeek 模型不翻倍', () => {
    const at = (route: string, dayOffset: number, h: number, ms = 0, model?: string) =>
      doubleNow(route, MONDAY + dayOffset * 24 * HOUR + h * HOUR + ms, model)

    for (const route of ['qwen-token-plan', 'qwen-token-plan-cn'] as const) {
      // 周一边界（UTC 1–4 & 6–10，左闭右开）
      expect([
        at(route, 0, 1, -1), at(route, 0, 1, 0), at(route, 0, 4, -1), at(route, 0, 4, 0),
        at(route, 0, 5, 0),
        at(route, 0, 6, -1), at(route, 0, 6, 0), at(route, 0, 10, -1), at(route, 0, 10, 0),
      ], route).toEqual([false, true, true, false, false, false, true, true, false])

      // 周三 / 周五峰时
      expect(at(route, 2, 2, 0), `${route} wed 02:00`).toBe(true)
      expect(at(route, 4, 7, 30 * 60_000), `${route} fri 07:30`).toBe(true)

      // 周六 / 周日全天不翻倍
      expect(at(route, 5, 2, 0), `${route} sat 02:00`).toBe(false)
      expect(at(route, 5, 8, 0), `${route} sat 08:00`).toBe(false)
      expect(at(route, 6, 2, 0), `${route} sun 02:00`).toBe(false)
      expect(at(route, 6, 8, 0), `${route} sun 08:00`).toBe(false)

      // 仅 DeepSeek 模型按峰时翻倍
      expect(at(route, 0, 2, 0, 'qwen3-coder-480b'), `${route} non-deepseek`).toBe(false)
      expect(at(route, 0, 2, 0, 'deepseek-v4.1-flash-1214'), `${route} deepseek`).toBe(true)
    }
  })

  it('CUSTOM_HOST_RULES 的 synthetic.new 声明 maxOutputCap=65_536，且 maxOutputCapOf 支持多形态查询', () => {
    const synRule = CUSTOM_HOST_RULES.find(r => r.domain === 'synthetic.new')
    expect(synRule?.maxOutputCap).toBe(65_536)
    expect(matchCustomHost('api.synthetic.new')?.maxOutputCap).toBe(65_536)

    // 1 参兼容查询（内置线路 + 自定义 quota / host / URL）
    expect(maxOutputCapOf('go')).toBe(384_000)
    expect(maxOutputCapOf('qwen-token-plan')).toBe(384_000)
    expect(maxOutputCapOf('qwen-token-plan-cn')).toBe(384_000)
    expect(maxOutputCapOf('ollama')).toBeUndefined()
    expect(maxOutputCapOf('synthetic')).toBe(65_536)
    expect(maxOutputCapOf('api.synthetic.new')).toBe(65_536)
    expect(maxOutputCapOf('https://api.synthetic.new/openai/v1')).toBe(65_536)

    // 2 参查询（自定义 route + quota / baseURL / hostname）
    expect(maxOutputCapOf('my-syn', 'synthetic')).toBe(65_536)
    expect(maxOutputCapOf('my-syn', 'https://api.synthetic.new/openai/v1')).toBe(65_536)
    expect(maxOutputCapOf('my-syn', 'https://SYNTHETIC.NEW/openai/v1')).toBe(65_536)
    expect(maxOutputCapOf('my-syn', 'synthetic.new')).toBe(65_536)

    // 非匹配与仿冒主机不误给上限
    expect(maxOutputCapOf('my-cc', 'command-code')).toBeUndefined()
    expect(maxOutputCapOf('my-syn', 'https://evil-synthetic.new/openai/v1')).toBeUndefined()
    expect(maxOutputCapOf('my-syn', 'https://synthetic.new.evil.com/openai/v1')).toBeUndefined()
    expect(maxOutputCapOf('unknown-route', 'not-a-valid://url:::')).toBeUndefined()
  })

  it('profiles/builtin.ts 保持 L1 零外部依赖（0 imports）', () => {
    const src = readFileSync(new URL('../../../subscription/profiles/builtin.ts', import.meta.url), 'utf8')
    expect(src).not.toMatch(/^\s*import\s+/m)
  })
})

describe('F-04 UI 侧 · quotaDisplayModeOf 优先响应真实窗口读数', () => {
  it('Ollama 常规美元余额返回 money，旧版 session/weekly 窗口返回 windows', () => {
    expect(quotaDisplayModeOf('ollama', false)).toBe('money')
    expect(quotaDisplayModeOf('ollama', true)).toBe('windows')
  })

  it('其他内置与自定义线路保持原有展示模式语义', () => {
    expect(quotaDisplayModeOf('go', true)).toBe('windows')
    expect(quotaDisplayModeOf('go', false)).toBe('windows')
    expect(quotaDisplayModeOf('qwen-token-plan', false)).toBe('money')
    expect(quotaDisplayModeOf('qwen-token-plan', true)).toBe('windows')
    expect(quotaDisplayModeOf('custom-sub', true)).toBe('windows')
    expect(quotaDisplayModeOf('custom-sub', false)).toBe('money')
  })
})

describe('F-07 · OpenCode / Synthetic / Command Code 密钥脱敏与零误杀', () => {
  it('oc_sk_ 整段脱敏为 ***，绝不残留 oc_***', () => {
    const ocSk = 'oc_sk_1a2b3c4d5e6f_987654'
    const ocSkLettersOnly = 'oc_sk_abcdefghijklmnop'
    expect(hideSecrets(ocSk)).toBe('***')
    expect(hideSecrets(`Invalid API key ${ocSk}`)).toBe('Invalid API key ***')
    expect(hideSecrets(`Invalid API key ${ocSk.toUpperCase()}`)).toBe('Invalid API key ***')
    expect(hideSecrets(`KEY_${ocSk}`)).toBe('KEY_***')
    expect(hideSecrets(ocSkLettersOnly)).toBe('***')
    expect(redactSecrets(`Invalid API key ${ocSk}`)).toBe('Invalid API key ***')
    expect(hideSecrets(`Invalid API key ${ocSk}`)).not.toContain('oc_***')
  })

  it('syn_ / cmd_ / oc_ 带数字密钥整段脱敏，且绝不误脱敏 cmd_zdr_no_providers 或 syn_large_text', () => {
    const keys = [
      'syn_0123456789abcdef0123',
      'syn_a1b2c3d4e5f6g7h8',
      'cmd_0123456789abcdef0123',
      'cmd_a1b2c3d4e5f6g7h8',
      'oc_s1234567890abcdef',
    ]
    for (const key of keys) {
      const msg = `Invalid API key ${key}`
      expect(hideSecrets(msg), key).toBe('Invalid API key ***')
      expect(redactSecrets(msg), key).toBe('Invalid API key ***')
      expect(holdsKey(key), key).toBe(true)
      expect(holdsSecret(key), key).toBe(true)
    }

    const benign = [
      'cmd_zdr_no_providers',
      'syn_large_text',
      'syn:large:text',
      'oc_model_not_found',
      '403 {"error":{"code":"cmd_zdr_no_providers","message":"No ZDR providers available"}}',
    ]
    for (const safe of benign) {
      expect(hideSecrets(safe), `hideSecrets(${safe})`).toBe(safe)
      expect(redactSecrets(safe), `redactSecrets(${safe})`).toBe(safe)
      expect(keyStub(safe), `keyStub(${safe})`).toBe(false)
      expect(typedKey(safe), `typedKey(${safe})`).toBe(false)
    }
    expect(holdsKey('cmd_zdr_no_providers')).toBe(false)
    expect(holdsSecret('cmd_zdr_no_providers')).toBe(false)
    expect(holdsKey('syn_large_text')).toBe(false)
    expect(holdsSecret('syn_large_text')).toBe(false)
  })

  it('STUB 覆盖 oc_sk_ 及带数字的 syn_/cmd_ 短片段，同时放行纯字母短标识符', () => {
    for (const stub of ['oc_sk_1', 'oc_sk_a', 'oc_sk_1a2b', 'syn_a1b2', 'syn_1234', 'cmd_9f0e', 'cmd_1234']) {
      expect(keyStub(stub), `keyStub(${stub})`).toBe(true)
      expect(typedKey(stub), `typedKey(${stub})`).toBe(true)
    }
    for (const ok of ['syn_abcd', 'cmd_abcd', 'cmd_zdr_no_providers', 'syn_large_text', 'cmd_mode_2', 'syn_v2']) {
      expect(keyStub(ok), `keyStub(${ok})`).toBe(false)
      expect(typedKey(ok), `typedKey(${ok})`).toBe(false)
    }
  })
})

describe('F-10 · differences.ts 白名单覆盖 Cloudflare 边缘码与 529', () => {
  it('3 次 529 / 524 / 522 / 530 及全部 520–526 均不记入未读差异卡片，未知状态码仍正常提醒', () => {
    const file = join(tempDir(), 'differences.json')
    const book = createDifferences({ file, pluginVersion: '0.6.13', dshVersion: '0.3.0-rc.2' })

    const cloudflareAndOverloaded = ['520', '521', '522', '523', '524', '525', '526', '529', '530'] as const
    for (const code of cloudflareAndOverloaded) {
      for (let i = 0; i < 3; i++) {
        book.note('unknown_error', 'go', 'known HTTP status', `HTTP_${code}`)
        book.note('unknown_error', 'ollama', 'known HTTP status', `HTTP ${code}`)
      }
    }
    expect(book.list()).toEqual([])
    expect(book.unread()).toEqual([])

    // 非白名单状态码（如 451 / 527）3 次仍弹出未读提醒
    for (const unseen of ['HTTP_451', 'HTTP_527'] as const) {
      for (let i = 0; i < 3; i++) {
        book.note('unknown_error', 'go', 'known HTTP status', unseen)
      }
    }
    expect(book.unread().map(i => i.observed).sort()).toEqual(['HTTP_451', 'HTTP_527'])
  })
})
