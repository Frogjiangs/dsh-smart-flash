import { gunzipSync, gzipSync } from 'node:zlib'

const block = 512
const zero = Buffer.alloc(block)

function field(bytes) {
  const end = bytes.indexOf(0)
  return bytes.toString('utf8', 0, end < 0 ? bytes.length : end)
}

function octal(bytes) {
  const digits = bytes.toString('latin1').replace(/^[ ]+|[ \0]+$/g, '')
  if (!/^[0-7]+$/.test(digits)) throw Error('Invalid USTAR octal number')
  return parseInt(digits, 8)
}

function checksum(header) {
  let sum = 8 * 32
  for (let i = 0; i < block; i++) if (i < 148 || i >= 156) sum += header[i]
  return sum
}

// PAX counts bytes, including the length itself and the final newline.
function readPax(body, attributes) {
  for (let offset = 0; offset < body.length;) {
    const space = body.indexOf(32, offset)
    const digits = body.toString('latin1', offset, space)
    const end = offset + Number(digits)
    const equals = body.indexOf(61, space + 1)
    if (!/^[1-9]\d*$/.test(digits) || end > body.length || body[end - 1] !== 10 ||
        equals <= space + 1 || equals >= end - 1) throw Error('Invalid PAX record')
    const key = body.toString('utf8', space + 1, equals)
    const value = body.toString('utf8', equals + 1, end - 1)
    if (value) attributes.set(key, value)
    else attributes.delete(key)
    offset = end
  }
}

function parse(tgzBytes) {
  const tar = gunzipSync(tgzBytes)
  if (tar.length % block) throw Error('Truncated tar block')
  const entries = []
  const global = new Map()
  let local, checksumValid = true
  for (let offset = 0; offset < tar.length;) {
    const header = tar.subarray(offset, offset + block)
    if (header.equals(zero)) {
      if (local || tar.length - offset < 2 * block || tar.subarray(offset).some(Boolean))
        throw Error('Invalid tar terminator')
      return { tar, entries, checksumValid }
    }
    const stored = header.toString('latin1', 148, 156).replace(/^[ ]+|[ \0]+$/g, '')
    if (!/^[0-7]+$/.test(stored) || parseInt(stored, 8) !== checksum(header)) checksumValid = false
    if (header.toString('latin1', 257, 262) !== 'ustar') throw Error('Invalid USTAR header')
    const typeflag = String.fromCharCode(header[156] || 48)
    const extended = typeflag === 'x' || typeflag === 'g'
    const attrs = local ?? global
    const override = !extended && attrs.get('size')
    if (override && !/^\d+$/.test(override)) throw Error('Invalid PAX size')
    const size = override ? Number(override) : octal(header.subarray(124, 136))
    offset += block
    if (size > tar.length - offset) throw Error('Truncated tar payload')
    const body = tar.subarray(offset, offset + size)
    offset += Math.ceil(size / block) * block
    if (extended) {
      readPax(body, typeflag === 'g' ? global : (local ??= new Map(global)))
      continue
    }
    const prefix = field(header.subarray(345, 500))
    const name = attrs.get('path') ?? ((prefix ? prefix + '/' : '') + field(header.subarray(0, 100)))
    const mode = octal(header.subarray(100, 108))
    const shebang = body[0] === 35 && body[1] === 33 ? body.toString().split(/[\r\n]/, 1)[0] : null
    entries.push({ name, mode, size, typeflag, shebang, header, body })
    local = undefined
  }
  throw Error('Missing tar terminator')
}

export function inspectTarball(tgzBytes) {
  const { entries, checksumValid } = parse(tgzBytes)
  return { entries: entries.map(({ name, mode, size, typeflag, shebang }) =>
    ({ name, mode, size, typeflag, shebang })), checksumValid }
}

export function readPackage(tgzBytes) {
  const { tar, entries, checksumValid } = parse(tgzBytes)
  if (!checksumValid) throw Error('Invalid USTAR checksum')
  const files = new Map()
  for (const entry of entries) {
    const { name, typeflag } = entry
    const directory = typeflag === '5'
    const parts = (directory ? name.replace(/\/$/, '') : name).split('/')
    if (parts[0] !== 'package' || parts.some(p => !p || /[. ]$|[\\:\x00-\x1f]/.test(p) ||
        /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p))) throw Error('Unsafe package path')
    if (directory) continue
    if (typeflag !== '0' || files.has(name)) throw Error('Unsupported or duplicate tar entry')
    files.set(name, entry)
  }
  if (!files.has('package/package.json')) throw Error('Missing package.json')
  let manifest
  try { manifest = JSON.parse(files.get('package/package.json').body.toString()) }
  catch { throw Error('Invalid package.json') }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw Error('Invalid package.json')
  const bin = manifest.bin ?? {}
  if (Array.isArray(bin) || !['string', 'object'].includes(typeof bin)) throw Error('Invalid bin')
  const targets = new Set()
  for (const path of typeof bin === 'string' ? [bin] : Object.values(bin)) {
    if (typeof path !== 'string') throw Error('Invalid bin path')
    const name = 'package/' + path.replace(/^(?:\.\/)+/, '')
    if (!files.has(name)) throw Error('Missing bin target')
    targets.add(name)
  }
  for (const { name, shebang } of files.values()) {
    if (name.startsWith('package/scripts/') && /^#!\/usr\/bin\/env[ \t]+node(?:\s|$)/.test(shebang))
      targets.add(name)
  }
  return { tar, files, manifest, executables: [...targets] }
}

export function normalizeTarball(tgzBytes) {
  const { tar, files, executables } = readPackage(tgzBytes)
  for (const name of executables) {
    const { header } = files.get(name)
    header.write('0000755\0', 100, 'ascii')
    header.write(checksum(header).toString(8).padStart(6, '0') + '\0 ', 148, 'ascii')
  }
  const gzip = gzipSync(tar, { level: 9 })
  gzip[9] = 255 // Gzip OS = unknown on every pack host.
  return gzip
}
