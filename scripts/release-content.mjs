import { globSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'

export const packageName = 'dsh-smart-flash'
export const upstream = 'Frogjiangs/' + packageName
export const versionPattern = /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/
export const archiveName = version => packageName + '-' + version + '.tgz'
/** What people paste into DSH, and what the panel installs. subscription/update-contract.ts has the same. */
export const address = version => 'https://github.com/' + upstream + '/releases/download/v' + version + '/' + archiveName(version)
export function checkPublic(path, bytes) {
  const privatePath = /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.git|node_modules|_verify|.*\.(?:pem|key|p12|pfx|sqlite|db|jsonl|log))$/i
  assert(!path.split('/').some(part => privatePath.test(part)), 'Private path in export')
  if (/^docs\/assets\/(zh|en)\/[\w-]+\.webp$/.test(path)) {
    assert(bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' &&
      bytes.readUInt32LE(4) + 8 === bytes.length, 'Invalid WebP ' + path)
    return
  }
  const text = bytes.toString('utf8')
  const blocked = [
    /(?:[a-z]:[\\/]+Users[\\/]+|\/scratch\/|\/Users\/|\/home\/)[^\s\\/]+/i,
    /(?:主控简报|派工单|内部资料|学校集群|tmp[\\/]\d{4}[\\/]|sf-gate\.mjs|\bco-authored-by\b)/i,
    /(?:^|[^\w])(?:npm_(?!config_)|gh[pousr]_|github_pat_|glpat-|xox[baprs]-)[\w-]{20,}/,
    /(?:AKIA|ASIA)[A-Z0-9]{16}|-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
    /[\w.+-]+@(?:gmail|outlook|hotmail|qq|163|icloud|northeastern)\.\w+/i,
  ]
  // Test suites include synthetic path and key fixtures. ci-hygiene checks them against its fixture rules.
  if (path.startsWith('tests/')) blocked.shift()
  else if (/\.(?:md|html|ya?ml)$/.test(path)) blocked.push(/(?:\b(?:SOP|INV-\d+|P[01]|RC\d+|Slurm)\b|子智能体|派工)/i)
  if (path === 'scripts/release-content.mjs') blocked.splice(1, 1)
  assert(isUtf8(bytes) && !bytes.includes(0) && !blocked.some(re => re.test(text)), 'Private or binary material in ' + path)
}

export function selectRelease(content, version, tag = 'v' + version) {
  assert(versionPattern.test(version) && tag === 'v' + version, 'Unexpected version or tag')
  const history = content.split(/^## /m).slice(1).map(section => {
    const [title, ...body] = section.split('\n')
    const match = /^\[(\d+\.\d+\.\d+)\] - (\d{4}-\d\d-\d\d)$/.exec(title)
    assert(match, 'Expected ## [version] - YYYY-MM-DD')
    const notes = body.join('\n').trim()
    const pair = /^### 中文\n\n\*\*(.+)\*\*\n[^]*?\n### English\n\n\*\*(.+)\*\*(?:\n|$)/.exec(notes)
    assert(pair, 'The Chinese and English sections each need a bold summary')
    return { version: match[1], date: match[2], zh: pair[1], en: pair[2],
      manual: notes.includes('<!-- manual -->'), notes: notes.replace('<!-- manual -->', '').trim() }
  })
  assert.equal(history[0]?.version, version, 'Newest change must match package.json')
  assert.equal(new Set(history.map(h => h.version)).size, history.length, 'Duplicate change')
  return { ...history[0], history }
}

/** The text of a release page. */
export const releaseBody = ({ version, notes }) => `**安装：** 在 DSH 里打开「插件 → 添加插件」，贴上这个网址，点「安装」，再点「立即启用」。0.9.0 和以后的版本，也可以在 ⚡ 面板里点「更新」。

**Install:** in DSH, open **Plugins → Add plugin**, paste this address, then click **Install** and **Enable now**. From 0.9.0 on you can also click **Update** in the ⚡ panel.

\`\`\`text
${address(version)}
\`\`\`

${notes}`

/** release.json, which the panel reads once a day. `manual` is the newest version that asks before it is installed. */
export const releaseFacts = ({ version, history }, archive) => ({ version, manual: history.find(item => item.manual)?.version,
  sha256: createHash('sha256').update(archive).digest('hex') })

