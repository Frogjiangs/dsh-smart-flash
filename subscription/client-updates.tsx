import { useEffect, useState } from 'react'
import { t, useLocale } from './client-i18n.ts'
import { Switch } from './client-ui.tsx'
import { RELEASES, type UpdateAction, type UpdateView } from './update-contract.ts'

const row = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, padding: '5px 0' } as const

export function UpdatePanel({ state, manage, send, refresh }: {
  state: UpdateView; manage: boolean; send(action: UpdateAction): Promise<unknown>; refresh(): void
}) {
  useLocale()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(false)
  const { available, notice, mode } = state
  // Shown until this panel closes. The host forgets it at once, so the next panel starts without it.
  const [updated, setUpdated] = useState(state.updated)
  useEffect(() => {
    if (!state.updated) return
    setUpdated(state.updated)
    void send({ kind: 'updateSeen' }).catch(() => {})
  }, [state.updated])
  const notes = (version: string) => <a style={{ color: 'inherit' }} target="_blank" rel="noreferrer"
    href={RELEASES + '/tag/v' + version}>{t('看更新了什么', 'What’s new')}</a>
  const locked = saving || notice === 'downloading' || notice === 'installing' || notice === 'restart'
  const act = async (cmd: UpdateAction) => {
    setSaving(true)
    setError(false)
    try { await send(cmd); refresh() } catch { setError(true) } finally { setSaving(false) }
  }
  const messages = {
    waiting: t('空闲后更新', 'Waiting for idle'),
    downloading: t('正在下载新版，不耽误你用…', 'Downloading the update. You can keep working…'),
    installing: t('正在更新。⚡ 会消失一会儿，装好自己回来，请别关 DSH。', 'Updating. ⚡ disappears for a moment and comes back by itself. Keep DSH open.'),
    restart: t('重启 DSH 后生效', 'Restart DSH to finish'),
    failed: t('没更新成功，请稍后重试', 'Update failed. Try again later.'),
    restored: t('更新失败，已恢复原版', 'Update failed. Previous version restored.'),
    changed: t('刚才那一版已经撤下或换新，没有安装', 'That version was withdrawn or replaced. Nothing was installed.'),
  }
  if (!manage && !available && !notice && !error && !updated) return null
  const check = t('每天检查更新', 'Check daily')
  const auto = t('空闲时自动更新', 'Auto-update when idle')
  return <section data-sfl="updates">
    {updated && <div role="status" data-sfl="updated-to" style={row}><strong>{t('已更新到 ', 'Updated to ')}{updated}</strong>{notes(updated)}</div>}
    {notice && <div role="status">{messages[notice]}</div>}
    {error && <div role="alert">{t('操作失败，请重试', 'Could not save. Try again.')}</div>}
    {!manage && available && !locked && notice !== 'waiting' && <div style={row}>
      <strong>{t('有新版 ', 'New ')}{available}</strong>
      {notes(available)}
      <button className="sfl-btn" type="button" data-sfl="update-now"
        onClick={() => void act({ kind: 'installUpdate', version: available })}>{t('更新', 'Update')}</button>
      <small className="sfl-note" style={{ flexBasis: '100%' }}>{t('更新时 ⚡ 会消失一会儿，装好自己回来。', '⚡ disappears for a moment during an update and comes back by itself.')}</small>
    </div>}
    {available && notice === 'failed' && <p className="sfl-note" data-sfl="update-by-hand">
      {t('多半是连不上 GitHub。也可以用浏览器从', 'GitHub was probably out of reach. You can also download the package from the ')}
      <a style={{ color: 'inherit' }} target="_blank" rel="noreferrer" href={RELEASES + '/tag/v' + available}>{t('发布页', 'release page')}</a>
      {t('下载安装包，把文件路径贴进「插件 → 添加插件」。', ' in your browser and paste the file path under Plugins → Add plugin.')}</p>}
    {state.manual && available && <small>{t('这次需要你确认更新', 'This update needs your approval.')}</small>}
    {manage && <>
      <div style={row} data-sfl="update-check">
        <Switch checked={mode !== 'off'} disabled={locked} label={check}
          onChange={on => void act({ kind: 'updateMode', mode: on ? 'notify' : 'off' })}/>{check}
      </div>
      <div style={row} data-sfl="update-auto">
        <Switch checked={mode === 'auto'} disabled={locked || mode === 'off'} label={auto}
          onChange={on => void act({ kind: 'updateMode', mode: on ? 'auto' : 'notify' })}/>{auto}
      </div>
      <p className="sfl-note">{t('更新时别关 DSH。插件万一不见了，到', 'Keep DSH open during an update. If the plugin goes missing, get the address from the ')}
        <a style={{ color: 'inherit' }} target="_blank" rel="noreferrer" href={RELEASES + '/latest'}>{t('发布页', 'release page')}</a>
        {t('复制安装网址，贴进「插件 → 添加插件」重装，数据都还在。', ' and paste it under Plugins → Add plugin. Your data is kept.')}</p>
    </>}
  </section>
}
