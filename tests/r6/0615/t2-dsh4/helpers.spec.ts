import { test } from 'vitest'
import assert from 'node:assert/strict'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  type EphemeralAuxSessionInput, type CordisGetterContext, type MessagesGateCompatInput,
  LIVE_NO_SESSION_CODE, OFFERED_COMPAT_FIELDS, abortPropagates, checkMessagesGateCompat,
  cordisRemoteKeys, filterOfferedCompat, getCordisRemote, isChatCatalogModel,
  isEphemeralAuxSessionId, isSupportedDshVersion, normalizeOfferedEfforts, parseSemver,
  resolveEphemeralAuxSession, satisfiesDshRange,
} from '../../../../subscription/dsh-compat.mjs'
import { type DshLocaleSnapshot, createHostLocaleBridge, mapHostLocale, resolveEffectiveLocale } from '../../../../subscription/host-locale-bridge.mjs'
import { createSettingsNavOpener, getNativeSettingsNav, openHostSettings } from '../../../../subscription/settings-nav-bridge.mjs'
import { verifyCordisPatchContent, verifyCordisPatchFile } from '../../../../scripts/verify-cordis-patch.mjs'

const rejectedGate = (opts: MessagesGateCompatInput | null) => {
  const result = checkMessagesGateCompat(opts)
  assert.ok(!result.ok)
  return result
}
const resolvedSession = (input: EphemeralAuxSessionInput) => {
  const result = resolveEphemeralAuxSession(input)
  assert.ok(result.ok)
  return result
}

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')

test('A-01: isSupportedDshVersion accepts ^0.3.0-rc.2 || ^0.4.0-rc.1 and rejects unsupported/garbage', () => {
  for (const ok of ['0.3.0-rc.2', '0.3.0-rc.5', '0.3.0', '0.3.9', '0.4.0-rc.1', '0.4.0-rc.2', '0.4.0-rc.10', '0.4.0', '0.4.15', '0.4.1-rc.1', '0.4.0+build.7']) {
    assert.equal(isSupportedDshVersion(ok), true, `expected ${ok} supported`)
  }
  for (const bad of ['0.2.0', '0.2.9', '0.3.0-rc.1', '0.4.0-alpha.3', '0.4.0-0', '0.5.0-alpha.1', '0.5.0-rc.1', '0.5.0', '1.0.0', '', '  ', 'v0.4.0', '0.4', '0.4.0-rc.01', 'garbage', null, undefined, 42]) {
    assert.equal(isSupportedDshVersion(bad), false, `expected ${String(bad)} rejected`)
  }
  assert.equal(satisfiesDshRange('4.3.0', '~4.3.0'), true)
  assert.equal(satisfiesDshRange('4.4.0', '~4.3.0'), false)
  assert.equal(satisfiesDshRange('0.4.2', '>=0.4.0 <0.5.0'), true)
})

test('A-01: checkMessagesGateCompat preserves structural and synchronous-abort tripwires', () => {
  const ext = { register() {}, registerHeader() {} }, log = { registerExclusion() {} }
  assert.equal(abortPropagates(), true)
  assert.deepEqual(checkMessagesGateCompat({ version: '0.4.0-rc.2', extensions: ext, sessionLog: log }), { ok: true })
  assert.deepEqual(checkMessagesGateCompat({ version: '0.4.15', extensions: ext }), { ok: true })
  assert.equal(rejectedGate({ version: '0.5.0', extensions: ext, sessionLog: log }).reason, 'unsupported_version')
  assert.equal(rejectedGate({ version: '0.4.0', extensions: ext, checkAbort: () => false }).reason, 'abort_not_synchronous')
  assert.equal(rejectedGate({ version: '0.4.0', extensions: { register() {} } }).reason, 'missing_extensions_api')
  assert.equal(rejectedGate({ version: '0.4.0', extensions: ext, sessionLog: {} }).reason, 'missing_session_log_api')
})

