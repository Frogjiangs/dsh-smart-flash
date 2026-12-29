import { existsSync, renameSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { asObject, readState, writeState } from '../subscription/files.ts'
import { prepareWritableSqlite, sqliteFilePath, verifyPrivateSqliteFiles } from '../subscription/posix-perms.mjs'
import { ROUTES } from './contracts.ts'
import {
  LIMIT_GUARD, defaultEndpoints, isValidMonthlyResetDay, validateEndpoints, type EndpointConfig, type EndpointPlan, type EndpointStore,
  type PoolGroup,
} from './endpoints.ts'

export const ENDPOINTS_KEPT='设置没存上：线路设置读不了。请先到「管理线路和账号」点「用默认重建」，原来的设置会另存一份。'
const ENDPOINTS_BUSY='设置没存上：设置文件正被别的程序占用。请稍后再试，或先关掉那个程序。'
const ENDPOINTS_READONLY='设置没存上：磁盘满了，或设置文件是只读的。请先清出磁盘空间，再试一次。'

const SQLITE_BUSY=5
const SQLITE_LOCKED=6
const SQLITE_READONLY=8
const SQLITE_IOERR=10
const SQLITE_CORRUPT=11
const SQLITE_FULL=13
const SQLITE_CANTOPEN=14
const SQLITE_NOTADB=26

function sqlitePrimaryCode(error:unknown):number|undefined {
  const code=(error as {errcode?:unknown}|null)?.errcode
  return typeof code==='number'?(code & 0xff):undefined
}
const isCorruptDb=(code:number|undefined):boolean=>code===SQLITE_CORRUPT||code===SQLITE_NOTADB
const isBusyDb=(code:number|undefined):boolean=>code===SQLITE_BUSY||code===SQLITE_LOCKED
const isReadOnlyOrFull=(code:number|undefined):boolean=>code===SQLITE_READONLY||code===SQLITE_FULL
const isAbsentErr=(error:unknown):boolean=>(error as NodeJS.ErrnoException|null)?.code==='ENOENT'

const fsCode=(error:unknown)=>(error as NodeJS.ErrnoException|null)?.code
const readOnlyFailure=(error:unknown)=>isReadOnlyOrFull(sqlitePrimaryCode(error))||['EROFS','ENOSPC'].includes(fsCode(error)??'')
const storageUnavailable=(error:unknown)=>['EACCES','EPERM','ELOOP','EBUSY','EIO','ENOENT','ENOTDIR','EISDIR','EDQUOT'].includes(fsCode(error)??'')

const LEGACY_ROUTES:ReadonlySet<string>=new Set(ROUTES)

/** What goes into SQLite: limitMode lives in limit-modes.json and monthlyResetDay in the reset-day file beside the
 * database, so 0.2.16 and 0.2.25/0.2.26 (whose strict check drops a whole endpoint_config_v2 row over one unknown key)
 * read every row this version writes. */
function stripLimitModes(plan:EndpointPlan):EndpointPlan {
  return {
    revision:plan.revision,
    groups:plan.groups.map(({limitMode:_m,monthlyResetDay:_d,...g})=>g),
    endpoints:plan.endpoints.map(({limitMode:_m,...e})=>e),
  }
}

/** 0.2.27: each group's monthlyResetDay, by group id, in `<db>.monthly-resets.json` (version 1, files.ts). */
const GROUP_ID=/^[a-zA-Z0-9._-]{1,64}$/
function resetDaysFile(file:string,isMemory:boolean):string|undefined {
  if(isMemory||file.startsWith('file:'))return undefined
  return /\.sqlite$/i.test(file)?file.replace(/\.sqlite$/i,'.monthly-resets.json'):`${file}.monthly-resets.json`
}
function parseResetDays(raw:unknown):Map<string,number> {
  const out=new Map<string,number>()
  for(const [id,day] of Object.entries(asObject(asObject(raw)?.groups)??{})){
    if(out.size>=LIMIT_GUARD)break
    if(GROUP_ID.test(id)&&isValidMonthlyResetDay(day))out.set(id,day)
  }
  return out
}
function resetDaysOf(plan:EndpointPlan):Map<string,number> {
  return new Map(plan.groups.flatMap(g=>g.monthlyResetDay!==undefined?[[g.id,g.monthlyResetDay] as const]:[]))
}
function sameResetDays(a:ReadonlyMap<string,number>,b:ReadonlyMap<string,number>):boolean {
  return a.size===b.size&&[...a].every(([id,day])=>b.get(id)===day)
}
/** A day already on the group (a row an earlier 0.2.27 build wrote into SQLite) stays; the next save moves it out. */
function withResetDays(plan:EndpointPlan,days:ReadonlyMap<string,number>):EndpointPlan {
  if(!days.size)return plan
  return {...plan,groups:plan.groups.map(g=>g.monthlyResetDay===undefined&&days.has(g.id)?{...g,monthlyResetDay:days.get(g.id)!}:g)}
}

function isLegacyPlan(plan:EndpointPlan):boolean {
  return plan.groups.every(g=>LEGACY_ROUTES.has(g.route)&&g.limitSource===undefined&&g.limitMode===undefined&&g.monthlyResetDay===undefined)
    &&plan.endpoints.every(e=>LEGACY_ROUTES.has(e.route)&&e.limitSource===undefined&&e.limitMode===undefined&&e.paidApproved===undefined)
}

/** Strip 0.2.17 extensions (extra routes, limitSource, paidApproved) so endpoint_config stays 100% 0.2.15/0.2.16 compatible. */
function projectLegacy(plan:EndpointPlan):EndpointPlan {
  const groups:PoolGroup[]=plan.groups.filter(g=>LEGACY_ROUTES.has(g.route))
    .map(({id,route,label,limit})=>({id,route,label,limit}))
  const groupIds=new Set(groups.map(g=>g.id))
  const endpoints:EndpointConfig[]=plan.endpoints.filter(e=>LEGACY_ROUTES.has(e.route)&&groupIds.has(e.group))
    .map(({id,label,route,group,limit,enabled,providerRef})=>({
      id,label,route,group,limit,enabled,...(providerRef!==undefined?{providerRef}:{}),
    }))
  return validateEndpoints({revision:plan.revision,groups,endpoints})
}

/** The same account limits apply across all projects served by this Host.
 * Save a single versioned topology, never model keys, URLs, or spending grants.
 * A stored plan this version cannot read (corrupt, or written by a newer version) is never rewritten on its
 * own: a verbatim copy goes to endpoint_config_kept, reads give the initial plan with every endpoint off so
 * nothing is dispatched, saves are refused, and only rebuild() replaces it.
 *
 * Compatibility: `endpoint_config` ALWAYS keeps the 0.2.15/0.2.16 layout (legacy routes and fields only),
 * while 0.2.17 extensions (extra routes, limitSource, paidApproved) live in companion table `endpoint_config_v2`
 * updated atomically in the same transaction. Downgrading to 0.2.16 or 0.2.15 reads `endpoint_config` cleanly
 * without corruption or lockout. */
export class LocalEndpointStore implements EndpointStore {
  private db:DatabaseSync|null=null
  private readonly file:string
  private readonly isMemory:boolean
  private initial:EndpointPlan
  private locked:{rev:number;kind:'row'|'corrupt'|'busy'}|null=null
  private readOnly=false
  private legacyFallback=false
  /** Reset days in force (this process); `daysDirty` while the file has not taken the latest. */
  private readonly daysFile:string|undefined
  private days=new Map<string,number>()
  private daysDirty=false
  private noWait=false
  constructor(file:string,initial:EndpointPlan=defaultEndpoints()){
    this.file=file
    this.isMemory=sqliteFilePath(file)===':memory:'
    this.initial=validateEndpoints({...initial,revision:0})
    this.daysFile=resetDaysFile(file,this.isMemory)
    this.days=parseResetDays(readState(this.daysFile).ours)
    try{
      this.openWritable(2000)
      this.read()
    }catch(e){
      const code=sqlitePrimaryCode(e)
      if(readOnlyFailure(e)&&this.tryOpenReadOnly()){
        this.read()
        return
      }
      if(isCorruptDb(code)){
        this.locked={rev:0,kind:'corrupt'}
        return
      }
      if(isBusyDb(code)||code===SQLITE_IOERR||code===SQLITE_CANTOPEN||readOnlyFailure(e)||storageUnavailable(e)){
        this.locked={rev:0,kind:'busy'}
        return
      }
      throw e
    }
  }
  private disabledPlan(rev:number):EndpointPlan {
    return {...this.initial,revision:rev,endpoints:this.initial.endpoints.map(e=>({...e,enabled:false}))}
  }
  private openWritable(busyTimeoutMs:number):void {
    const path=prepareWritableSqlite(this.file)
    const db=new DatabaseSync(this.file)
    try{
      db.exec(`PRAGMA busy_timeout=${busyTimeoutMs};`)
      const modeRow=db.prepare('PRAGMA journal_mode').get() as {journal_mode?:unknown}|undefined
      if(String(modeRow?.journal_mode??'').toLowerCase()!=='wal'){
        const deadline=Date.now()+busyTimeoutMs
        for(let i=0;;i++){
          try{db.exec('PRAGMA journal_mode=WAL;');break}
          catch(e){if(i>=2||!isBusyDb(sqlitePrimaryCode(e))||Date.now()>=deadline)throw e}
        }
      }
      db.exec('PRAGMA synchronous=FULL;')
      const tables=db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('endpoint_config','endpoint_config_kept','endpoint_config_v2','endpoint_consent_epoch')",
      ).all()
      if(tables.length<4){
        db.exec(`CREATE TABLE IF NOT EXISTS endpoint_config (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1),
          rev INTEGER NOT NULL CHECK(rev>=0),
          body TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS endpoint_config_kept (
          at INTEGER NOT NULL,
          rev INTEGER NOT NULL,
          body TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS endpoint_consent_epoch (
          id TEXT PRIMARY KEY,
          generation INTEGER NOT NULL CHECK(generation>0)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS endpoint_config_v2 (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1),
          rev INTEGER NOT NULL CHECK(rev>=0),
          body TEXT NOT NULL
        ) STRICT;`)
      }
      const existing=db.prepare('SELECT 1 FROM endpoint_config WHERE singleton=1').get()
      if(!existing){
        const cleanInitial=stripLimitModes(this.initial)
        db.prepare('INSERT OR IGNORE INTO endpoint_config VALUES (1,0,?)').run(JSON.stringify(projectLegacy(cleanInitial)))
        if(!isLegacyPlan(cleanInitial)){
          db.prepare('INSERT OR IGNORE INTO endpoint_config_v2 VALUES (1,0,?)').run(JSON.stringify(cleanInitial))
        }
      }
      verifyPrivateSqliteFiles(path)
      this.db=db
      this.readOnly=false
    }catch(e){
      try{db.close()}catch{}
      throw e
    }
  }
  private tryOpenReadOnly():boolean {
    if(this.isMemory||!existsSync(sqliteFilePath(this.file)))return false
    let db:DatabaseSync|undefined
    try{
      db=new DatabaseSync(this.file,{readOnly:true})
      db.exec('PRAGMA busy_timeout=50;')
      db.prepare('SELECT rev,body FROM endpoint_config WHERE singleton=1').get()
      this.db=db
      this.readOnly=true
      return true
    }catch{
      try{db?.close()}catch{}
      return false
    }
  }
  private setAsideCorruptFile():void {
    if(this.isMemory)return
    const path=sqliteFilePath(this.file)
    const stamp=new Date().toISOString().replace(/[:.]/g,'-')
    let aside=`${path}.unreadable-${stamp}`
    for(let n=2;existsSync(aside);n++)aside=`${path}.unreadable-${stamp}-${n}`
    for(const [from,to] of [[path,aside],[`${path}-wal`,`${aside}-wal`],[`${path}-shm`,`${aside}-shm`]] as const){
      try{renameSync(from,to)}
      catch(e){if(!isAbsentErr(e))throw e}
    }
  }
  /** The stored plan could not be read; it is kept as is until rebuild(). */
  get unreadable():boolean{return this.locked!==null}
  /** Desktop recovery can use the legacy rows. They omit billing fields needed by the gateway. */
  get incomplete():boolean{return this.legacyFallback}
  private keepUnreadable(rev:number,body:unknown):EndpointPlan {
    if(this.db&&!this.readOnly&&typeof body==='string'){
      try{
        this.db.prepare('INSERT INTO endpoint_config_kept SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM endpoint_config_kept WHERE body=?)')
          .run(Date.now(),rev,body,body)
      }catch{}
    }
    this.locked={rev,kind:'row'}
    return this.disabledPlan(rev)
  }
  read():EndpointPlan{
    this.legacyFallback=false
    const plan=this.readStored()
    return this.locked?plan:withResetDays(plan,this.days)
  }
  /** Keep `next` as the reset days in force and write them out. Never throws: a file that will not take them only
   * loses them at the next restart (the 30-day fallback then applies; a reset day only orders subscription lines). */
  private keepResetDays(next:Map<string,number>):void{
    if(!sameResetDays(this.days,next)){this.days=next;this.daysDirty=true}
    const opts=this.noWait?{maxWaitMs:0}:undefined
    if(this.daysDirty&&this.daysFile&&writeState(this.daysFile,{version:1,groups:Object.fromEntries(next)},2,opts))this.daysDirty=false
  }
  /** One synchronous shutdown attempt. Do not reopen an unavailable store or wait on a writer. */
  withoutWait(write:()=>void):void{
    const db=this.db
    if(!db||this.readOnly)return
    const {timeout}=db.prepare('PRAGMA busy_timeout').get() as {timeout:number}
    db.exec('PRAGMA busy_timeout=0')
    this.noWait=true
    try{write()}finally{
      this.noWait=false
      if(this.db===db)db.exec(`PRAGMA busy_timeout=${timeout}`)
    }
  }
  private readFailure(error:unknown,rev:number):EndpointPlan{
    const code=sqlitePrimaryCode(error)
    if(isCorruptDb(code)){
      try{this.db?.close()}catch{}
      this.db=null
      this.locked={rev,kind:'corrupt'}
    }else if(isBusyDb(code)){
      this.locked={rev,kind:'busy'}
    }else throw error
    return this.disabledPlan(rev)
  }
  private readStored():EndpointPlan{
    if(!this.db){
      if(this.locked?.kind==='busy'){
        try{this.openWritable(10)}
        catch(e){
          const code=sqlitePrimaryCode(e)
          if(readOnlyFailure(e))this.tryOpenReadOnly()
          else if(isCorruptDb(code))this.locked={rev:0,kind:'corrupt'}
        }
      }
      if(!this.db)return this.disabledPlan(this.locked?.rev??0)
    }
    let row:Record<string,unknown>|undefined
    try{
      row=this.db.prepare('SELECT rev,body FROM endpoint_config WHERE singleton=1').get() as Record<string,unknown>|undefined
    }catch(e){
      return this.readFailure(e,this.locked?.rev??0)
    }
    let legacy:EndpointPlan
    try{
      if(!row||typeof row.body!=='string')throw Error()
      const result=validateEndpoints(JSON.parse(row.body))
      if(result.revision!==row.rev)throw Error()
      legacy=result
    }catch{
      const rev=typeof row?.rev==='number'&&Number.isSafeInteger(row.rev)&&row.rev>=0?row.rev:0
      return this.keepUnreadable(rev,row?.body)
    }
    let v2:Record<string,unknown>|undefined
    try{
      v2=this.db.prepare('SELECT rev,body FROM endpoint_config_v2 WHERE singleton=1').get() as Record<string,unknown>|undefined
    }catch(e){
      if(e instanceof Error&&/no such table:\s*(?:main\.)?endpoint_config_v2\b/i.test(e.message)){
        this.locked=null
        return legacy
      }
      return this.readFailure(e,legacy.revision)
    }
    if(!v2){
      this.locked=null
      return legacy
    }
    try{
      if(typeof v2.body!=='string')throw Error()
      const parsed=validateEndpoints(JSON.parse(v2.body))
      if(parsed.revision!==v2.rev)throw Error()
      if(v2.rev===legacy.revision){
        this.locked=null
        return parsed
      }
      throw Error()
    }catch{
      // Damaged extension row, or one 0.2.16 left behind: keep a verbatim copy and serve the legacy table, so every endpoint keeps working.
      this.legacyFallback=true
      if(!this.readOnly){
        try{
          if(typeof v2.body==='string'){
            const v2Rev=typeof v2.rev==='number'&&Number.isSafeInteger(v2.rev)&&v2.rev>=0?v2.rev:legacy.revision
            this.db.prepare('INSERT INTO endpoint_config_kept SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM endpoint_config_kept WHERE body=?)')
              .run(Date.now(),v2Rev,v2.body,v2.body)
          }
        }catch{}
      }
      this.locked=null
      return legacy
    }
  }
  private ensureWritableForMutation():DatabaseSync {
    if(this.readOnly&&this.db){
      const prev=this.db
      this.db=null
      try{prev.close()}catch{}
      try{
        this.openWritable(2000)
      }catch{
        this.tryOpenReadOnly()
        throw Error(ENDPOINTS_READONLY)
      }
    }
    if(!this.db)throw Error(this.locked?.kind==='busy'?ENDPOINTS_BUSY:ENDPOINTS_KEPT)
    return this.db
  }
  /** Separate from both strict JSON schemas so older builds can still read and save the plan. */
  consentEpoch(id:string):number{
    if(!this.db?.isOpen||this.locked)throw Error(ENDPOINTS_READONLY)
    const row=this.db.prepare('SELECT generation FROM endpoint_consent_epoch WHERE id=?').get(id)
    if(!row)return 0
    if(!Number.isSafeInteger(row.generation)||Number(row.generation)<1)throw Error(ENDPOINTS_READONLY)
    return Number(row.generation)
  }
  /** Serialize changes to plan-consent.json across desktop processes using the existing account database lock. */
  withConsentLock(write:()=>boolean):boolean{
    const db=this.ensureWritableForMutation()
    db.exec('BEGIN IMMEDIATE')
    try{return write()}finally{db.exec('ROLLBACK')}
  }
  /** Both tables in one transaction: an older version reads `endpoint_config`, this one the whole plan beside it.
   * `previous`: only over that revision (another window may have saved since). */
  private put(db:DatabaseSync,stored:EndpointPlan,previous?:EndpointPlan):void {
    // Another program holding the write lock is told in words the owner reads, never SQLite's own.
    try{db.exec('BEGIN IMMEDIATE')}catch(e){throw isBusyDb(sqlitePrimaryCode(e))?Error(ENDPOINTS_BUSY):e}
    try{
      const {changes}=db.prepare(`INSERT INTO endpoint_config(singleton,rev,body) VALUES (1,?,?)
        ON CONFLICT(singleton) DO UPDATE SET rev=excluded.rev,body=excluded.body
        WHERE endpoint_config.rev=coalesce(?,endpoint_config.rev)`)
        .run(stored.revision,JSON.stringify(projectLegacy(stored)),previous?.revision??null)
      if(previous&&changes!==1)throw Error('设置没存上：别处刚改过设置。请再试一次。')
      // Advance in the same transaction as the switch. A failed consent-file write cannot undo it.
      const next=new Map(stored.endpoints.map(e=>[e.id,e]))
      for(const ep of previous?.endpoints??[]){
        const after=next.get(ep.id)
        if(after&&ep.enabled===after.enabled&&ep.route===after.route&&ep.providerRef===after.providerRef)continue
        db.prepare(`INSERT INTO endpoint_consent_epoch VALUES (?,1) ON CONFLICT(id)
          DO UPDATE SET generation=generation+1`).run(ep.id)
      }
      if(isLegacyPlan(stored))db.prepare('DELETE FROM endpoint_config_v2 WHERE singleton=1').run()
      else db.prepare('INSERT INTO endpoint_config_v2 VALUES (1,?,?) ON CONFLICT(singleton) DO UPDATE SET rev=excluded.rev, body=excluded.body')
        .run(stored.revision,JSON.stringify(stored))
      db.exec('COMMIT')
    }catch(e){
      try{db.exec('ROLLBACK')}catch{}
      throw e
    }
  }
  save(plan:EndpointPlan):EndpointPlan{
    const previous=this.read()
    if(this.locked)throw Error(this.locked.kind==='busy'?ENDPOINTS_BUSY:ENDPOINTS_KEPT)
    const db=this.ensureWritableForMutation()
    const value=validateEndpoints(plan)
    // Strip limitMode and monthlyResetDay before writing to SQLite: they persist separately (limit-modes.json, the
    // reset-day file) so downgrading to 0.2.16 or 0.2.25/0.2.26 never meets an unknown strict field in endpoints.sqlite.
    const stored=stripLimitModes(validateEndpoints({...value,revision:value.revision+1}))
    if(previous.revision!==value.revision)throw Error('设置没存上：别处刚改过设置。请再试一次。')
    this.put(db,stored,previous)
    this.keepResetDays(resetDaysOf(value))
    return withResetDays(stored,this.days)
  }
  /** 「用默认重建」, only on the user's word: the initial plan replaces an unreadable one, whose verbatim copy
   * stays in endpoint_config_kept (or moved aside to endpoints.sqlite.unreadable-* for a corrupt SQLite file).
   * A readable plan is left alone; a live locked file is never moved aside. */
  rebuild():EndpointPlan{
    const current=this.read()
    if(!this.locked)return current
    if(this.locked.kind==='busy')throw Error(ENDPOINTS_BUSY)
    const rev=this.locked.rev+1
    if(this.locked.kind==='corrupt'){this.setAsideCorruptFile();this.openWritable(2000)}
    this.put(this.ensureWritableForMutation(),stripLimitModes(validateEndpoints({...this.initial,revision:rev})))
    return this.read()
  }
  close(){if(this.db?.isOpen)this.db.close()}
}
