import { isWrite30, renderWrite30Recipe, WRITE30_IDS } from '../../subscription/harness/templates/write30-recipes.mjs'
import { publish } from './atomic-write.mjs'
import { removable as legacyIds } from './config-remove.mjs'
import { settingsFor } from './init.mjs'
import { BACKUP_SUFFIX, runRemove as removeLegacy } from './remove-cmd.mjs'
import { ERRORS, config, errorText, publicCode, requireOption } from './usage.mjs'
import { planWrite25Remove } from './write25-remove.mjs'
import { checkWrite30Guards, inspectWrite30, snapshotWrite30, write30Target, Write30Error } from './write30-targets.mjs'

export { BACKUP_SUFFIX }
export const removable = Object.freeze([...legacyIds, ...WRITE30_IDS])
export const recipeFlags = Object.freeze(['wire', 'model', 'port', 'token-env', 'context-window', 'max-output-tokens', 'images'])

export function removeCommand(id, values, lang, deps, clients) {
  requireOption(id, 'harness')
  const row = clients.get(id, lang)
  const modern = isWrite30(row.id)
  const allowed = modern ? recipeFlags : row.id === 'nullclaw' ? ['port'] : []
  requireOption(!recipeFlags.some(key => !allowed.includes(key) && Object.hasOwn(values, key)))
  const settings = modern ? settingsFor(row, values, lang)
    : row.id === 'nullclaw' && Object.hasOwn(values, 'port') ? { port: config(values).port } : {}
  return runRemove({ ...settings, client: row.id, dryRun: values['dry-run'], lang,
    env: deps.env, home: deps.homedir, platform: deps.platform, beforePublish: deps.beforePublish })
}

const states = {
  removed: ['removed', '已移除'], absent: ['not configured', '未配置'],
  'dry-run': ['dry-run', '预览'], failed: ['failed', '失败'],
}
const errors = {
  CONFIG_INVALID: ['remove cannot safely edit the syntax in this file. Delete the Smart Flash entry by hand.',
    'remove 无法安全修改此文件中的写法，请手动删除 Smart Flash 条目。'],
  CONFIG_CONFLICT: ['Cannot tell which entry belongs to Smart Flash. Check the client settings and environment variables, then delete it by hand.',
    '无法确定哪个条目属于 Smart Flash。请检查客户端配置和环境变量，再手动删除。'],
  INVALID_TOKEN_ENV: ['OpenClaw needs an uppercase variable name.', 'OpenClaw 需要大写的环境变量名。'],
}

function removedPaths(id, options, bytes) {
  const { ownedPaths } = renderWrite30Recipe(id, options)
  if (id !== 'nanobot') return ownedPaths
  // A partial installation has only one of the two matching entries.
  const root = JSON.parse(new TextDecoder().decode(bytes))
  return ownedPaths.filter(path => Object.hasOwn(root[path.split('.')[0]] ?? {}, 'smart_flash'))
}

/** Pass the same recipe options as init. Never infer ownership from the file being removed. */
export async function runRemove(options = {}) {
  const { client, home, platform, env, lang, dryRun, beforePublish } = options
  if (!isWrite30(client)) return removeLegacy(options)
  const say = (en, zh) => lang === 'zh' ? zh : en
  const write = { status: 'failed', target: '', paths: [] }, lines = []
  let target, error
  try {
    target = write30Target(client, { homedir: home, platform, env })
    write.target = target.display
    const original = snapshotWrite30(target)
    const plan = planWrite25Remove(original.bytes, client, options)
    if (!plan.changed) write.status = 'absent'
    else {
      write.paths = removedPaths(client, options, original.bytes)
      requireOption(!inspectWrite30(target.file + BACKUP_SUFFIX), 'BACKUP_EXISTS')
      requireOption(original.stat.mode & 0o200n, 'CONFIG_UNSAFE')
      if (dryRun) {
        Object.assign(write, { status: 'dry-run', action: 'removed' })
        lines.push(say('Would remove only this entry.', '只会移除此条目。'))
      } else {
        write.published = false
        // The legacy publisher checks file identity. Use the write30 reader for Zed's separate guards.
        const deps = { async beforePublish() { await beforePublish?.(); checkWrite30Guards(target) } }
        const { nextBytes } = plan
        await publish({ ...target, guards: [] }, original, nextBytes, write, deps, final => {
          requireOption(nextBytes ? final && nextBytes.equals(final) : !final, 'CONFIG_CHANGED')
        }, BACKUP_SUFFIX)
        write.status = 'removed'
      }
    }
    if (plan.nextBytes && /(?<![\w-])(?:smart[_-]flash|Smart Flash)(?![\w-])/.test(plan.nextBytes.toString())) {
      lines.push(say('The file still refers to Smart Flash, for example as the default model. Select another model.',
        '文件中仍引用了 Smart Flash，例如默认模型。请改选其他模型。'))
    }
    if (inspectWrite30(target.file + '.bak')) {
      lines.push(say('Before running init --write again, move ', '再次运行 init --write 前，请先移走 ') + target.display + '.bak')
    }
  } catch (cause) {
    const code = (cause instanceof Write30Error || cause instanceof RangeError) && cause.code
    error = code && (Object.hasOwn(ERRORS, code) || Object.hasOwn(errors, code))
      ? code : publicCode(cause, cause?.code === 'EEXIST' ? 'CONFIG_CHANGED' : 'WRITE_FAILED')
    lines.push(write.published ? say('The change was published. Compare the file with the backup.', '更改已写入，请对照备份核对文件。')
      : say('Nothing was changed.', '未做任何更改。'))
    if (error === 'BACKUP_EXISTS') lines.push(say('Move this earlier backup first ', '请先移走之前的备份 ') + target.display + BACKUP_SUFFIX)
  }
  if (write.backup) lines.unshift(say('Keep this backup private ', '请妥善保管备份 ') + write.backup)
  if (write.status === 'removed') lines.unshift(say('Everything else in the file is unchanged.', '文件中的其他内容保持不变。'))
  lines.unshift(...write.paths)
  if (target) lines.unshift(say(...states[write.status]) + ' · ' + write.target)
  if (error) lines.unshift(errors[error] ? say(...errors[error]) : errorText(error, lang))
  return { ok: !error, ...(error && { error }), clientId: client, ...(target && { write }), text: lines.join('\n') }
}