test('A-02: resolveEphemeralAuxSession mints bounded ephemeral IDs only for droppable sub-only aux', () => {
  const tr = resolvedSession({ purpose: 'translation', subscriptionOnly: true, nextSeq: () => 1 })
  assert.deepEqual(tr, {
    ok: true, sessionId: 'ephemeral-aux:translation:1', ephemeral: true,
    subscriptionOnly: true, allowOfficialFallback: false, persist: false, untilOffsetMs: 0,
  })
  assert.equal(isEphemeralAuxSessionId(tr.sessionId), true)
  assert.equal(resolvedSession({ purpose: 'timeline-report', nextSeq: () => 1_000_000_001 }).sessionId, 'ephemeral-aux:timeline-report:1')
  assert.equal(resolvedSession({ purpose: 'session-title', nextSeq: () => 9 }).sessionId, 'ephemeral-aux:session-title:9')
  const custom = resolvedSession({
    purpose: 'very-long-auxiliary-background-summary-purpose-name',
    allowedPurposes: new Set(['very-long-auxiliary-background-summary-purpose-name']), nextSeq: () => 7,
  })
  assert.equal(custom.sessionId, 'ephemeral-aux:very-long-auxiliary-back:7')
  assert.deepEqual(resolveEphemeralAuxSession({ sessionId: 'sess-real-1' }), {
    ok: true, sessionId: 'sess-real-1', ephemeral: false, subscriptionOnly: false, allowOfficialFallback: true, persist: true,
  })
})

test('A-02: resolveEphemeralAuxSession rejects missing sessionId on interactive/blocking/paid calls', () => {
  for (const input of [
    {}, { sessionId: '   ' }, { purpose: 'compaction' }, { purpose: 'auto-review' },
    { purpose: 'Auto-Review', allowedPurposes: new Set(['auto-review']) }, { purpose: 'chat' },
    { purpose: 'translation', subscriptionOnly: false }, { purpose: 'translation', allowOfficialFallback: true },
    { purpose: 'timeline-report', droppable: false },
  ]) {
    const res = resolveEphemeralAuxSession(input)
    assert.ok(!res.ok)
    assert.equal(res.code, LIVE_NO_SESSION_CODE)
  }
})

test('A-06: getCordisRemote supports Cordis 4.3/5.0 colon, 4.2 dot fallback, and null guards', () => {
  const colonSvc = { kind: 'colon' }, dotSvc = { kind: 'dot' }
  assert.deepEqual(cordisRemoteKeys('smartFlashSimulation'), ['remote:smartFlashSimulation', 'remote.smartFlashSimulation'])
  assert.deepEqual(cordisRemoteKeys('remote.settings'), ['remote:settings', 'remote.settings'])
  const ctxBoth = { get: (k: string) => (k === 'remote:settings' ? colonSvc : k === 'remote.settings' ? dotSvc : undefined) }
  assert.equal(getCordisRemote(ctxBoth, 'settings'), colonSvc)
  const ctxDotOnly = { get: (k: string) => { if (k.includes(':')) throw new Error('4.2 no colon'); return k === 'remote.llm' ? dotSvc : undefined } }
  assert.equal(getCordisRemote(ctxDotOnly, 'remote:llm'), dotSvc)
  for (const [ctx, ns] of [[null, 'settings'], [undefined, 'settings'], [{}, 'settings'], [ctxBoth, ''], [ctxBoth, 'remote:'], [ctxBoth, 'missing']] satisfies [CordisGetterContext | null | undefined, string][]) {
    assert.equal(getCordisRemote(ctx, ns), undefined)
  }
})

