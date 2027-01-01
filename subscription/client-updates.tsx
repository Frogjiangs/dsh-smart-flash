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
  const [error, setError] = useState<UpdateAction['kind']>()
  const { available, notice, mode, recovery } = state
  const repaired = notice === 'restored' && state.repairedVersion
  const restoring = notice === 'installing' && !!recovery
  const needsRepair = notice === 'repair' || notice === 'conflict' || restoring
  const canRepair = notice === 'repair' && recovery && state.canRepair
  const oldFile = recovery && <>state/smart-flash-subscriptions/recovery/{recovery.folder}/<wbr/>
    <span style={{ display: 'inline-block', maxWidth: '100%' }}>dsh-smart-flash-{recovery.version}.tgz</span></>
  // Shown until this panel closes. The host forgets it at once, so the next panel starts without it.
  const [updated, setUpdated] = useState(state.updated)
  useEffect(() => {
    if (!state.updated) return
    setUpdated(state.updated)
    void send({ kind: 'updateSeen' }).catch(() => {})
  }, [state.updated])
  const notes = (version: string) => <a className="sfl-update-link" target="_blank" rel="noreferrer"
    aria-label={t(`看更新了什么（${version}）`, `What’s new (${version})`)}
    href={RELEASES + '/tag/v' + version}>{t('看更新了什么', 'What’s new')}</a>
  const locked = saving || notice === 'downloading' || notice === 'installing' || notice === 'restart'
  const act = async (cmd: UpdateAction) => {
    setSaving(true)
    setError(undefined)
    try { await send(cmd); refresh() } catch { setError(cmd.kind) } finally { setSaving(false) }
  }
  const repairProblems = {
    busy: t('上次点击时有窗口正在回复或修改插件，修复没有开始。空闲后请再次点击修复。', 'A window was busy when you clicked. The repair did not start. Once it is idle, click again.'),
    occupied: t('请关闭占用插件目录的终端和编辑器，确认有写入权限后重试。', 'Close any terminal or editor using the plugin folder. Check write access, then retry.'),
    backup: t('无法核对原包或安装记录。请按下方说明手动恢复。', 'Could not verify the backup or the installation record. Follow the manual steps below.'),
    failed: t('未能修复安装记录。请先重启 DSH，若仍有提示再试。', 'Could not repair the installation record. Restart DSH and retry if the warning remains.'),
  }
  const messages = {
    waiting: t('空闲后更新', 'Waiting for idle'),
    downloading: t('正在下载新版，不耽误你用…', 'Downloading the update. You can keep working…'),
    installing: restoring ? t(`正在修复 ${recovery.version}，请保持 DSH 打开。`, `Repairing ${recovery.version}. Keep DSH open.`) : t('正在更新。⚡ 会消失一会儿，装好自己回来，请别关 DSH。', 'Updating. ⚡ disappears for a moment and comes back by itself. Keep DSH open.'),
    restart: t('重启 DSH 后生效', 'Restart DSH to finish'),
    failed: t('没更新成功，请检查安装或稍后重试。', 'Update failed. Check the installation or retry later.'),
    occupied: t('暂时不能替换插件目录。请关闭正在使用它的终端或编辑器，确认有写入权限后重试。', 'The plugin folder cannot be replaced. Close terminals or editors using it and check write access before retrying.'),
    backup: t('安装包或原版备份未能核对，更新没有开始。请检查网络、磁盘空间和文件读写权限。', 'The package or backup could not be verified. The update did not start. Check the network, free disk space and file permissions.'),
    conflict: t('恢复目录里有同名安装包，内容与发布版不符。已保留原文件，更新没有开始。', 'A recovery package with the same name differs from the release. The file was left intact. The update did not start.'),
    repair: t('当前版本与 DSH 的安装记录不一致。即使关闭自动更新，安装其他插件时也可能换版。请先修复。', 'The installed version and DSH’s record disagree. Even with auto-updates off, installing another plugin could change this version. Repair it first.'),
    restored: repaired ? t(`安装记录已修复，正在使用 ${repaired}。`, `Installation record repaired. Running ${repaired}.`)
      : t('更新失败，已恢复原版', 'Update failed. Previous version restored.'),
    changed: t('刚才那一版已经撤下或换新，没有安装', 'That version was withdrawn or replaced. Nothing was installed.'),
  }
  if (!manage && !available && !notice && !error && !updated) return null
  const check = t('每天检查更新', 'Check daily')
  const auto = t('空闲时自动更新', 'Auto-update when idle')
  return <section data-sfl="updates">
    {updated && !needsRepair && !repaired && <div role="status" data-sfl="updated-to" style={row}><strong>{t('已更新到 ', 'Updated to ')}{updated}</strong>{notes(updated)}</div>}
    {notice && <div role="status">{messages[notice]}</div>}
    {error && (error !== 'repairUpdate' || !repaired) && <div role="alert">{error === 'repairUpdate' ? t('请重新打开面板，核对修复状态。', 'Reopen the panel to check the repair status.') : t('操作失败，请重试', 'Could not save. Try again.')}</div>}
    {notice === 'repair' && state.repairProblem && <p data-sfl="repair-problem" role="alert" className="sfl-note">{repairProblems[state.repairProblem]}</p>}
    {canRepair && recovery && <div data-sfl="update-recovery" style={row}>
      <span className="sfl-note">{t('用本机核对过的原包修复，保留更新设置。请保持 DSH 打开。若面板关闭，重新打开 ⚡ 查看结果。', 'Repair with the verified local backup and keep your update settings. Keep DSH open. If the panel closes, reopen the ⚡ panel to see the result.')}</span>
      <bdi className="sfl-note" style={{ overflowWrap: 'anywhere', minWidth: 0 }}>{oldFile}</bdi>
      <button type="button" className="sfl-btn" data-sfl="repair-update" disabled={locked}
        onClick={() => void act({ kind: 'repairUpdate', version: recovery.version })}>{t('用原包修复 ', 'Repair with ')}{recovery.version}</button>
    </div>}
    {!manage && available && !locked && notice !== 'waiting' && !needsRepair && <div style={row}>
      <strong>{t('有新版 ', 'New ')}{available}</strong>
      {notes(available)}
      <button className="sfl-btn" type="button" data-sfl="update-now"
        onClick={() => void act({ kind: 'installUpdate', version: available })}>{t('更新', 'Update')}</button>
      <small className="sfl-note" style={{ flexBasis: '100%' }}>{t('更新时 ⚡ 会消失一会儿，装好自己回来。', '⚡ disappears for a moment during an update and comes back by itself.')}</small>
      <small className="sfl-note" data-sfl="update-changes" style={{ flexBasis: '100%' }}>
        {t('更新前说明：账号、停用状态、付款确认和手改设置都会保留；未手改的已连工具配置会随新版更新并留备份，手改过的不会覆盖。请关闭占用插件目录的终端和编辑器，等更新完成后将 DSH 全部退出再开。',
          'Before updating: accounts, disabled states, confirmations and manual edits stay intact. Unmodified connected-tool configs update with backups; hand-edited ones are left untouched. Close terminals or editors using the plugin folder. Quit and reopen all DSH instances after the update.')}
      </small>
    </div>}
    {available && notice === 'failed' && <p className="sfl-note" data-sfl="update-by-hand">
      {t('也可以从', 'You can also download the package from the ')}
      <a style={{ color: 'inherit' }} target="_blank" rel="noreferrer"
        aria-label={t(`发布页（${available}）`, `release page (${available})`)}
        href={RELEASES + '/tag/v' + available}>{t('发布页', 'release page')}</a>
      {t('下载安装包，把文件路径贴进「插件 → 添加插件」。', ' in your browser and paste the file path under Plugins → Add plugin.')}</p>}
    {notice === 'conflict' && recovery && <p data-sfl="update-recovery" className="sfl-note" style={{ overflowWrap: 'anywhere' }}>
      {t('请先从', 'Download the matching .tgz from ')}
      <a style={{ color: 'inherit' }} target="_blank" rel="noreferrer" href={RELEASES + '/tag/v' + recovery.version}>{t('发布页 ', 'release ')}{recovery.version}</a>
      {t('下载对应的 .tgz。完全退出 DSH，另存这份文件，再把下载的包放到 DSH 数据目录下的原位置。', '. Quit all DSH instances. Keep a separate copy of the existing file, then put the download in its place in the DSH data folder.')}
      <bdi style={{ display: 'block' }}>{oldFile}</bdi>
      {t('重开 DSH 后再试。', 'Reopen DSH and retry.')}
    </p>}
    {!canRepair && !restoring && notice !== 'conflict' && (notice === 'repair' || notice === 'failed' || manage) && <p data-sfl="update-recovery" className="sfl-note" style={{overflowWrap:'anywhere'}}>
      {oldFile ? <>{t('请在 DSH 数据目录下找到原包 ', 'Find this backup in the DSH data folder ')}<bdi>{oldFile}</bdi></>
        : <>{t('若插件缺失或版本不一致，请先在 DSH 数据目录中找到原版 .tgz。备份目录为 ', 'If files are missing or versions disagree, find the earlier .tgz in your DSH data folder under ')}
          <bdi>state/smart-flash-subscriptions/recovery</bdi></>}
      {t('。没有备份时请先从', '. If no backup is available, download your earlier version from the ')}
      <a style={{ color: 'inherit' }} target="_blank" rel="noreferrer"
        aria-label={recovery ? t(`发布页（原版 ${recovery.version}）`, `release page (previous ${recovery.version})`) : t('发布页（全部版本）', 'release page (all releases)')}
        href={recovery ? RELEASES + '/tag/v' + recovery.version : RELEASES}>{t('发布页', 'release page')}</a>
      {t('下载原版。卸载异常版本并保留数据，再把原版包的完整路径粘贴到「插件 → 添加插件」。',
        '. Uninstall the failed version, keep its data and paste the earlier package path under Plugins → Add plugin.')}
    </p>}
    {state.manual && available && !needsRepair && <small>{t('这次需要你确认更新', 'This update needs your approval.')}</small>}
    {manage && <>
      <div style={row} data-sfl="update-check">
        <Switch checked={mode !== 'off'} disabled={locked} label={check}
          onChange={on => void act({ kind: 'updateMode', mode: on ? 'notify' : 'off' })}/>{check}
      </div>
      <div style={row} data-sfl="update-auto">
        <Switch checked={mode === 'auto'} disabled={locked || mode === 'off'} label={auto}
          onChange={on => void act({ kind: 'updateMode', mode: on ? 'auto' : 'notify' })}/>{auto}
      </div>
      {!needsRepair && <p className="sfl-note">{t('请等更新完成后再关闭 DSH。', 'Keep DSH open until the update finishes.')}</p>}
    </>}
  </section>
}
