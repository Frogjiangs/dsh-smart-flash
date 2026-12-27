/** atk032 · seat c · host-level checks for C3 (unload), C4 (hot-reload new instance first), C5 (DSH sign-out while in flight).
 * Offline hostFixture + real Flash plugin + FakeExtensionRegistry + FakeAccount + MessagesDouble/RevocableAccountAdapter. */
import { describe, expect, it } from 'vitest'
import { stopwatch } from '../../clock.ts'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as Flash from '../../../../subscription/index.ts'
import { ACCOUNT_MODEL, ACCOUNT_PROVIDER, GATE_HEADER } from '../../../../subscription/account-line.ts'
import { officialRow } from '../../../../subscription/client-quota.ts'
import {
  EffectSessionLog, failureOf, heldMessages, kindOf, makeAccountHost, prompt, settle, textOf, waitFor,
} from './_rig.ts'
import { messagesText } from '../../official-balance/messages-double.ts'

type QuotaView = Parameters<typeof officialRow>[0]

describe('atk032-c · C3 卸载/禁用 Smart Flash（在途有官方请求）', () => {
  it('C3 卸载：在途尝试被中止；头钩子/字段钩子/日志排除全撤；卸载后用户自己的 DeepSeek Account 请求不受影响', async () => {
    const h = await makeAccountHost({
      withSessionLog: true,
      onMessages: (call, index) => index === 0 ? heldMessages(call.signal, 'INFLIGHT').response : messagesText('USER-AFTER-UNLOAD'),
    })
    try {
      await h.waitAccount()
      await h.enableOfficial({ disableSubscriptions: true })
      await h.waitOfficialReady()
      const s = h.start()
      expect(await s.readUntilText('INFLIGHT')).toBe('INFLIGHT')
      const pending = s.run()
      expect(h.messages).toHaveLength(1)
      const inFlightSignal = h.messages[0]!.signal
      expect(inFlightSignal?.aborted).toBe(false)

      const registry = h.host.ctx.get('deepseekLlmApiExtensions') as unknown as {
        providers: Map<string, unknown>; headerProviders: Map<string, unknown>
      }
      const log = h.host.ctx.get('sessionLogDeepSeek') as EffectSessionLog
      expect(registry.providers.size).toBe(1) // gate's 'model' field hook
      expect(registry.headerProviders.size).toBe(1) // gate's header hook
      expect(log.exclusions.size).toBe(1)

      const took = stopwatch()
      await h.flash.dispose()
      const disposeMs = took()
      const res = await pending
      const endMs = took()
      console.log('[atk-c C3] disposeMs=', Math.round(disposeMs), 'endMs=', Math.round(endMs),
        'kind=', res.kind, 'failure=', JSON.stringify(res.failure), 'signalAborted=', inFlightSignal?.aborted)
      expect(res.kind).toBe('aborted')
      expect(inFlightSignal?.aborted).toBe(true)
      expect(endMs).toBeLessThan(2000)
      expect(h.messages).toHaveLength(1) // nothing resent

      // All hooks and the log exclusion are gone; the plugin's adapter is unregistered.
      expect(registry.providers.size).toBe(0)
      expect(registry.headerProviders.size).toBe(0)
      expect(log.exclusions.size).toBe(0)
      expect(h.host.ctx.llm.listProviders().some(p => p.id === 'smart-flash-live')).toBe(false)

      // A user's own DeepSeek Account request after unload (O1 style): 1 fetch, no gate header, original model, normal answer.
      const prepared = await h.host.ctx.llm.prepareCall({ provider: ACCOUNT_PROVIDER, model: ACCOUNT_MODEL })
      const chunks: StreamChunk[] = []
      for await (const chunk of prepared.stream({
        ...prepared.config,
        sessionId: SessionId('atk-c-user-own-after-unload'),
        messages: [prompt('TEST_ONLY user own chat')],
      })) chunks.push(chunk)
      expect(h.messages).toHaveLength(2)
      expect(h.messages[1]!.headers[GATE_HEADER]).toBeUndefined()
      expect(h.messages[1]!.body['model']).toBe(ACCOUNT_MODEL)
      expect(textOf(chunks)).toBe('USER-AFTER-UNLOAD')
      expect(kindOf(chunks)).toBe('stop')
    } finally { await h.close() }
  })
})

describe('atk032-c · C4 热重载（宿主双实例：新实例比旧实例先注册）', () => {
  it('C4-host 旧 Flash 实例在场时再起一个新实例：记录实际行为（不出现两套闸门）', async () => {
    const h = await makeAccountHost({ withSessionLog: true })
    try {
      await h.waitAccount()
      const registry = h.host.ctx.get('deepseekLlmApiExtensions') as unknown as {
        providers: Map<string, unknown>; headerProviders: Map<string, unknown>
      }
      const log = h.host.ctx.get('sessionLogDeepSeek') as EffectSessionLog
      const before = { providers: registry.providers.size, headers: registry.headerProviders.size, exclusions: log.exclusions.size }
      console.log('[atk-c C4-host] before:', JSON.stringify(before))
      let secondLoaded = false
      let err: unknown
      try {
        const second = await h.host.ctx.plugin(Flash)
        secondLoaded = true
        await settle()
        console.log('[atk-c C4-host] second loaded; providers=', registry.providers.size,
          'headers=', registry.headerProviders.size, 'exclusions=', log.exclusions.size)
        await second.dispose()
        await settle()
      } catch (error) {
        err = error
      }
      console.log('[atk-c C4-host] second plugin:', secondLoaded ? 'loaded' : 'FAILED: ' + String((err as Error)?.message ?? err))
      // Never a second set of hooks, whatever the order; the old instance keeps serving and stays the only gated one.
      expect(registry.providers.size).toBeLessThanOrEqual(1)
      expect(registry.headerProviders.size).toBeLessThanOrEqual(1)
      expect(log.exclusions.size).toBe(1)
      expect(h.host.ctx.llm.listProviders().filter(p => p.id === 'smart-flash-live')).toHaveLength(1)
      const after = await h.invoke()
      expect(after.endpointPlan.endpoints.some(e => e.route === 'deepseek-api')).toBe(true)
      expect(officialRow(after as QuotaView)?.on).toBe(false)
    } finally { await h.close() }
  })
})

