// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CLI_MODEL, CLI_PORT, GatewayPicker } from '../../../subscription/client-gateway-picker.tsx'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { UpdatePanel } from '../../../subscription/client-updates.tsx'
import { GATEWAY_WIRES, type GatewayModelSummary, type GatewayPreview } from '../../../subscription/gateway-contract.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const CJK = /[\u3400-\u9fff]/
const FLASH: GatewayModelSummary = { id: CLI_MODEL, wires: GATEWAY_WIRES, contextWindow: 200_000 }
const tools = { installed: ['codex-cli', 'copilot-byok'], windows: false, cli: "node '/test/smart-flash-cli.mjs'" }

let el: HTMLDivElement, root: Root
beforeEach(() => {
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
  resetLocaleForTests()
})

describe('pre-update and pre-connect config change explanations (UI)', () => {
  it('GatewayPicker shows exact config paths and VS Code settingsTarget before confirming, in ZH and EN', async () => {
    const preview = vi.fn(async (): Promise<GatewayPreview & { ok: true }> => ({
      ok: true, ticket: 't1', action: 'updated', target: '~/.config/Code/User/chatLanguageModels.json',
      paths: ['[Smart Flash]'], settingsTarget: '~/.config/Code/User/settings.json', windows: false, env: 'SMART_FLASH_COPILOT_BYOK_TOKEN',
    }))
    for (const lang of ['zh', 'en'] as const) {
      act(() => {
        setLocale(lang)
        root.render(<GatewayPicker tools={tools} models={[FLASH]} port={CLI_PORT} running issuing={false}
          onChange={() => {}} onIssue={() => {}} preview={preview} confirm={() => {}} />)
      })
      await act(async () => { el.querySelector<HTMLButtonElement>('[data-sfl="gateway-connect"]')!.click() })
      const pathsText = el.querySelector('[data-sfl="gateway-preview-paths"]')?.textContent ?? ''
      const settingsText = el.querySelector('[data-sfl="gateway-preview-settings"]')?.textContent ?? ''
      expect(pathsText).toContain('[Smart Flash]')
      expect(settingsText).toContain('chat.agentHost.byokModels.enabled')
      expect(settingsText).toContain('settings.json')
      if (lang === 'en') expect(pathsText + settingsText).not.toMatch(CJK)
      act(() => { el.querySelector<HTMLButtonElement>('[data-sfl="gateway-cancel"]')!.click() })
    }
  })

  it('distinguishes a directory in use, missing backup and mixed install without sending a request', () => {
    for (const lang of ['zh', 'en'] as const) {
      for (const notice of ['occupied', 'backup', 'conflict', 'repair'] as const) {
        const send=vi.fn()
        act(() => {
          setLocale(lang)
          root.render(<UpdatePanel state={{ mode: notice==='repair'?'off':'notify', available: '0.9.5', notice,
            recovery: notice==='conflict'?{folder:'abcdef654321',version:'0.9.4'}:undefined }}
            manage={false} send={send} refresh={() => {}} />)
        })
        const text = el.textContent ?? ''
        const status=el.querySelector('[role="status"]')?.textContent ?? ''
        if (notice==='occupied') expect(status).toMatch(/终端|terminal/i)
        if (notice==='backup') expect(status).toMatch(/备份|backup/i)
        if (notice==='conflict') {
          expect(status).toMatch(/同名|same name/i)
          expect(text).toContain('smart-flash-subscriptions/recovery/abcdef654321/dsh-smart-flash-0.9.4.tgz')
          expect(el.querySelector('[data-sfl="update-recovery"] a')?.getAttribute('href')).toMatch(/\/releases\/tag\/v0\.9\.4$/)
          expect(text).not.toMatch(/卸载|uninstall/i)
        }
        if (notice==='repair') {
          expect(text).toMatch(/卸载|uninstall/i)
          expect(text).toContain('smart-flash-subscriptions/recovery')
          expect(text).not.toMatch(/已恢复原版|Previous version restored/)
        }
        expect(!!el.querySelector('[data-sfl="update-now"]')).toBe(notice!=='repair'&&notice!=='conflict')
        if (lang==='en') expect(text).not.toMatch(CJK)
        expect(send).not.toHaveBeenCalled()
      }
    }
  })

  it('UpdatePanel explains preserved and updated configs before starting an update in ZH and EN', async () => {
    for (const lang of ['zh', 'en'] as const) {
      act(() => {
        setLocale(lang)
        root.render(<UpdatePanel state={{ mode: 'notify', available: '0.9.4' }} manage={false} send={async () => {}} refresh={() => {}} />)
      })
      const note = el.querySelector('[data-sfl="update-changes"]')?.textContent ?? ''
      if (lang === 'zh') {
        expect(note).toContain('更新前说明')
        expect(note).toContain('手改过的不会覆盖')
        expect(note).toContain('全部退出再开')
      } else {
        expect(note).toContain('Before updating')
        expect(note).toContain('hand-edited ones are left untouched')
        expect(note).not.toMatch(CJK)
      }
    }
  })
})