test('A-07 & A-11: normalizeOfferedEfforts, OFFERED_COMPAT_FIELDS (Google), and isChatCatalogModel', () => {
  assert.deepEqual(normalizeOfferedEfforts({ reasoning: true, thinkingLevelMap: { low: 'low', high: 'high', max: 'max' } }), { off: null, low: 'low', high: 'high', max: 'max' })
  assert.deepEqual(normalizeOfferedEfforts({ reasoning: true, thinkingLevelMap: { off: null, low: 'low', high: 'high' } }), { low: 'low', high: 'high' })
  assert.deepEqual(normalizeOfferedEfforts({ reasoning: true, thinkingLevelMap: { off: 'none', low: 'low' } }), { off: 'none', low: 'low' })
  assert.equal(normalizeOfferedEfforts({ reasoning: false, thinkingLevelMap: { low: 'low' } }), undefined)
  assert.equal(normalizeOfferedEfforts({ reasoning: true, thinkingLevelMap: { off: '' } }), undefined)

  for (const api of ['google-generative-ai', 'google-vertex']) {
    assert.equal(OFFERED_COMPAT_FIELDS[api].has('thinkingConfig'), true)
    assert.equal(OFFERED_COMPAT_FIELDS[api].has('requiresToolCallId'), true)
    assert.equal(OFFERED_COMPAT_FIELDS[api].has('supportsStrictMode'), true)
  }
  assert.deepEqual(
    filterOfferedCompat('google-generative-ai', { thinkingConfig: { budget: 1024 }, requiresToolCallId: true, unknownField: 1, supportsStrictMode: undefined }),
    { thinkingConfig: { budget: 1024 }, requiresToolCallId: true },
  )
  assert.equal(isChatCatalogModel({ id: 'deepseek-v4.1-flash-1214' }), true)
  assert.equal(isChatCatalogModel({ id: 'deepseek-v4.1-flash-1214', type: 'chat' }), true)
  for (const bad of [{ id: 'img-1', type: 'image' }, { id: 'mod-1', type: 'classifier' }, { id: 'e-1', type: 'embedding' }, { id: '' }, {}, null, []]) {
    assert.equal(isChatCatalogModel(bad), false)
  }
})

test('A-05: host-locale-bridge maps zh*/non-zh, honors precedence, and follows live ctx.locale changes', () => {
  for (const [raw, want] of [['zh', 'zh'], ['zh-CN', 'zh'], ['zh_TW', 'zh'], ['en', 'en'], ['en-US', 'en'], ['ja', 'en'], ['de-DE', 'en'], ['fr', 'en'], ['123', undefined]]) {
    assert.equal(mapHostLocale(raw), want)
  }
  const makeStorage = (init: Record<string, string> = {}) => {
    const m = new Map(Object.entries(init))
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => m.set(k, v), removeItem: (k: string) => m.delete(k) }
  }
  assert.equal(resolveEffectiveLocale({ storage: makeStorage({ 'smart-flash.locale': 'zh' }), search: '?sfl_lang=en', env: { SMART_FLASH_LOCALE: 'en' }, hostLocale: 'ja' }), 'zh')
  assert.equal(resolveEffectiveLocale({ storage: makeStorage(), search: '?sfl_lang=en', env: { SMART_FLASH_LOCALE: 'zh' }, hostLocale: 'zh-CN' }), 'en')
  assert.equal(resolveEffectiveLocale({ storage: makeStorage(), search: '', env: { SMART_FLASH_LOCALE: 'en' }, hostLocale: 'zh' }), 'en')
  assert.equal(resolveEffectiveLocale({ storage: makeStorage(), search: '', env: {}, hostLocale: 'ja' }), 'en')

  let active = 'zh-CN'
  const subs = new Set<(snapshot?: DshLocaleSnapshot) => void>()
  const hostLocale = { getSnapshot: () => ({ active }), subscribe: (fn: (snapshot?: DshLocaleSnapshot) => void) => { subs.add(fn); return () => subs.delete(fn) } }
  const emitHost = (next: string) => { active = next; for (const fn of subs) fn({ active }) }
  const seen: string[] = []
  const bridge = createHostLocaleBridge({ get: (k: string) => (k === 'locale' ? hostLocale : undefined) }, { storage: makeStorage(), search: '', env: {} })
  bridge.subscribe((loc) => seen.push(loc))
  const sectionLabel = bridge.label('订阅线路', 'Subscription Routes')

  assert.equal(bridge.getLocale(), 'zh'); assert.equal(sectionLabel(), '订阅线路')
  emitHost('ja'); assert.equal(bridge.getLocale(), 'en'); assert.equal(sectionLabel(), 'Subscription Routes')
  emitHost('de'); assert.deepEqual(seen, ['en'])
  bridge.setOverride('zh'); assert.equal(bridge.isFollowingHost(), false)
  emitHost('fr'); assert.equal(bridge.getLocale(), 'zh')
  bridge.setOverride('auto'); assert.equal(bridge.isFollowingHost(), true); assert.equal(bridge.getLocale(), 'en')
  emitHost('zh'); assert.deepEqual(seen, ['en', 'zh', 'en', 'zh'])
  bridge.dispose(); assert.equal(subs.size, 0); emitHost('en'); assert.deepEqual(seen, ['en', 'zh', 'en', 'zh'])

  let onHandler: ((snapshot?: DshLocaleSnapshot) => void) | undefined
  const fallbackBridge = createHostLocaleBridge({ on: (_ev, fn) => { onHandler = fn; return () => { onHandler = undefined } } }, { storage: makeStorage(), search: '', env: {} })
  assert.equal(fallbackBridge.getLocale(), 'zh')
  assert.ok(onHandler)
  onHandler({ active: 'de' }); assert.equal(fallbackBridge.getLocale(), 'en')
  fallbackBridge.dispose(); assert.equal(onHandler, undefined)
})

