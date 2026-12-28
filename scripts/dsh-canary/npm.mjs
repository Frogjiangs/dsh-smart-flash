/** Public npm data about DSH: tags, manifests and package files. No account and no token. */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { cmpSemver, parseSemver, satisfiesDshRange } from '../../subscription/dsh-compat.mjs'

const REGISTRY = 'https://registry.npmjs.org/'
const TAGS = ['latest', 'next', 'alpha']
export const SCOPE = '@deepseek-ai/'
/** DSH packages that tests open by path. They are not among our devDependencies. */
export const APP_PACKAGES = [
  'dsh-llm-deepseek', 'dsh-llm-deepseek-account', 'dsh-deepseek-llm-api-extensions', 'dsh-token-meter',
  'dsh-compaction-tool-result-pruner', 'dsh-compaction-basic', 'dsh-commands', 'dsh-command-compact',
].map(name => SCOPE + name)

export const isVersion = version => parseSemver(version) !== undefined
export const newer = (a, b) => cmpSemver(parseSemver(a), parseSemver(b)) > 0

async function get(url, type) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: type ? { accept: type } : {}, signal: AbortSignal.timeout(60_000) })
      if (res.status === 404) throw Object.assign(Error('not on npm: ' + url), { missing: true })
      if (!res.ok) throw Error('npm answered ' + res.status + ' for ' + url)
      return Buffer.from(await res.arrayBuffer())
    } catch (error) {
      if (error.missing || attempt === 3) throw error
      await new Promise(done => setTimeout(done, attempt * 2000))
    }
  }
}
const urlOf = name => REGISTRY + name.replace('/', '%2f')
export const manifest = async (name, version) => JSON.parse(await get(urlOf(name) + '/' + version))

/** The versions behind the three public tags, newest first: [{ version, tags, at }]. */
export async function published() {
  const { 'dist-tags': tags, time } = JSON.parse(await get(urlOf(SCOPE + 'dsh')))
  const found = new Map()
  for (const tag of TAGS) if (isVersion(tags[tag])) found.set(tags[tag], [...found.get(tags[tag]) ?? [], tag])
  return [...found].map(([version, on]) => ({ version, tags: on, at: time?.[version] })).sort((a, b) => newer(a.version, b.version) ? -1 : 1)
}

/** What is left to test: tagged versions newer than the base that were never tested, or failed before our code changed. */
export const untested = (versions, { base, tested, commit }) => versions.filter(({ version }) =>
  newer(version, base) && (!tested[version] || (!tested[version].ok && tested[version].commit !== commit)))

const RANGE_FILES = ['package.json', 'subscription/dsh-compat.mjs', 'subscription/dsh-compat.d.ts']
/**
 * Adds versions to the range of DSH we support, in a copy that is only used for testing. Outside its range the plugin locks
 * paid official requests, and hundreds of tests would then fail for that one reason and hide what DSH really changed.
 * @returns the new range, or undefined if the versions are in range already
 */
export function widen(tree, versions) {
  const range = JSON.parse(readFileSync(join(tree, 'package.json'), 'utf8')).engines.dsh
  const outside = versions.filter(v => !satisfiesDshRange(v, range))
  if (!outside.length) return undefined
  const wide = [range, ...outside.map(v => '^' + v)].join(' || ')
  for (const file of RANGE_FILES) {
    const text = readFileSync(join(tree, file), 'utf8')
    if (!text.includes(range)) throw Error('the supported range is not in ' + file)
    writeFileSync(join(tree, file), text.replaceAll(range, wide))
  }
  return wide
}

/** Drops the pins of DSH's helper packages, in a copy that is only used for testing. They belong to the DSH we develop with. */
export function unpin(tree) {
  const file = join(tree, 'pnpm-workspace.yaml')
  writeFileSync(file, readFileSync(file, 'utf8').split('\n').filter(line => !line.trim().startsWith(`'${SCOPE}`)).join('\n'))
}

const listed = new Map()
/** The newest published version inside a range. DSH pins its own packages; cordis and its helpers use ranges. */
async function pick(name, range) {
  if (isVersion(range)) return range
  if (!listed.has(name)) listed.set(name, get(urlOf(name), 'application/vnd.npm.install-v1+json').then(JSON.parse))
  const fits = Object.keys((await listed.get(name)).versions).filter(v => satisfiesDshRange(v, range))
  if (!fits.length) throw Error('no version of ' + name + ' fits ' + range)
  return fits.reduce((a, b) => newer(b, a) ? b : a)
}

function* untar(tgz) {
  const tar = gunzipSync(tgz)
  const text = (at, length) => tar.toString('utf8', at, at + length).replace(/\0[^]*$/, '')
  let long
  for (let at = 0; tar[at];) {
    const size = parseInt(text(at + 124, 12).trim() || '0', 8), type = text(at + 156, 1) || '0', body = at + 512
    const prefix = text(at + 345, 155), name = long ?? (prefix ? prefix + '/' : '') + text(at, 100)
    long = undefined
    if (type === 'x') long = /\d+ path=(.*)\n/.exec(tar.toString('utf8', body, body + size))?.[1]
    else if (type === '0') yield { path: name.replace(/^[^/]+\//, ''), data: tar.subarray(body, body + size) }
    at = body + Math.ceil(size / 512) * 512
  }
}

/**
 * The exact packages behind a list of names in one DSH version.
 * @param roots package names, or [name, version] for one with its own version
 * @param follow also the @deepseek-ai packages these depend on, peers included
 * @returns { packages: name → its manifest, missing: roots that npm does not have in this version }
 */
export async function collect(version, roots, follow = false) {
  const packages = new Map(), seen = new Set(), missing = []
  const add = async (name, range, isRoot = false) => {
    if (seen.has(name)) return
    seen.add(name)
    let about
    try { about = await manifest(name, await pick(name, range)) } catch (error) {
      if (!error.missing) throw error
      if (isRoot) missing.push(name)
      return
    }
    packages.set(name, about)
    const deps = follow ? Object.entries({ ...about.dependencies, ...about.peerDependencies }).filter(([n]) => n.startsWith(SCOPE)) : []
    await Promise.all(deps.map(([n, r]) => add(n, r)))
  }
  await Promise.all(roots.map(root => Array.isArray(root) ? add(...root, true) : add(root, version, true)))
  return { packages, missing: missing.sort() }
}

/** Writes the files of those packages as <dir>/node_modules, one version of each. keep: which files; default all. */
export async function layOut(dir, version, roots, { keep = () => true, follow = false } = {}) {
  const { packages, missing } = await collect(version, roots, follow)
  await Promise.all([...packages].map(async ([name, { version: exact, dist }]) => {
    const tgz = await get(dist.tarball), [kind, digest] = dist.integrity.split(/-(.*)/s)
    if (createHash(kind).update(tgz).digest('base64') !== digest) throw Error('checksum mismatch: ' + name + '@' + exact)
    for (const { path, data } of untar(tgz)) {
      if (path.split('/').includes('..') || !keep(path)) continue
      const to = join(dir, 'node_modules', name, path)
      mkdirSync(dirname(to), { recursive: true })
      writeFileSync(to, data)
    }
  }))
  return { missing }
}