// Nobody owns our name on npm. Whoever takes it could reach everybody who was told to type it.
const byName = [
  /(?:输入|安装|装|enter|type|install|add)\s*(?:<code>|`)(?:dsh plugin add )?dsh-smart-flash(?:@[^`<]*)?(?:<\/code>|`)/i,
  /\b(?:npm|pnpm|yarn|npx|bun)\b[^\n`]*\s(?:-g\s+)?dsh-smart-flash(?:@|\s|$|`)/im, /npmjs\.com\/package\/dsh-smart-flash/i, /(?:按包名|by (?:package )?name)[^\n]{0,12}(?:安装|装|dsh-smart-flash)|install(?:ing|ed)? by (?:package )?name/i,
]
export function checkInstall(path, text) {
  for (const pattern of byName) assert(!pattern.test(text), path + ' tells people to install by name: ' + pattern.exec(text)?.[0])
}

export function generate(root, tag, date) {
  const read = file => readFileSync(join(root, file), 'utf8')
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.name, packageName)
  const changes = read('CHANGELOG.md')
  const content = date ? changes.replace(/^## \[Unreleased\]$/m, '## [' + pkg.version + '] - ' + date) : changes
  const release = selectRelease(content, pkg.version, tag)
  if (changes !== content) writeFileSync(join(root, 'CHANGELOG.md'), content)
  for (const file of ['README.md', 'README.zh-CN.md']) {
    const label = file === 'README.md' ? 'download' : encodeURIComponent('下载')
    const badge = 'https://img.shields.io/badge/' + label + '-v' + pkg.version + '-2563eb?style=flat-square'
    const updated = read(file).replace(/https:\/\/img\.shields\.io\/(?:github\/v\/release\/|badge\/[^"]+-v\d+\.)[^"]+/, badge)
    assert(updated.includes(badge), 'Missing release badge in ' + file)
    writeFileSync(join(root, file), updated)
  }
  for (const file of ['README.md', 'README.zh-CN.md', ...globSync('docs/*.md', { cwd: root })]) {
    const text = read(file), updated = text.replace(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/releases\/download\/v\d+\.\d+\.\d+\/dsh-smart-flash-\d+\.\d+\.\d+\.tgz/g, address(pkg.version))
    checkInstall(file, updated)
    if (/^README|INSTALL/.test(file.replace(/^docs[\\/]/, ''))) assert(updated.includes(address(pkg.version)), 'Missing install address in ' + file)
    if (updated !== text) writeFileSync(join(root, file), updated)
  }
  writePage(root, release)
  return release
}

// The changelog puts what people notice most first. The page shows the first sentence of the first five.
const firstChanges = (notes, lang) => [...notes.split('### English')[lang === 'zh' ? 0 : 1].matchAll(lang === 'zh' ? /^- (.+?(?:。|$))/gm : /^- (.+?(?:\.(?= )|$))/gm)].slice(0, 5).map(m => m[1].replace(/^(?:\p{Script=Han}{2}：|[A-Z]\w+: )/u, ''))
const fullLog = { zh: ['其余的看', '完整更新日志', '。'], en: ['The rest is in the ', 'full changelog', '.'] }
function writePage(root, { version, history, notes }) {
  const template = readFileSync(new URL('./page-template.html', import.meta.url), 'utf8')
  const html = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replace(/`(.+?)`/g, '<code>$1</code>').replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
  // The newest version with its first few changes, then one line for each older one.
  const timeline = lang => ['<!-- timeline:start, generated from CHANGELOG.md -->', '<ul class="line">', ...history.map((h, i) =>
    '<li><time datetime="' + h.date + '">' + h.date.slice(5) + '</time><b>' + h.version + '</b><span>' + html(h[lang]) + '</span>' +
    (i ? '' : '<ul>' + firstChanges(notes, lang).map(line => '<li>' + html(line) + '</li>').join('') + '</ul><p>' + fullLog[lang][0] +
      '<a href="https://github.com/' + upstream + '/blob/main/CHANGELOG.md">' + fullLog[lang][1] + '</a>' + fullLog[lang][2] + '</p>') +
    '</li>'), '</ul>', '<!-- timeline:end -->'].join('\n')
  const page = template.replaceAll('{{version}}', version).replace(/\{\{timeline:(zh|en)\}\}/g, (_, lang) => timeline(lang))
    .replaceAll('⚡', '<i class="bolt" role="img" aria-label="⚡"></i>')
  checkInstall('scripts/page-template.html', template)
  assert(page.includes(address(version)), 'Missing install address in scripts/page-template.html')
  mkdirSync(join(root, 'docs'), { recursive: true })
  writeFileSync(join(root, 'docs/index.html'), page)
}

if (import.meta.main) generate(process.cwd(), undefined, process.argv[2])