test('A-09: settings-nav-bridge prefers native settingsNavigation and falls back cleanly to 0.3 DOM opener', async () => {
  const opened: unknown[] = []
  const ctxNative = { get: (k: string) => (k === 'settingsNavigation' ? { open: async (arg: unknown) => { opened.push(arg) } } : undefined) }
  assert.ok(getNativeSettingsNav(ctxNative))
  let fbCalls = 0
  const fb = async () => (++fbCalls, true)

  assert.deepEqual(await openHostSettings(ctxNative, { section: 'models', fallback: fb }), { ok: true, via: 'native', section: 'models' })
  assert.deepEqual(opened, [{ section: 'models' }]); assert.equal(fbCalls, 0)
  assert.deepEqual(await openHostSettings(ctxNative, { section: 'account', signedIn: false, fallback: fb }), { ok: true, via: 'fallback', section: 'account' })
  assert.equal(fbCalls, 1)

  const rFalse = await openHostSettings({ get: () => ({ open: () => false }) }, { section: 'models', fallback: fb })
  assert.deepEqual(rFalse, { ok: true, via: 'fallback', section: 'models' })
  const rThrow = await openHostSettings({ get: () => ({ open() { throw new Error('boom') } }) }, { section: 'account', fallback: fb })
  assert.equal(rThrow.ok, true); assert.equal(rThrow.via, 'fallback'); assert.match(String(rThrow.nativeError), /boom/)

  const opener = createSettingsNavOpener({ get: () => undefined }, fb)
  assert.equal(await opener({ section: 'models' }), true)
  assert.equal((await openHostSettings(ctxNative, { section: 'invalid' as never, fallback: fb })).ok, false)
  const ac = new AbortController(); ac.abort()
  assert.equal((await openHostSettings(ctxNative, { section: 'models', signal: ac.signal, fallback: fb })).ok, false)
})

