import { relative, sep } from 'node:path'
import { publish } from './atomic-write.mjs'
import { planRemoval } from './config-remove.mjs'
import { configTarget, inspect, snapshot } from './config-targets.mjs'
import { blockingFiles } from './doctor-skip-policy.mjs'
import { errorText, publicCode, requireOption } from './usage.mjs'
import { BYOK_SETTING_KEY, planVscodeByokDisable, vscodeSettingsTarget } from './vscode-settings.mjs'

// init refuses to run while its own .bak exists, so a removal keeps a separate one.
export const BACKUP_SUFFIX = '.remove.bak'

const states = {
  removed: ['removed', '已移除'], deleted: ['deleted', '已删除'], absent: ['not configured', '未配置'],
  'dry-run': ['dry-run', '预览'], failed: ['failed', '失败'],
}
const actions = {
  removed: ['Would remove only this entry.', '只会移除此条目。'],
  deleted: ['Would delete this file. Everything in it belongs to Smart Flash.', '将删除此文件。其中的内容都属于 Smart Flash。'],
}
// The shared messages describe adding an entry. These describe removing one.
const errors = {
  WRITE_UNSUPPORTED: ['init --write does not support this client, so there is nothing to remove automatically. Delete what you added by hand.',
    'init --write 不支持此客户端，因此没有可自动移除的内容。请手动删除自己添加的配置。'],
  CONFIG_INVALID: ['remove cannot safely edit the syntax in this file. Delete the Smart Flash entry by hand.',
    'remove 无法安全修改此文件中的写法，请手动删除 Smart Flash 条目。'],
  CONFIG_CONFLICT: ['Cannot tell which entry belongs to Smart Flash. Check the client settings and environment variables, then delete it by hand.',
    '无法确定哪个条目属于 Smart Flash。请检查客户端配置和环境变量，再手动删除。'],
}
const notes = {
  kept: ['Everything else in the file is unchanged.', '文件中的其他内容保持不变。'],
  untouched: ['Nothing was changed.', '未做任何更改。'],
  published: ['The change was published. Compare the file with the backup.', '更改已写入，请对照备份核对文件。'],
  backup: ['Keep this backup private ', '请妥善保管备份 '],
  blocked: ['Move this earlier backup first ', '请先移走之前的备份 '],
  earlier: ['Before running init --write again, move ', '再次运行 init --write 前，请先移走 '],
  selected: ['The file still refers to Smart Flash, for example as the default model. Select another model.',
    '文件中仍引用了 Smart Flash，例如默认模型。请改选其他模型。'],
  others: ['Also mentioned in ', '以下文件也提到了 Smart Flash '],
  byokKept: [
    `Kept "${BYOK_SETTING_KEY}": true in `,
    `已保留 `,
  ],
  byokKeptTail: [
    '. Remove it manually if no other BYOK models need it.',
    ` 中的 "${BYOK_SETTING_KEY}": true。如无其他 BYOK 模型需要，可自行删除。`,
  ],
}

// The provider key, the model alias or the display name. A path such as dsh-smart-flash/ is not a reference.
const refers = bytes => bytes !== undefined &&
  /(?<![\w-])(?:smart[_-]flash|Smart Flash)(?![\w-])/.test(bytes.toString('utf8'))

/**
 * Remove what init --write added for one client. Nothing is written for a dry run, a missing entry or an error.
 * The current file is edited in place of restoring a backup, so later changes by the user survive.
 */
export async function runRemove({ client, port, dryRun, lang, env, home, platform, beforePublish } = {}) {
  const say = pair => pair[lang === 'zh' ? 1 : 0]
  const write = { status: 'failed', target: '', paths: [] }
  const lines = []
  let target, error, others = []
  try {
    target = configTarget(client, { env, homedir: home, platform })
    write.target = target.display
    // Other settings files cannot make a removal wrong. They are only read, to report a second entry or a link.
    const alone = { ...target, competing: [], legacy: [], guards: [] }
    const original = snapshot(alone)
    others = blockingFiles(target, () => original.bytes !== undefined).filter(file => refers(snapshot(alone, file).bytes))
      .map(file => '~/' + relative(target.directories[0], file).split(sep).join('/'))
    const plan = planRemoval({ ...target, port }, original.bytes)
    write.paths = plan.paths
    const vsTarget = client === 'copilot-byok' ? vscodeSettingsTarget(alone, platform) : undefined
    if (!plan.changed) {
      requireOption(!others.length, 'CONFIG_CONFLICT')
      write.status = 'absent'
    } else {
      requireOption(!inspect(target.file + BACKUP_SUFFIX), 'BACKUP_EXISTS')
      requireOption(original.stat.mode & 0o200n, 'CONFIG_UNSAFE')
      const { nextBytes } = plan
      const action = nextBytes ? 'removed' : 'deleted'
      if (dryRun) Object.assign(write, { status: 'dry-run', action })
      else {
        write.published = false
        await publish(alone, original, nextBytes, write, { beforePublish }, final => {
          requireOption(nextBytes ? final && nextBytes.equals(final) : !final, 'CONFIG_CHANGED')
        }, BACKUP_SUFFIX)
        write.status = action
      }
      // CLI remove has no panel receipt, so never edit or delete VS Code settings.json.
      if (vsTarget) {
        try {
          const vsOriginal = snapshot(vsTarget)
          if (planVscodeByokDisable(vsOriginal.bytes, false).changed) {
            lines.push(say(notes.byokKept) + vsTarget.display + say(notes.byokKeptTail))
          }
        } catch { /* Never block removing chatLanguageModels.json because of settings.json. */ }
      }
    }
    if (refers(plan.nextBytes)) lines.push(say(notes.selected))
    if (inspect(target.file + '.bak')) lines.push(say(notes.earlier) + target.display + '.bak')
    if (vsTarget && inspect(vsTarget.file + '.bak')) lines.push(say(notes.earlier) + vsTarget.display + '.bak')
  } catch (cause) {
    error = publicCode(cause, cause.code === 'EEXIST' ? 'CONFIG_CHANGED' : 'WRITE_FAILED')
    lines.push(say(write.published ? notes.published : notes.untouched))
    if (error === 'BACKUP_EXISTS') lines.push(say(notes.blocked) + target.display + BACKUP_SUFFIX)
  }
  if (write.backup) lines.unshift(say(notes.backup) + write.backup)
  if (write.status === 'removed') lines.unshift(say(notes.kept))
  if (write.action) lines.unshift(say(actions[write.action]))
  lines.unshift(...write.paths)
  if (target) lines.unshift(say(states[write.status]) + ' · ' + write.target)
  if (error) lines.unshift(errors[error] ? say(errors[error]) : errorText(error, lang))
  if (others.length) lines.push(say(notes.others) + others.join(' '))
  return { ok: !error, ...(error && { error }), clientId: client, ...(target && { write }), text: lines.join('\n') }
}
