/** One result of a DSH version as a page (HTML) or as an issue (Markdown), in Chinese or English. */
const s = n => n === 1 ? '' : 's'
const WORDS = {
  zh: {
    ok: v => `DSH ${v}：能用`, blocked: v => `DSH ${v}：能跑，但用户装不上`, broken: v => `DSH ${v}：有东西坏了`, unknown: v => `DSH ${v}：这次没测成`,
    base: b => `和 DSH ${b} 逐条比`, tags: t => `npm 标签 ${t.join('、')}`, commit: c => `插件提交 ${c}`,
    allSame: (n, b) => `${n} 条测试，没有一条变坏（和 ${b} 比）。`, someBroken: (n, t, b) => `${t} 条测试里有 ${n} 条在 ${b} 上能过，在这一版过不了。`,
    unloaded: n => `有 ${n} 个测试文件两版都加载不了，里面的测试这次没测到。`, unloadedHead: n => `没测到的 ${n} 个文件`,
    typesOk: '类型检查没有新错误。', typesBad: n => `类型检查多出 ${n} 个错误。`,
    usesNone: '我们用到的 DSH 接口一处没变。', usesSome: (g, c) => `我们用到的 DSH 接口${[g && `没了 ${g} 处`, c && `改了 ${c} 处`].filter(Boolean).join('、')}。`,
    installs: r => `DSH 会让用户装，package.json 里写的范围是 ${r}。`, refuses: r => `DSH 会拒绝安装，已经装了的也会在启动时被停用。package.json 的 engines.dsh 写的是 ${r}，不含这一版。测的时候临时放宽过，别的都按放宽后的结果写。要让用户装上，得把 package.json 的 engines.dsh 和 @deepseek-ai 各包的范围、subscription/dsh-compat.mjs 的 DSH_SUPPORTED_RANGE 一起放宽，再发一版。`,
    brokenHead: '坏了什么', count: n => `${n} 条测试`, typeCount: n => `${n} 个类型错误`, sure: '坏在这个接口', maybe: '可能和它有关', noBlame: '看不出是哪个接口',
    more: n => `还有 ${n} 条`, usedAt: '我们在这里用到', goneTests: n => `有 ${n} 条测试在这一版没有跑出来`, withFiles: n => `另有 ${n} 条测试，因为所在的文件加载不了，没有跑`,
    changesHead: '这一版改了哪些我们用到的东西', gone: '没了', changed: '改了', added: '多了，我们还没用', docs: '说明文字改了', was: '原来', now: '现在',
    pkgGone: '整个包没了', entries: '少了这些入口', plugin: '插件说明改了', notOnNpm: '我们依赖的包，npm 上没有这一版的', nothing: '没有。',
    restHead: '别的', flaky: n => `${n} 条第一次没过，重跑过了，不算坏`, both: (n, b) => `${n} 条在 ${b} 上也过不了，和这一版无关`, bothWide: '里面有专门查版本范围的测试，范围临时放宽以后必然过不了', fixed: (n, b) => `${n} 条在 ${b} 上过不了，这一版过了`,
    here: n => `${n} 个文件只能在 Windows 上跑，这次没跑`, scope: '只跑了单元测试和类型检查，没有开真的 DSH 窗口。', why: '停在', code: '代码',
  },
  en: {
    ok: v => `DSH ${v} works`, blocked: v => `DSH ${v} works, but users cannot install the plugin on it`, broken: v => `DSH ${v} breaks something`, unknown: v => `DSH ${v} could not be tested`,
    base: b => `Compared with DSH ${b}, test by test`, tags: t => `npm tags: ${t.join(', ')}`, commit: c => `plugin commit ${c}`,
    allSame: (n, b) => `${n} tests ran and none got worse than on ${b}.`, someBroken: (n, t, b) => `${n} of ${t} tests pass on ${b} and fail on this version.`,
    unloaded: n => `${n} test file${s(n)} could not be loaded on either version, so the tests inside did not run.`, unloadedHead: n => `Not run: ${n} file${s(n)}`,
    typesOk: 'Type checks show no new errors.', typesBad: n => `Type checks show ${n} new error${s(n)}.`,
    usesNone: 'Nothing we use in DSH changed.', usesSome: (g, c) => `Of the DSH interfaces we use, ${[g && `${g} ${g === 1 ? 'is' : 'are'} gone`, c && `${c} changed`].filter(Boolean).join(' and ')}.`,
    installs: r => `DSH accepts the plugin. The range in package.json is ${r}.`, refuses: r => `DSH refuses to install the plugin and disables it at startup if it is already installed. engines.dsh in package.json is ${r}, which leaves this version out. It was widened for this test only. To let people install the plugin, widen engines.dsh and the @deepseek-ai peer ranges in package.json together with DSH_SUPPORTED_RANGE in subscription/dsh-compat.mjs, and publish a release.`,
    brokenHead: 'What broke', count: n => `${n} test${s(n)}`, typeCount: n => `${n} type error${s(n)}`, sure: 'caused by this interface', maybe: 'possibly related', noBlame: 'no interface identified',
    more: n => `and ${n} more`, usedAt: 'We use it in', goneTests: n => `${n} test${s(n)} did not show up on this version`, withFiles: n => `${n} more test${s(n)} did not run because the file failed to load`,
    changesHead: 'What changed in the parts of DSH we use', gone: 'Gone', changed: 'Changed', added: 'New, not used by us yet', docs: 'Documentation changed', was: 'Before', now: 'Now',
    pkgGone: 'The whole package is gone', entries: 'These entry points are gone', plugin: 'The plugin manifest changed', notOnNpm: 'Packages we depend on that npm does not have in this version', nothing: 'Nothing.',
    restHead: 'Also', flaky: n => `Not counted: ${n} test${s(n)} failed once and passed when run again`, both: (n, b) => `Not caused by this version: ${n} test${s(n)} failing on ${b} too`, bothWide: 'Some of them check the supported range itself and have to fail once it is widened', fixed: (n, b) => `Failing on ${b} and passing here: ${n} test${s(n)}`,
    here: n => `Not run, needs Windows: ${n} file${s(n)}`, scope: 'Only unit tests and type checks ran. No real DSH window was opened.', why: 'Stopped at', code: 'code',
  },
}