test('A-03: verify-cordis-patch validates canonical patch and rejects legacy simulation or paid aux billing', () => {
  const goodRes = verifyCordisPatchFile(resolve(rootDir, 'cordis.patch.yml'))
  assert.equal(goodRes.ok, true); assert.deepEqual(goodRes.mountedIds, ['smart-flash-subscriptions']); assert.equal(goodRes.auxiliaryGuarded, true)

  const legacyRes = verifyCordisPatchContent('- insert:\n    - id: smart-flash-simulation\n      name: "dsh-smart-flash"\n')
  assert.equal(legacyRes.ok, false)
  assert.ok(legacyRes.errors.some((e) => e.code === 'LEGACY_SIMULATION_ID'))
  assert.ok(legacyRes.errors.some((e) => e.code === 'MISSING_AUXILIARY_MODEL_GUARD'))

  const baseMount = '- insert:\n    - id: smart-flash-subscriptions\n      name: "dsh-smart-flash"\n'
  assert.equal(verifyCordisPatchContent(`# ok\n${baseMount}- id: auxiliary-model\n  config: { candidates: [ ] }\n`).ok, true)
  assert.equal(verifyCordisPatchContent(`${baseMount}- id: auxiliary-model\n  config:\n    candidates:\n      - provider: deepseek-account\n`).errors[0].code, 'AUXILIARY_CANDIDATES_NOT_EMPTY')
  assert.equal(verifyCordisPatchContent(`${baseMount}- id: auxiliary-model\n  config:\n    nested:\n      candidates: []\n`).errors[0].code, 'AUXILIARY_CANDIDATES_NOT_EMPTY')
  assert.equal(verifyCordisPatchContent(`${baseMount}# - id: auxiliary-model\n#   config:\n#     candidates: []\n`).errors[0].code, 'MISSING_AUXILIARY_MODEL_GUARD')
  assert.equal(verifyCordisPatchContent(`${baseMount}- id: auxiliary-model\n  config:\n    candidates: []\n- id: auxiliary-model\n  config:\n    candidates: [deepseek-official]\n`).ok, false)
  assert.equal(verifyCordisPatchContent('').errors[0].code, 'EMPTY_PATCH')
})

const mount = '- insert:\n    - id: smart-flash-subscriptions\n      name: "dsh-smart-flash"\n'
const guard = '- id: auxiliary-model\n  config:\n    candidates: []\n'
const aux = (config: string) => mount + '- id: auxiliary-model\n  config: ' + config + '\n'
const paid = 'AUXILIARY_CANDIDATES_NOT_EMPTY', dup = 'DUPLICATE_YAML_KEY'
const legacy = 'LEGACY_SIMULATION_ID', syntax = 'UNSUPPORTED_YAML_SYNTAX'
for (const [label, patch, code] of [
  ['reordered override', mount + guard + '- config:\n    candidates:\n      - provider: deepseek-account\n  id: auxiliary-model\n', paid],
  ['reordered legacy', mount + guard + '- name: "@personal/smart-flash-simulation"\n  id: smart-flash-simulation\n', legacy],
  ['nested config', mount + '- id: auxiliary-model\n  other:\n    config:\n      candidates: []\n', paid],
  ['flow duplicate', aux('{ candidates: [], candidates: [{ provider: deepseek-account }] }'), dup],
  ['block duplicate', aux('\n    candidates: []\n    candidates:\n      - provider: deepseek-account'), dup],
  ['nested flow', aux('{ foo: { candidates: [] } }'), paid],
  ['nested insert identity', mount.replaceAll('smart-flash-subscriptions', 'smart-flash-simulation')
    .replace('dsh-smart-flash', 'smart-flash-simulation') + '      config:\n        id: smart-flash-subscriptions\n        name: "dsh-smart-flash"\n' + guard, legacy],
  ['flow model', aux('{ model: "deepseek-official/deepseek-flash", candidates: [] }'), 'AUXILIARY_MODEL_OVERRIDE'],
  ['block model', mount + guard + '    model: deepseek-official', 'AUXILIARY_MODEL_OVERRIDE'],
  ['multi-document', mount + guard + '---\n- id: auxiliary-model\n  config: { candidates: [deepseek-account] }', 'MULTI_DOCUMENT_YAML'],
  ['indentless candidates', aux('\n    candidates:\n    - provider: deepseek-account'), paid],
  ['merge', aux('\n    <<: *paid\n    candidates: []'), syntax],
  ['duplicate id', mount + guard + '  id: auxiliary-model', dup],
  ['duplicate config', mount + guard + '  config: { candidates: [] }', dup],
  ['duplicate name', mount + '      name: "dsh-smart-flash"\n' + guard, dup],
  ['incorrect package case', mount.replace('dsh-smart-flash', 'DSH-SMART-FLASH') + guard],
  ['quoted nonempty id padding', mount + guard.replace('auxiliary-model', '" auxiliary-model "')],
  ['reserved mount id', mount.replace('smart-flash-subscriptions', 'auxiliary-model') + guard],
  ['duplicate guard', mount + guard + guard],
  ['duplicate insert', mount + mount + guard],
  ['flow insert', mount + guard + '- insert: [{ id: smart-flash-simulation }]'],
  ['quoted override', mount + guard + '    "candidates": [deepseek-account]'],
  ['unexpected flow key', aux('{ candidates: [], x: { candidates: [] } }')],
  ['trailing content', mount + guard + '...\n- id: auxiliary-model'],
  ['bad indentation', mount + guard + '   model: automatic'],
  ['scalar hiding second item', mount + guard + '- note: |\n    id: smart-flash-simulation'],
]) {
  test('P0-3 rejects ' + label, () => {
    const res = verifyCordisPatchContent(patch)
    assert.equal(res.ok, false)
    assert.equal(res.auxiliaryGuarded, false)
    if (code) assert.ok(res.errors.some((e) => e.code === code), JSON.stringify(res.errors))
    if (label === 'nested insert identity') assert.ok(res.errors.some((e) => e.code === 'MISSING_SMART_FLASH_MOUNT'))
  })
}

