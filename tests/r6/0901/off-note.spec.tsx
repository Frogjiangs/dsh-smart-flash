// @vitest-environment jsdom
/** The plugin's page says what switching it off does to chats, and a card says it once the panel is gone. */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveView, type WhenOff } from '../../../subscription/contracts.ts'
import { OffNote, sayOff, type ReadModels } from '../../../subscription/client-off.tsx'

const GO = { provider: 'opencode-go', model: 'glm-5.3' }, PAID = { provider: 'deepseek-account', model: 'deepseek-chat' }
const LIVE = { id: LIVE_PROVIDER, models: [{ id: LIVE_MODEL }] }
const GROUPS = [{ id: 'opencode-go', models: [{ id: 'glm-5.3', name: 'GLM-5.3' }] }, { id: 'deepseek-account', models: [{ id: 'deepseek-chat', name: 'DeepSeek V4.1' }] }]
const models = (value: object): ReadModels => async () => ({ ok: true, value } as never)
const now = async () => {}
const card = () => document.querySelector('[data-sfl-off]')
afterEach(() => { document.body.replaceChildren() })

describe('before switching off', () => {
  async function page(whenOff: WhenOff, more: object = {}) {
    const at = document.body.appendChild(document.createElement('div')), root = createRoot(at)
    const read = async () => ({ whenOff }) as LiveView, list = models({ groups: [LIVE, ...GROUPS], ...more })
    await act(async () => { root.render(<OffNote read={read} models={list}/>) })
    const text = at.textContent!
    act(() => root.unmount())
    return text
  }
  it('names the model new chats go back to', async () => {
    expect(await page({ kind: 'back', model: GO })).toContain('自动换回你原来的「GLM-5.3」')
    expect(await page({ kind: 'keep', model: GO })).toContain('「GLM-5.3」，不受影响')
  })
  it('says why a model that may charge is not put back, and where to pick', async () => {
    const text = await page({ kind: 'paid', model: PAID })
    expect(text).toMatch(/「请选择模型」选一次.*「DeepSeek V4\.1」可能按量扣费，所以不自动换回去/)
  })
  it('does not name a default nobody has set up', async () => {
    const text = await page({ kind: 'paid', model: { provider: 'deepseek-official', model: 'deepseek-flash' } })
    expect(text).toContain('「请选择模型」选一次')
    expect(text).not.toContain('deepseek-flash')
  })
  it('treats a deleted model on an existing provider as unserved instead of paid', async () => {
    const text = await page({ kind: 'paid', model: { provider: 'opencode-go', model: 'removed-model' } })
    expect(text).toContain('「请选择模型」选一次')
    expect(text).not.toContain('removed-model')
    expect(text).not.toContain('可能按量扣费')
  })
  it('warns about titles only where DSH picks a model for them', async () => {
    expect(await page({ kind: 'back', model: GO })).not.toContain('起标题')
    expect(await page({ kind: 'back', model: GO }, { auxiliarySlots: [] })).toContain('可能从余额扣')
  })
})

describe('once it is off', () => {
  it('says which model new chats use now, in the language of the panel', async () => {
    await sayOff(models({ default: GO, groups: GROUPS }), false, now)
    expect(card()!.textContent).toContain('新对话现在用「GLM-5.3」')
    await sayOff(models({ default: GO, groups: GROUPS }), true, now)
    expect(document.querySelectorAll('[data-sfl-off]')).toHaveLength(1)
    expect(card()!.textContent).toContain('New chats now use GLM-5.3')
    card()!.querySelector('button')!.click()
    expect(card()).toBeNull()
  })
  it('sends new chats to "Select model" when nobody serves the default, with a word on the balance', async () => {
    await sayOff(models({ default: { provider: LIVE_PROVIDER, model: LIVE_MODEL }, groups: GROUPS }), false, now)
    expect(card()!.textContent).toMatch(/新对话和用过 Smart Flash 的旧对话.*「请选择模型」.*余额扣费/)
  })
  it('sends new chats to "Select model" when the default model was deleted from a kept provider', async () => {
    await sayOff(models({ default: { provider: 'opencode-go', model: 'removed-model' }, groups: GROUPS }), false, now)
    expect(card()!.textContent).not.toContain('新对话现在用')
    expect(card()!.textContent).not.toContain('removed-model')
    expect(card()!.textContent).toMatch(/「请选择模型」.*余额扣费/)
  })
  it('stays away during an update, when DSH does not answer, and while a window is open', async () => {
    await sayOff(models({ default: GO, groups: [LIVE, ...GROUPS] }), false, now)
    expect(card()).toBeNull()
    await sayOff(async () => { throw Error('closed') }, false, now)
    expect(card()).toBeNull()
    const open = document.body.appendChild(document.createElement('div'))
    open.setAttribute('role', 'dialog')
    open.setAttribute('aria-modal', 'true')
    let turns = 0
    await sayOff(models({ default: GO, groups: GROUPS }), false, async () => { if (++turns === 5) open.remove(); expect(card()).toBeNull() })
    expect(turns).toBe(5)
    expect(card()).not.toBeNull()
  })
})
