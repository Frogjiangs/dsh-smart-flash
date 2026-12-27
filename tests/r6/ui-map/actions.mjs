/** 抽象动作：考题只说要做什么，怎么点、怎么确认都在这里。每个动作都确认真的生效；不行就抛 UiError 说清是哪个元素、哪一步，
 * 不返回 false，也不悄悄往下走。page 是各脚本自己的 CDP 连接，只用 page.eval(表达式) 和 page.send(方法, 参数)。 */
import { UI, HOST, at as one } from './map.mjs'
import * as readers from './readers.mjs'

export class UiError extends Error {}
const q = JSON.stringify

export function createUi(page, { sleep = ms => new Promise(r => setTimeout(r, ms)), log = () => {} } = {}) {
  const read = name => page.eval(`(${readers[name].toString()})(document, ${q(UI)})`)
  const until = async (what, test, ms, every = 120) => {
    for (const end = performance.now() + ms; ;) {
      const v = await test()
      if (v) return v
      if (performance.now() >= end) throw new UiError(`${what}：等了 ${ms} ms 没等到`)
      await sleep(every)
    }
  }
  /** 像人一样点（鼠标事件）：被别的东西挡住时抛错，不用 el.click() 绕过去。 */
  const press = async (what, selector, within = '') => {
    const at = await page.eval(`(() => {
      const root = ${within ? `document.querySelector(${q(within)})` : 'document'};
      const hit = root?.querySelector(${q(selector)});
      if (!hit) return { why: '页面上没有' };
      hit.scrollIntoView({ block: 'center', inline: 'nearest' });
      const r = hit.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
      if (!r.width || !r.height) return { why: '有，但看不见' };
      const top = document.elementFromPoint(x, y);
      if (top && !hit.contains(top) && !top.contains(hit)) return { why: '被挡住：' + top.tagName + '.' + top.className };
      return { x, y };
    })()`)
    if (at?.why ?? !at) throw new UiError(`${what}：${selector} ${at?.why ?? '读不到'}`)
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased'])
      await page.send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }) })
  }
  /** 点一下，等结果出现；没出现就再点，最多 3 次（面板忙的时候点击会被忽略）。 */
  const pressUntil = async (what, selector, test, { ms = 3000, tries = 3, within } = {}) => {
    for (let i = 1; ; i++) {
      await press(what, selector, within)
      try { return await until(what, test, ms) } catch (e) {
        if (!(e instanceof UiError)) throw e
        if (i >= tries) throw new UiError(`${what}：点了 ${tries} 次都没生效`)
        log(`${what}：第 ${i} 次没生效，再点`)
      }
    }
  }
  const ui = {
    readChip: () => read('readChip'), readPanel: () => read('readPanel'), readManage: () => read('readManage'),
    /** 等小条变成某个样子，返回读数和用了多少毫秒。 */
    async waitChip(what, test, ms) { const t0 = performance.now(), chip = await until(what, async () => { const c = await ui.readChip(); return c && test(c) ? c : null }, ms); return { chip, ms: Math.round(performance.now() - t0) } },
    async openPanel() { await until('输入栏小条', ui.readChip, 10_000); if (!await ui.readPanel()) await pressUntil('打开面板', UI.trigger, ui.readPanel, { ms: 6000 }); return ui.readPanel() },
    async closePanel() { if (await ui.readPanel()) await pressUntil('关面板', UI.close, async () => !await ui.readPanel(), { within: UI.panel }) },
    async openManage() {
      if ((await ui.openPanel()).page === 'endpoints') return ui.readManage()
      await until('管理页入口', () => page.eval(`Boolean(document.querySelector(${q(UI.panel)})?.querySelector(${q(UI.manageEntry)}))`), 10_000)
      return pressUntil('打开管理页', UI.manageEntry, ui.readManage, { within: UI.panel })
    },
    async backToMain() { if ((await ui.openPanel()).page === 'main') return; await pressUntil('回主面板', UI.back, async () => (await ui.readPanel())?.page === 'main', { within: UI.panel }) },
    /** 选线路。选上以后产品会自己关面板，所以看小条的 pick 确认。 */
    async pickRoute(route) {
      await ui.backToMain()
      const choice = async () => (await ui.readPanel())?.routes.find(r => r.route === route)
      if (!await choice()) throw new UiError(`选线路：面板上没有 ${route}`)
      await until('选线路：面板一直在忙', async () => !(await choice())?.locked, 15_000)
      const picked = async () => (await ui.readChip())?.pick === route
      if (!await picked()) await pressUntil('选线路 ' + route, one(UI.route, route), picked, { within: UI.panel, ms: 5000 })
      await ui.closePanel()
    },
    /** 官方余额开关。只点一次：再点会拨回去。 */
    async setOfficial(on) {
      await ui.backToMain()
      const now = async () => (await ui.readPanel())?.official
      if (!await now()) throw new UiError('官方余额开关：面板底部没有')
      if ((await now()).on !== on) await pressUntil('官方余额开关', UI.officialRow + ' [role="switch"]', async () => { const o = await now(); return o && o.on === on && !/保存中/.test(o.text ?? '') }, { within: UI.panel, ms: 8000, tries: 1 })
      return now()
    },
    canStop: () => page.eval(`Boolean(document.querySelector(${q(HOST.stop)}))`),
  }
  return ui
}