test('P0-3 accepts direct reordered keys, empty flow arrays and automatic models', () => {
  for (const patch of [
    '---\n' + mount + '- config:\n    model: automatic\n    candidates: []\n  id: auxiliary-model\n',
    "- insert:\n    - name: 'dsh-smart-flash'\n      id: smart-flash-subscriptions\n" +
      "- id: 'auxiliary-model'\n  config: { candidates: [ ], model: 'automatic' } # safe\n...\n",
  ]) {
    const result = verifyCordisPatchContent(patch)
    assert.equal(result.ok, true)
    assert.equal(result.auxiliaryGuarded, true)
  }
})

test('P0-4 keeps real sessions subscription-only for every auxiliary purpose', () => {
  for (const purpose of ['auto-review', 'compaction', 'translation', 'custom-aux', ' Auto-Review ']) {
    for (const flags of [{}, { allowOfficialFallback: true, subscriptionOnly: false }]) {
      assert.deepEqual(resolveEphemeralAuxSession({ sessionId: 's1', purpose, ...flags }), {
        ok: true, sessionId: 's1', ephemeral: false, persist: true, subscriptionOnly: true, allowOfficialFallback: false,
      })
    }
  }
})

test('P0-4 trims ephemeral IDs and preserves zero timeout on re-entry', () => {
  const minted = resolvedSession({ purpose: 'translation', nextSeq: () => 1 })
  for (const sessionId of [' ephemeral-aux:translation:1', minted.sessionId, '\t' + minted.sessionId + ' ']) {
    assert.equal(isEphemeralAuxSessionId(sessionId), true)
    assert.equal(resolveEphemeralAuxSession({ sessionId }).ok, false)
    assert.deepEqual(resolveEphemeralAuxSession({ sessionId, purpose: 'translation' }), minted)
  }
  const purpose = '12345678901234567890123-abc'
  const custom = resolvedSession({ purpose, allowedPurposes: new Set([purpose]) })
  assert.equal(isEphemeralAuxSessionId(custom.sessionId), true)
})

test('P0-4 preserves explicit zero on a real session', () => {
  const res = resolvedSession({ sessionId: ' s1 ', purpose: 'translation', untilOffsetMs: 0 })
  assert.equal(res.untilOffsetMs, 0)
  assert.equal(res.sessionId, 's1')
})

test('P0-4 rejects malformed reserved IDs', () => {
  for (const sessionId of ['ephemeral-aux:', ' ephemeral-aux:bad', 'ephemeral-aux :translation:1', 'EPHEMERAL-AUX:translation:1', 'ephemeral-aux:translation:0']) {
    assert.equal(isEphemeralAuxSessionId(sessionId), false)
    const result = resolveEphemeralAuxSession({ sessionId })
    assert.ok(!result.ok)
    assert.equal(result.code, LIVE_NO_SESSION_CODE)
  }
})

