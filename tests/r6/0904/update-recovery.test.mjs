import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import fs, { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { packageFixture } from '../0619/release-pack-tooling.cases.mjs'
import { createUpdates } from '../../../subscription/updates.ts'
import { archive } from '../../../subscription/update-contract.ts'

const name='dsh-smart-flash', current='0.9.4', offered='0.9.5'
const sum=b=>createHash('sha256').update(b).digest('hex')
const fromFile=spec=>resolve(spec.slice('file:'.length))
function payload(version){
  return { 'package.json':JSON.stringify({name,version}), 'lib/index.js':'// host '+version,
    'lib/client.js':'// panel '+version, 'cordis.patch.yml':'# test patch' }
}
const old=packageFixture(payload(current)), next=packageFixture(payload(offered))
function desk(t){
  const home=mkdtempSync(join(tmpdir(),'sf update ')),root=join(home,'state'),packageDir=join(home,'node_modules',name)
  mkdirSync(root);mkdirSync(join(packageDir,'lib'),{recursive:true})
  for(const [f,s] of Object.entries(payload(current)))writeFileSync(join(packageDir,f),s)
  const state=join(root,'updates.json'), stop=new AbortController(), trace=[],installs=[]
  const bundle={name,version:current,source:archive(current)}, f={old,next,online:true}
  const manager={
    async listBundles(){ return f.list ? f.list() : [{...bundle}] },
    async installBundle(spec,{expected}){
      installs.push({spec,expected})
      return f.install?.(spec,expected)??{application:'restart-required'}
    },
  }
  const fetch=async url=>{
    trace.push(url)
    if(!f.online)throw Error('offline')
    if(url.endsWith('/latest/download/release.json'))return Response.json({version:offered,sha256:sum(f.next)})
    if(url.endsWith('/download/v'+current+'/release.json'))return Response.json({version:current,sha256:sum(old)})
    if(url===archive(offered)){f.downloading?.();return new Response(f.next)}
    if(url===archive(current))return new Response(f.old)
    throw Error('unexpected request')
  }
  const load=()=>createUpdates({root,version:current,packageDir,manager:()=>manager,fetch,signal:stop.signal,
    changed(){},busy:()=>false,now:()=>1_800_000_000_000,leaving:()=>f.leaving?.()})
  t.after(()=>{stop.abort();rmSync(home,{recursive:true,force:true,maxRetries:2})})
  return Object.assign(f,{root,packageDir,bundle,load,state,trace,installs,read:()=>JSON.parse(readFileSync(state,'utf8'))})
}
const request=async u=>{await u.tick();u.command({kind:'installUpdate',version:offered});await u.tick()}

for(const mode of ['notify','auto','off'])test('a surviving old process with a newer saved source never claims recovery: '+mode,async t=>{
  const f=desk(t)
  writeFileSync(f.state,JSON.stringify({version:1,mode,installed:current,available:offered,manual:false,
    pending:{at:1_800_000_000_000,from:current,to:offered,pid:process.pid}}))
  f.bundle.source=archive(offered)
  const u=f.load();await u.tick()
  assert.equal(u.view().notice,'repair')
  assert.equal(u.view().available,undefined)
  assert.equal(u.view().mode,mode)
  assert.throws(()=>u.command({kind:'installUpdate',version:offered}))
  assert.deepEqual(f.installs,[])
  assert.deepEqual(f.trace,[])
})
test('a peer completing installation while we download asks for a restart, with no repeat install',async t=>{
  const f=desk(t)
  f.downloading=()=>Object.assign(f.bundle,{source:archive(offered),version:offered})
  const u=f.load();await request(u)
  assert.equal(u.view().notice,'restart')
  assert.equal(f.installs.length,0)
  assert.equal(f.read().pending,undefined)
})
test('an update hands DSH exactly the verified bytes and restores offline from a separate old archive',async t=>{
  const f=desk(t)
  f.install=(_spec,expected)=>{
    f.online=false
    return expected.version===offered?{application:'failed',stage:'enable'}:{application:'applied'}
  }
  const u=f.load();await request(u)
  assert.deepEqual(f.installs.map(i=>i.expected),[{name,version:offered},{name,version:current}])
  for(const [i,bytes] of [next,old].entries()){
    const spec=f.installs[i].spec
    assert.match(spec,/^file:/)
    assert.ok(fromFile(spec).startsWith(join(f.root,'recovery')))
    assert.deepEqual(readFileSync(fromFile(spec)),bytes)
  }
  assert.equal(u.view().notice,'restored')
  assert.equal(f.read().pending,undefined)
})
for(const issue of ['different-host','bad-backup','bad-target','blocked-cache'])test('nothing handed to DSH without matching recovery and target packages: '+issue,async t=>{
  const f=desk(t)
  if(issue==='different-host')writeFileSync(join(f.packageDir,'lib/index.js'),'// modified')
  if(issue==='bad-backup')f.old=Buffer.from('truncated')
  if(issue==='bad-target')f.next=packageFixture(payload('9.9.9'))
  if(issue==='blocked-cache')writeFileSync(join(f.root,'recovery'),'leave me alone')
  const u=f.load();await request(u)
  assert.equal(f.installs.length,0)
  assert.ok(['failed','backup','repair'].includes(u.view().notice))
  assert.equal(f.read().pending,undefined)
  if(issue==='blocked-cache')assert.equal(readFileSync(join(f.root,'recovery'),'utf8'),'leave me alone')
})
test('cancel while downloading keeps the old copy and creates no installation record',async t=>{
  const f=desk(t),u=f.load()
  f.downloading=()=>u.command({kind:'updateMode',mode:'off'})
  await request(u)
  assert.equal(u.view().mode,'off')
  assert.deepEqual(f.installs,[])
  assert.equal(f.read().pending,undefined)
  assert.equal(f.read().mode,'off')
})
test('a peer switching updates off during handover cancels even a fully staged replacement',async t=>{
  const f=desk(t),u=f.load()
  f.leaving=async()=>{writeFileSync(f.state,JSON.stringify({...f.read(),mode:'off'}))}
  await request(u)
  assert.deepEqual(f.installs,[])
  assert.equal(u.view().mode,'off')
  assert.equal(f.read().pending,undefined)
})
test('a changed staged archive is not given to the host on a delayed handover',async t=>{
  const f=desk(t),u=f.load()
  f.leaving=async()=>{
    const recovery=join(f.root,'recovery'),dir=join(recovery,readdirSync(recovery)[0])
    writeFileSync(join(dir,name+'-'+offered+'.tgz'),'interrupted write')
  }
  await request(u)
  assert.equal(f.installs.length,0)
  assert.equal(f.read().pending,undefined)
  assert.equal(u.view().notice,'conflict')
  assert.equal(u.view().recovery.version,offered)
})
test('an older local source after a restart is also inconsistent with newly loaded files',async t=>{
  const f=desk(t)
  f.bundle.source='file:/local/recovery/dsh-smart-flash-0.9.3.tgz'
  const u=f.load()
  await u.tick()
  assert.equal(u.view().notice,'repair')
  assert.deepEqual(f.trace,[])
})
test('an update that was switched off during the first fetch downloads nothing else',async t=>{
  const f=desk(t),u=f.load()
  f.downloading=()=>u.command({kind:'updateMode',mode:'off'})
  await request(u)
  assert.equal(f.trace.length,2)
})

for(const mode of ['missing','throws','no-version'])test('an unreadable install after a failed handover does not block the active copy: '+mode,async t=>{
  const f=desk(t),u=f.load()
  f.install=()=>{
    f.list=()=>{if(mode==='throws')throw Error('transient host error');return mode==='missing'?[]:[{name}]}
    return {application:'failed',stage:'install'}
  }
  await request(u)
  assert.equal(u.view().notice,'repair')
  assert.equal(u.view().available,undefined)
  assert.equal(u.installing(),false)
  assert.equal(f.read().pending,undefined)
  assert.equal(f.installs.length,1)
})
test('if a second instance has a different version there is no install button left',async t=>{
  const f=desk(t)
  f.downloading=()=>Object.assign(f.bundle,{source:archive(offered),version:offered})
  const u=f.load();await request(u)
  assert.equal(u.view().notice,'restart')
  assert.equal(u.view().available,undefined)
  assert.equal(f.installs.length,0)
})

for(const v of [current,offered])test('a damaged recovery file for '+v+' is preserved and identified separately from a network failure',async t=>{
  const f=desk(t)
  f.install=()=>({application:'failed',stage:'install'})
  const u=f.load()
  await request(u)
  const dir=join(f.root,'recovery'),space=join(dir,readdirSync(dir)[0]),file=join(space,name+'-'+v+'.tgz')
  writeFileSync(file,'keep this conflicting file')
  // Use a fresh owner, exactly like a new DSH process.
  const reopened=f.load()
  await request(reopened)
  assert.equal(reopened.view().notice,'conflict')
  assert.deepEqual(reopened.view().recovery,{folder:readdirSync(dir)[0],version:v})
  assert.throws(()=>reopened.command({kind:'installUpdate',version:offered}),/INVALID_UPDATE_COMMAND/)
  assert.equal(f.installs.length,1)
  assert.equal(f.read().pending,undefined)
  assert.equal(readFileSync(file,'utf8'),'keep this conflicting file')
  writeFileSync(file,v===current?old:next)
  f.install=undefined
  const repaired=f.load()
  await request(repaired)
  assert.equal(repaired.view().notice,'restart')
  assert.equal(repaired.view().recovery,undefined)
  assert.equal(f.installs.length,2)
})

test('a file placed by another writer while staging is never overwritten',async t=>{
  const f=desk(t),u=f.load(),write=fs.writeFileSync
  let file
  const patch=t.mock.method(fs,'writeFileSync',function(path,...args){
    const out=write(path,...args)
    if(!file&&String(path).includes(current+'.tgz.')&&String(path).endsWith('.tmp')){
      file=String(path).replace(/\.tgz\..*\.tmp$/,'.tgz')
      write(file,'other writer',{flag:'wx'})
    }
    return out
  })
  syncBuiltinESMExports()
  try { await request(u) } finally { patch.mock.restore();syncBuiltinESMExports() }
  assert.ok(file)
  assert.equal(readFileSync(file,'utf8'),'other writer')
  assert.equal(u.view().notice,'conflict')
  assert.equal(f.installs.length,0)
})

test('an unreadable old package does not mean that it differs from the release',async t=>{
  const f=desk(t)
  f.install=()=>({application:'failed',stage:'install'})
  await request(f.load())
  const u=f.load(),read=fs.readFileSync
  const patch=t.mock.method(fs,'readFileSync',function(path,...args){
    if(String(path).endsWith(current+'.tgz'))throw Object.assign(Error('busy'),{code:'EACCES'})
    return read(path,...args)
  })
  syncBuiltinESMExports()
  try { await request(u) } finally { patch.mock.restore();syncBuiltinESMExports() }
  assert.equal(u.view().notice,'backup')
  assert.equal(u.view().recovery,undefined)
  assert.equal(f.installs.length,1)
})

for(const concurrent of [false,true])test('exclusive creation also works on volumes without hard links, competing copy: '+concurrent,async t=>{
  const f=desk(t),u=f.load()
  let copied
  const patch=t.mock.method(fs,'linkSync',(_tmp,dest)=>{
    if(concurrent&&!copied){
      copied=dest
      writeFileSync(dest,'keep this copy',{flag:'wx'})
    }
    throw Object.assign(Error('no hard links'),{code:'ENOTSUP'})
  })
  syncBuiltinESMExports()
  try { await request(u) } finally { patch.mock.restore();syncBuiltinESMExports() }
  if(concurrent){
    assert.equal(u.view().notice,'conflict')
    assert.equal(readFileSync(copied,'utf8'),'keep this copy')
    assert.equal(f.installs.length,0)
  }else{
    assert.equal(u.view().notice,'restart')
    assert.deepEqual(readFileSync(fromFile(f.installs[0].spec)),next)
  }
})
