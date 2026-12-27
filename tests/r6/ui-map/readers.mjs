/** 读界面：纯函数，参数只有 (doc, UI)。同一份代码，单测里直接调，真窗里由 actions.mjs 转成文字送进页面跑，
 * 所以函数里不许用外面的变量，也不许 import。找不到的东西返回 null，由调用的考题判对错，这里不猜、不兜底。 */
export function readChip(doc, UI) {
  const t = doc.querySelector(UI.trigger)
  if (!t) return null
  const text = el => (el ? (el.innerText ?? el.textContent ?? '') : '').replace(/\s+/g, ' ').trim()
  const shown = el => Boolean(el && el.getClientRects().length && doc.defaultView.getComputedStyle(el).visibility !== 'hidden')
  const word = t.querySelector(UI.chipWord), wait = t.getAttribute('data-sfl-waiting')
  return {
    selected: t.getAttribute('data-sfl-selected') === 'true',
    pick: t.getAttribute('data-sfl-pick'),
    waiting: wait, waitUntil: wait ? (/\d{2}:\d{2}/.exec(word?.textContent ?? '')?.[0] ?? null) : null,
    inFlight: t.getAttribute('data-sfl-inflight'),
    official: t.getAttribute('data-sfl-payg') === 'true', officialText: text(t.querySelector(UI.chipOfficial)) || null,
    diff: t.getAttribute('data-sfl-diff') === 'true',
    cells: [...t.querySelectorAll(UI.cell)].map(c => ({ account: c.getAttribute('data-sfl-cell'), kind: c.getAttribute('data-kind') })),
    word: word ? { text: text(word) || (word.textContent ?? '').trim(), tone: word.getAttribute('data-tone'), shown: shown(word) } : null,
    dot: t.querySelector(UI.chipDot)?.getAttribute('data-tone') ?? null,
    text: text(t), speech: t.getAttribute('aria-label') ?? '',
  }
}

export function readPanel(doc, UI) {
  const p = doc.querySelector(UI.panel)
  if (!p) return null
  const text = el => (el ? (el.innerText ?? el.textContent ?? '') : '').replace(/\s+/g, ' ').trim()
  const one = k => text(p.querySelector(UI[k])) || null
  const row = p.querySelector(UI.officialRow), sw = row?.querySelector('[role="switch"]')
  const issue = p.querySelector(UI.issue)
  return {
    page: p.getAttribute('data-sfl-page'), status: one('status'), autoNext: one('autoNext'), hostNote: one('hostNote'),
    issue: issue ? { kind: issue.getAttribute('data-sfl-kind'), text: text(issue) } : null,
    routes: [...p.querySelectorAll(UI.route)].map(b => ({ route: b.getAttribute('data-sfl-route'), picked: b.getAttribute('aria-pressed') === 'true',
      locked: b.getAttribute('aria-disabled') === 'true', state: b.getAttribute('data-sfl-meter-state'), speech: b.getAttribute('aria-label') })),
    lines: [...p.querySelectorAll(UI.line)].map(l => {
      const columns = [...l.querySelectorAll(UI.column)].map(text).filter(Boolean)
      return { line: l.getAttribute('data-sfl-line'), mode: l.getAttribute('data-sfl-mode'), pool: text(l.querySelector(UI.pool)) || null, columns,
        accounts: [...l.querySelectorAll(UI.account)].map(a => ({ account: a.getAttribute('data-sfl-account'), kind: a.getAttribute('data-kind'),
          left: a.getAttribute('data-sfl-left'), word: text(a.querySelector(UI.accountWord)) || null, money: text(a.querySelector(UI.money)) || null,
          windows: [...a.querySelectorAll(UI.window)].map(text) })) }
    }),
    inFlight: one('inFlight'), waiting: one('waiting'), lastUsed: one('lastUsed'),
    official: row ? { on: sw?.getAttribute('aria-checked') === 'true', text: one('officialText'), error: one('officialError') } : null,
    setup: { empty: Boolean(p.querySelector(UI.setupEmpty)), add: one('setupAdd') }, primaryButtons: p.querySelectorAll(UI.primary).length,
  }
}

export function readManage(doc, UI) {
  const p = doc.querySelector(UI.panel)
  if (!p || p.getAttribute('data-sfl-page') !== 'endpoints') return null
  const text = el => (el ? (el.innerText ?? el.textContent ?? '') : '').replace(/\s+/g, ' ').trim()
  const picked = p.querySelector(UI.compaction)?.querySelector(UI.compactionChoice + '[aria-pressed="true"]')
  const share = [...p.querySelectorAll(UI.shareMode)].find(b => b.getAttribute('aria-checked') === 'true' || b.getAttribute('aria-pressed') === 'true' || b.checked)
  return { compaction: picked?.getAttribute('data-sfl-preset') ?? null, total: text(p.querySelector(UI.totalSummary)) || null,
    share: share?.getAttribute('data-sfl-share-mode') ?? null, monthUsed: [...p.querySelectorAll(UI.shareUsed)].map(text),
    notSaved: [...p.querySelectorAll(UI.notSaved)].map(text) }
}