describe('atk032-c · C5 在途时 DSH 登出账号（auth.revoked）', () => {
  it('C5a 在途（已发出、首字前）登出：auth.revoked 中止请求，这一步换订阅答完；线路变未接入，之后 0 官方', async () => {
    const h = await makeAccountHost({
      revocable: true,
      onMessages: (call, index) => {
        if (index !== 0) return messagesText('ACCOUNT-REPLY')
        // Request sent, response headers not here yet: hangs until the fetch signal aborts (auth.revoked reaches it).
        return new Promise<Response>((_, reject) => {
          const signal = call.signal
          const fail = () => reject(signal?.reason ?? new DOMException('This operation was aborted', 'AbortError'))
          if (signal?.aborted) { fail(); return }
          signal?.addEventListener('abort', fail, { once: true })
        })
      },
    })
    try {
      await h.waitAccount()
      await h.enableOfficial()
      await h.waitOfficialReady()
      const picked = await h.invoke({ kind: 'pick', value: 'deepseek-api' })
      expect(picked.pick).toBe('deepseek-api')
      const s = h.start()
      const pending = s.run()
      await waitFor(() => h.messages.length === 1 ? true : undefined, 'official request in flight')
      await settle()
      h.revocable!.signOut() // DSH signs the account out: auth.revoked aborts the request's live signal
      const res = await pending
      console.log('[atk-c C5a] result:', JSON.stringify({
        kind: res.kind, text: res.text, failure: res.failure,
        messages: h.messages.length, sub: h.host.requests.length, signalAborted: h.messages[0]?.signal?.aborted,
      }))
      expect(h.messages[0]?.signal?.aborted).toBe(true)
      expect(res.kind).toBe('stop')
      expect(res.text).toBe('SUB-REPLY')
      expect(h.messages).toHaveLength(1)
      expect(h.host.requests.length).toBe(1)

      // DSH's account state projection turns signed-out: the official row becomes 未接入.
      h.account.feed.push({ state: { status: 'signed-out' } })
      const view = await waitFor(async () => {
        const current = await h.invoke()
        const ep = current.endpoints.find(e => e.route === 'deepseek-api')
        return ep?.checkState === 'fail' ? current : undefined
      }, 'official row 未接入 after sign-out')
      const ep = view.endpoints.find(e => e.route === 'deepseek-api')!
      console.log('[atk-c C5a] official ep:', JSON.stringify({ state: ep.state, checkState: ep.checkState, reason: ep.reason }),
        'rowText=', officialRow(view as QuotaView)?.text)
      expect(ep.checkState).toBe('fail')
      expect(ep.reason).toBe('DSH 中没有这个供应商')
      expect(officialRow(view as QuotaView)?.text).toContain('未接入')

      // Next request: 0 official.
      const next = await h.send()
      console.log('[atk-c C5a] next:', JSON.stringify({ kind: next.kind, text: next.text, messages: h.messages.length }))
      expect(next.kind).toBe('stop')
      expect(next.text).toBe('SUB-REPLY')
      expect(h.messages).toHaveLength(1)
    } finally { await h.close() }
  })

  it('C5b 在答中途登出：auth.revoked 中止流，当场说登录已过期，不自动重来；再发同一步走订阅（0 官方）', async () => {
    const h = await makeAccountHost({
      revocable: true,
      onMessages: (call, index) => {
        if (index !== 0) return messagesText('ACCOUNT-REPLY')
        return heldMessages(call.signal, 'PARTIAL').response
      },
    })
    try {
      await h.waitAccount()
      await h.enableOfficial()
      await h.waitOfficialReady()
      await h.invoke({ kind: 'pick', value: 'deepseek-api' })
      const messages = [prompt('TEST_ONLY mid-answer signout')]
      const s = h.start(h.sid, { messages })
      expect(await s.readUntilText('PARTIAL')).toBe('PARTIAL')
      const pending = s.run()
      h.revocable!.signOut()
      const res = await pending
      console.log('[atk-c C5b] first:', JSON.stringify({
        kind: res.kind, failure: res.failure, messages: h.messages.length,
        sub: h.host.requests.length, signalAborted: h.messages[0]?.signal?.aborted,
      }))
      expect(res.kind).toBe('error')
      expect(failureOf(res.chunks)?.code).toBe('ACCOUNT_SIGN_IN_REQUIRED')
      expect(h.messages[0]?.signal?.aborted).toBe(true)
      expect(h.messages).toHaveLength(1)
      expect(h.host.requests.length).toBe(0)
      // The same step sent again: it went to the official line once and never does again -> subscription answers.
      const redo = await h.send(h.sid, { messages })
      console.log('[atk-c C5b] redo:', JSON.stringify({
        kind: redo.kind, text: redo.text, messages: h.messages.length, sub: h.host.requests.length,
      }))
      expect(redo.kind).toBe('stop')
      expect(redo.text).toBe('SUB-REPLY')
      expect(h.messages).toHaveLength(1)
      expect(h.host.requests.length).toBe(1)
    } finally { await h.close() }
  })
})