test('P1-4 rejects prereleases at a stable exclusive upper bound', () => {
  for (const v of ['0.5.0-alpha.1', '0.5.0-rc.1', '0.5.0-0']) assert.equal(satisfiesDshRange(v, '>=0.4.0 <0.5.0'), false)
  assert.equal(satisfiesDshRange('0.5.0-alpha.1', '>=0.4.0 <0.5.0-beta.1'), true)
})

test('P1-4 parses spaced operators and rejects unsafe integers', () => {
  assert.equal(satisfiesDshRange('0.4.0', '>= 0.4.0 < 0.5.0'), true)
  for (const v of ['99999999999999999999.0.0', '0.4.0-rc.9007199254740992']) assert.equal(parseSemver(v), undefined)
})

test('P1-4 accepts a missing session log and handles null options', () => {
  const ext = { register() {}, registerHeader() {} }
  assert.deepEqual(checkMessagesGateCompat({ version: '0.4.0', extensions: ext, sessionLog: null }), { ok: true })
  assert.equal(rejectedGate(null).reason, 'unsupported_version')
})

test('P1-4 ignores inherited provider keys', () => {
  for (const key of ['toString', '__proto__', 'constructor']) assert.equal(filterOfferedCompat(key, { a: 1 }), undefined)
  assert.equal(Object.getPrototypeOf(OFFERED_COMPAT_FIELDS), null)
})

test('P1-5 maps POSIX and BCP-47 locale tags', () => {
  for (const [raw, want] of [
    ['en_US.UTF-8', 'en'], ['en-GB', 'en'], ['ja_JP.UTF-8', 'en'], ['fr-FR', 'en'], ['zh-Hant-TW', 'zh'],
    ['fr_FR.ISO-8859-1@euro', 'en'], ['zh_CN.UTF-8', 'zh'], ['C', 'en'], ['C.UTF-8', 'en'], ['POSIX', 'en'],
  ]) {
    assert.equal(mapHostLocale(raw), want, raw)
    assert.equal(resolveEffectiveLocale({ hostLocale: raw }), want)
  }
})

test('P1-5 disposed overrides neither write storage nor emit changes', () => {
  const calls: string[] = []
  const storage = { setItem: () => calls.push('set'), removeItem: () => calls.push('remove') }
  const bridge = createHostLocaleBridge(null, { storage, search: '', env: {}, onChange: (loc) => calls.push(loc) })
  bridge.dispose()
  const results = [bridge.setOverride('en'), bridge.setOverride('auto')]
  assert.deepEqual(calls, [])
  assert.deepEqual(results, ['zh', 'zh'])
})

test('P1-5 falls back to locale/change when host subscription throws', () => {
  let handler: ((snapshot?: DshLocaleSnapshot) => void) | undefined
  const bridge = createHostLocaleBridge({
    locale: { getSnapshot: () => ({ active: 'zh-CN' }), subscribe() { throw new Error('broken subscribe') } },
    on(event, fn) { assert.equal(event, 'locale/change'); handler = fn; return () => { handler = undefined } },
  }, { storage: null, search: '', env: {} })
  assert.ok(handler)
  handler({ active: 'en_US.UTF-8' })
  assert.equal(bridge.getLocale(), 'en')
  bridge.dispose()
  assert.equal(handler, undefined)
})

for (const via of ['native', 'fallback', 'fallback rejection']) {
  test('P2-4 honors abort while awaiting ' + via, async () => {
    const ac = new AbortController()
    const calls: string[] = []
    const open = async () => { calls.push('native'); ac.abort(); return true }
    const fallback = async () => {
      calls.push('fallback')
      ac.abort()
      if (via === 'fallback rejection') throw new Error('aborted')
      return true
    }
    const ctx = via === 'native' ? { settingsNavigation: { open } } : null
    const res = await openHostSettings(ctx, { section: 'models', signal: ac.signal, fallback })
    assert.deepEqual(res, { ok: false, via: 'none', section: 'models' })
    assert.deepEqual(calls, [via === 'native' ? 'native' : 'fallback'])
  })
}