/** Only the part of two declarations that differs, with a little around it. */
export function excerpt(before, after, around = 6) {
  const a = before.split(' '), b = after.split(' ')
  let head = 0, tail = 0
  while (head < a.length && a[head] === b[head]) head++
  while (tail < Math.min(a.length, b.length) - head && a.at(-1 - tail) === b.at(-1 - tail)) tail++
  const cut = words => (head > around ? '… ' : '') + words.slice(Math.max(0, head - around), words.length - Math.max(0, tail - around)).join(' ') + (tail > around ? ' …' : '')
  return [cut(a), cut(b)].map(text => text.length > 600 ? text.slice(0, 600) + ' …' : text)
}

/** @returns 'ok' | 'blocked' | 'broken' | 'unknown' */
export function verdictOf(r) {
  if (r.stopped) return 'unknown'
  if (r.uses.missing.length || r.types.length || r.tests.broken || r.tests.gone.length) return 'broken'
  return r.installs ? 'ok' : 'blocked'
}

export const titleOf = (r, lang) => WORDS[lang][verdictOf(r)](r.version)

/** The content as blocks: { h } heading, { p } text, { item, tag, notes, code } one finding. */
function blocks(r, lang) {
  const w = WORDS[lang], out = [], short = id => id.replace('#', ' · ')
  if (r.stopped) return [{ p: w.why + ' ' + r.stopped }]
  const { tests, types, uses } = r
  out.push({ p: tests.broken ? w.someBroken(tests.broken, tests.total, r.base) : w.allSame(tests.passed, r.base) })
  if (tests.unloadable.length) out.push({ p: w.unloaded(tests.unloadable.length), bad: true })
  out.push({ p: types.length ? w.typesBad(types.length) : w.typesOk })
  out.push({ p: uses.gone.length || uses.changed.length ? w.usesSome(uses.gone.length, uses.changed.length) : w.usesNone })
  out.push({ p: r.installs ? w.installs(r.range) : w.refuses(r.range), bad: !r.installs })

  const everyUse = [...uses.gone, ...uses.changed]
  const usedAt = id => { const u = everyUse.find(x => x.id === id); return u ? [w.usedAt + ' ' + u.at.slice(0, 4).join(', ') + (u.at.length > 4 ? ' …' : '')] : [] }
  if (tests.broken || types.length || tests.gone.length || uses.missing.length) {
    out.push({ h: w.brokenHead })
    for (const name of uses.missing) out.push({ item: name, tag: w.notOnNpm })
    const causes = new Map()
    const cause = blame => {
      const key = blame ? blame.id + (blame.sure ? '' : '?') : ''
      if (!causes.has(key)) causes.set(key, { blame, groups: [], types: [] })
      return causes.get(key)
    }
    for (const g of tests.groups) cause(g.blame).groups.push(g)
    for (const e of types) cause(e.blame).types.push(e)
    const size = c => c.groups.reduce((n, g) => n + g.tests.length, 0)
    for (const c of [...causes.values()].sort((a, b) => (b.blame?.sure ?? 0) - (a.blame?.sure ?? 0) || size(b) - size(a))) {
      const n = size(c), notes = [[n && w.count(n), c.types.length && w.typeCount(c.types.length)].filter(Boolean).join(lang === 'zh' ? '，' : ', ')]
      if (c.blame) notes.push(...usedAt(c.blame.id))
      const code = [...c.types.slice(0, 3).map(e => (e.file ? e.file + ':' + e.line + '  ' + e.code + '  ' : '') + e.text),
        ...c.groups.slice(0, 3).flatMap(g => [g.why, ...g.tests.slice(0, 2).map(t => '    ' + t.slice(0, 200)), ...g.tests.length > 2 ? ['    ' + w.more(g.tests.length - 2)] : []])]
      if (c.groups.length > 3) code.push(w.more(c.groups.slice(3).reduce((m, g) => m + g.tests.length, 0)))
      out.push({ item: c.blame ? short(c.blame.id) : w.noBlame, tag: c.blame ? (c.blame.sure ? w.sure : w.maybe) : '', notes, code, bad: true })
    }
    if (tests.gone.length) out.push({ item: w.goneTests(tests.gone.length), code: tests.gone.slice(0, 5) })
    if (tests.lostWithFiles) out.push({ item: w.withFiles(tests.lostWithFiles) })
  }

  out.push({ h: w.changesHead })
  const at = out.length
  for (const u of uses.gone) out.push({ item: short(u.id), tag: w.gone, notes: usedAt(u.id), code: [u.before.slice(0, 600)], bad: true })
  for (const u of uses.changed) {
    const [a, b] = u.after === undefined ? [u.before.slice(0, 600)] : excerpt(u.before, u.after)
    out.push({ item: short(u.id), tag: w.changed, notes: usedAt(u.id), code: [w.was + '  ' + a, ...b === undefined ? [] : [w.now + '  ' + b]] })
  }
  for (const p of uses.packages) {
    if (p.what !== 'plugin') { out.push({ item: p.pkg, tag: p.what === 'gone' ? w.pkgGone : w.entries, code: p.lost }); continue }
    out.push({ item: p.pkg, tag: w.plugin, code: [...p.before.map(l => w.was + '  ' + l), ...p.after.map(l => w.now + '  ' + l)] })
  }
  for (const u of uses.added) out.push({ item: short(u.id), tag: w.added, code: u.members.slice(0, 6).map(m => m.slice(0, 200)) })
  for (const u of uses.docs) { const [a, b] = excerpt(u.before, u.after, 12); out.push({ item: short(u.id), tag: w.docs, code: [w.was + '  ' + a, w.now + '  ' + b] }) }
  if (out.length === at) out.push({ p: w.nothing })

  out.push({ h: w.restHead })
  if (tests.flaky.length) out.push({ item: w.flaky(tests.flaky.length), code: tests.flaky.slice(0, 5).map(f => f.key) })
  if (tests.both.length) out.push({ item: w.both(tests.both.length, r.base), notes: r.installs ? [] : [w.bothWide], code: tests.both.slice(0, 5).map(f => f.key).concat(tests.both.length > 5 ? w.more(tests.both.length - 5) : []) })
  if (tests.unloadable.length) out.push({ item: w.unloadedHead(tests.unloadable.length), code: tests.unloadable.slice(0, 6).map(f => f.key.split(' | ')[0] + '  ' + f.why.slice(0, 160)).concat(tests.unloadable.length > 6 ? w.more(tests.unloadable.length - 6) : []) })
  if (tests.fixed) out.push({ p: w.fixed(tests.fixed, r.base) })
  if (r.notHere?.length) out.push({ item: w.here(r.notHere.length), code: r.notHere })
  out.push({ p: w.scope })
  return out
}

