import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import * as publish from '../../scripts/publish.mjs'
import { runProbes } from '../../scripts/l1-micro-probes.mjs'

const here = resolve(import.meta.dirname, '../..')
function sample(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sfl-export-l1-'))
  t.after(() => {
    assert.equal(resolve(dir, '..'), resolve(tmpdir()))
    rmSync(dir, {recursive:true,force:true})
  })
  const write = (name, body) => {
    const file = join(dir, name)
    mkdirSync(resolve(file,'..'), {recursive:true})
    writeFileSync(file, body)
  }
  write('vitest.config.ts', "export default {setupFiles: ['tests/r6/clock.ts']}")
  write('tests/r6/clock.ts', 'export {}')
  write('tests/r6/0906/demo.spec.ts', "import '../service/legacy-ark.ts'")
  return {dir, write}
}
test('L1 uses the same public names as the release, even for a detached tree', t => {
  const {dir,write} = sample(t)
  assert.throws(()=>publish.checkExport(dir), /needs tests\/r6\/service\/legacy-ark\.ts/)
  write('tests/r6/service/legacy-ark.ts', 'export {}')
  assert.equal(publish.checkExport(dir),4)
  write('tests/r6/0906/demo.spec.ts', "import '../service/only-local.ts'")
  write('tests/r6/service/only-local.ts','export {}')
  assert.throws(()=>publish.checkExport(dir),/needs .*only-local/)
})
test('the candidate export also rejects non-public files and includes a new worktree test',t=>{
  const {dir,write}=sample(t)
  write('tests/r6/service/legacy-ark.ts', 'export {}')
  execFileSync('git',['init','-q'],{cwd:dir, windowsHide:true})
  execFileSync('git',['add','.'],{cwd:dir, windowsHide:true})
  assert.equal(publish.checkExport(dir),4)
  write('docs/broken.md',Buffer.from([0,1,2]))
  assert.throws(()=>publish.checkExport(dir),/Private or binary/)
})
test('L1 runs the new check with the five existing probes',async()=>{
  const result = await runProbes(here)
  assert.equal(result.probes.length,6)
  assert.equal(result.probes.at(-1).id,'p6-export-closure')
  assert.equal(result.failed,0,JSON.stringify(result.probes.filter(p=>!p.ok)))
})
