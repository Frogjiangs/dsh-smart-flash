// @vitest-environment jsdom
/** mini-SWE-agent never worked over Gemini. The picker no longer offers it, and an old connection says so and can be disconnected. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it } from 'vitest'
import { GatewayCard } from '../../../subscription/client-gateway.tsx'
import { wiresFor, writeCommand } from '../../../subscription/client-gateway-picker.tsx'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { GATEWAY_WIRES, type GatewayCommand, type GatewayStatus } from '../../../subscription/gateway-contract.ts'
import { getHarness } from '../../../subscription/harness/templates/index.mjs'

const model = { id: 'deepseek-v4.1-flash-1214', wires: GATEWAY_WIRES, contextWindow: 200_000, maxOutputTokens: 65_536 }
let root: Root | undefined
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.replaceChildren(); resetLocaleForTests() })

it('offers three protocols and puts both numbers into the setup command', () => {
  const row = getHarness('mini-swe-agent')
  expect(wiresFor(row, model)).toEqual(['chat', 'responses', 'messages'])
  expect(writeCommand(row, { port: 18432, model, wire: 'responses' }))
    .toBe('init mini-swe-agent --write --wire responses --context-window 200000 --max-output-tokens 65536')
})

it('explains a connection over the dropped protocol and offers only to disconnect it', async () => {
  const sent: GatewayCommand[] = [], connection = { launch: 'START', windows: true, env: 'X' }
  const client = { model: model.id, maskedPrefix: 'sample…', connection }
  const status: GatewayStatus = { revision: 2, enabled: true, allowMeteredPools: true, hasMeteredPool: true, phase: 'running', port: 18432, activeClients: 0,
    leases: { held: 0, active: 0, uncertain: 0 }, models: [model], clients: [
      { ...client, clientId: 'a', harnessId: 'mini-swe-agent', wire: 'gemini-generate', connection: undefined, removalOnly: true },
      { ...client, clientId: 'b', harnessId: 'pi', wire: 'openai-chat' }] }
  const call = async (cmd: GatewayCommand): Promise<unknown> => {
    sent.push(cmd)
    return cmd.kind === 'gatewayTools' ? { windows: true, installed: [], cli: 'x' } : cmd.kind === 'gatewayDisconnect' ? { ok: true, revoked: true } : status
  }
  setLocale('zh')
  const box = document.body.appendChild(document.createElement('div'))
  root = createRoot(box)
  await act(async () => { root!.render(<GatewayCard call={call}/>) })
  const part = (id: string, name: string) => document.querySelector<HTMLElement>(`[data-sfl-id="${id}"] [data-sfl="${name}"]`)
  const parts = ['gateway-dropped', 'gateway-launch', 'gateway-copy-launch', 'gateway-check', 'gateway-disconnect']
  expect(parts.map(name => !!part('mini-swe-agent', name))).toEqual([true, false, false, false, true])
  expect(parts.map(name => !!part('pi', name))).toEqual([false, true, true, true, true])
  expect(part('mini-swe-agent', 'gateway-dropped')!.textContent).toMatch(/Gemini.*不兼容.*断开.*Messages/)
  act(() => setLocale('en'))
  expect(part('mini-swe-agent', 'gateway-dropped')!.textContent).toMatch(/Gemini.*Disconnect it.*Messages/)
  await act(async () => { part('mini-swe-agent', 'gateway-disconnect')!.click() })
  expect(sent.filter(c => c.kind === 'gatewayDisconnect')).toEqual([{ kind: 'gatewayDisconnect', clientId: 'a' }])
})
