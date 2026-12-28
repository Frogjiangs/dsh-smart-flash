import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { fix0755, verifyReleaseTgz } from './verify-release-tgz.mjs'

const { name, version } = JSON.parse(readFileSync('package.json', 'utf8'))
const file = name.replace(/^@/, '').replace('/', '-') + '-' + version + '.tgz'
fix0755(file)
const bytes = readFileSync(file)
const result = verifyReleaseTgz(bytes)
if (result.version !== version) throw Error('Unexpected release version')
const sha256 = createHash('sha256').update(bytes).digest('hex')
writeFileSync('SHA256SUMS', sha256 + '  ' + file + '\n')
console.log(JSON.stringify({ ...result, file, sha256 }))