const facts = (r, lang) => { const w = WORDS[lang]; return [w.base(r.base), r.tags?.length && w.tags(r.tags), r.commit && w.commit(r.commit.slice(0, 7)), r.date].filter(Boolean) }

/** Text of others (package names, error messages) stays inside code, so that it can neither mention anyone nor add markup. */
export function markdown(r, lang) {
  const code = lines => { const text = lines.join('\n'), fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(m => m[0].length + 1))); return fence + 'text\n' + text + '\n' + fence }
  const tick = text => '`' + text.replaceAll('`', "'") + '`'
  return [facts(r, lang).join(' · '), ...blocks(r, lang).map(b => b.h ? '### ' + b.h : b.p ? b.p
    : [`**${/^[\w@/.-]+( · .+)?$/.test(b.item) ? tick(b.item) : b.item}**${b.tag ? ' — ' + b.tag : ''}`, ...b.notes ?? [], ...b.code?.length ? [code(b.code)] : []].join('\n\n'))].join('\n\n') + '\n'
}

const escape = text => String(text).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
const STYLE = `:root{color-scheme:light dark;--ink:#1c2430;--soft:#5b6675;--line:#dfe4ea;--page:#fff;--code:#f5f7f9;--ok:#13795b;--bad:#b3261e;--wait:#8a5a00}
@media(prefers-color-scheme:dark){:root{--ink:#e6eaf0;--soft:#9aa6b5;--line:#2f3742;--page:#14181e;--code:#1c222a;--ok:#5fd0a8;--bad:#ff8a80;--wait:#f0c060}}
body{margin:0;background:var(--page);color:var(--ink);font:16px/1.7 "Segoe UI","Microsoft YaHei UI","PingFang SC",sans-serif}
main{max-width:860px;margin:0 auto;padding:40px 20px 64px}h1{font-size:28px;line-height:1.3;margin:0 0 6px;text-wrap:balance}h2{font-size:18px;margin:36px 0 10px;padding-top:18px;border-top:1px solid var(--line)}
.ok h1{color:var(--ok)}.broken h1{color:var(--bad)}.blocked h1,.unknown h1{color:var(--wait)}.facts{color:var(--soft);font-size:14px;margin:0 0 22px}p{margin:6px 0}p.bad{color:var(--bad)}
section{margin:16px 0}section b{font-weight:600;overflow-wrap:anywhere}section span{color:var(--soft);font-size:14px;margin-left:8px}section.bad span{color:var(--bad)}.note{color:var(--soft);font-size:14px;overflow-wrap:anywhere}
pre{background:var(--code);border-radius:8px;padding:10px 14px;margin:6px 0;font:13px/1.6 Consolas,ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere}`

/** One page for one or more versions. */
export function page(list, lang = 'zh') {
  const body = list.map(r => `<main class="${verdictOf(r)}"><h1>${escape(titleOf(r, lang))}</h1><p class="facts">${escape(facts(r, lang).join(' · '))}</p>` + blocks(r, lang).map(b =>
    b.h ? `<h2>${escape(b.h)}</h2>` : b.p ? `<p${b.bad ? ' class="bad"' : ''}>${escape(b.p)}</p>`
      : `<section${b.bad ? ' class="bad"' : ''}><b>${escape(b.item)}</b>${b.tag ? `<span>${escape(b.tag)}</span>` : ''}${(b.notes ?? []).filter(Boolean).map(n => `<div class="note">${escape(n)}</div>`).join('')}${b.code?.length ? `<pre>${escape(b.code.join('\n'))}</pre>` : ''}</section>`).join('\n') + '</main>').join('\n')
  return `<!doctype html><html lang="${lang === 'zh' ? 'zh-CN' : 'en'}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(list.map(r => titleOf(r, lang)).join(' / '))}</title><style>${STYLE}</style><body>${body}</body></html>\n`
}
