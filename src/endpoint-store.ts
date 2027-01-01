import { existsSync, renameSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { asObject } from '../subscription/files.ts'
import { prepareWritableSqlite, sqliteFilePath, verifyPrivateSqliteFiles } from '../subscription/posix-perms.mjs'
import { ROUTES } from './contracts.ts'
import {
  defaultEndpoints, validateEndpoints, type EndpointConfig, type EndpointPlan, type EndpointStore, type PoolGroup,
} from './endpoints.ts'
import { ResetDays } from './reset-days.ts'

export const ENDPOINTS_KEPT='设置没存上：线路设置读不了。请先到「管理线路和账号」点「用默认重建」，原来的设置会另存一份。'
const ENDPOINTS_BUSY='设置没存上：设置文件正被别的程序占用。请稍后再试，或先关掉那个程序。'
const ENDPOINTS_READONLY='设置没存上：磁盘满了，或设置文件是只读的。请先清出磁盘空间，再试一次。'

// All supported endpoint schemas use SQLite's original user_version (0).
const supported=(db:DatabaseSync)=>db.prepare('PRAGMA user_version').get()?.user_version===0
const ENDPOINTS_NEWER='设置没存上：无法识别这个版本的线路设置，已保留原文件。'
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
 * An unreadable plan gives the initial plan with every endpoint off and refuses saves.
 * Rebuild preserves the damaged file or unrecognized row before replacing it. An unsupported database version blocks rebuild.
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
  private locked:{rev:number;kind:'row'|'corrupt'|'busy'|'future'}|null=null
  private readOnly=false
  private legacyFallback=false
  private unsupportedExtension?:string
  private readonly days:ResetDays
  private noWait=false
  constructor(file:string,initial:EndpointPlan=defaultEndpoints()){
    this.file=file
    this.isMemory=sqliteFilePath(file)===':memory:'
    this.initial=validateEndpoints({...initial,revision:0})
    this.days=new ResetDays(this.isMemory?undefined:file)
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
      if(!supported(db)){db.close();this.locked={rev:0,kind:'future'};return}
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
      const init=tables.length<4||!db.prepare('SELECT 1 FROM endpoint_config WHERE singleton=1').get()
      if(init){
        db.exec('BEGIN IMMEDIATE')
        if(!supported(db)){db.exec('ROLLBACK');db.close();this.locked={rev:0,kind:'future'};return}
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
        if(!db.prepare('SELECT 1 FROM endpoint_config WHERE singleton=1').get()){
          const cleanInitial=stripLimitModes(this.initial)
          db.prepare('INSERT OR IGNORE INTO endpoint_config VALUES (1,0,?)').run(JSON.stringify(projectLegacy(cleanInitial)))
          if(!isLegacyPlan(cleanInitial)){
            db.prepare('INSERT OR IGNORE INTO endpoint_config_v2 VALUES (1,0,?)').run(JSON.stringify(cleanInitial))
          }
        }
        db.exec('COMMIT')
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
  /** The stored plan could not be read and its settings are kept as is. */
  get unreadable():boolean{return this.locked!==null}
  get newerFormat():boolean{return this.locked?.kind==='future'}
  /** Desktop recovery can use the legacy rows. They omit billing fields needed by the gateway. */
  get incomplete():boolean{return this.legacyFallback}
  get needsRebuild():boolean{return this.unsupportedExtension!==undefined}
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
    this.unsupportedExtension=undefined
    const plan=this.readStored()
    if(this.locked)return plan
    this.days.follow()
    return this.days.on(plan)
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
    const db=this.db
    let row:Record<string,unknown>|undefined
    let v2:Record<string,unknown>|undefined
    let future=false
    let readErr:unknown, readErrStage:'main'|'v2'|undefined
    const started=!db.isTransaction
    try{
      if(started)db.exec('BEGIN DEFERRED')
      if(!supported(db)){
        future=true
      }else{
        row=db.prepare('SELECT rev,body FROM endpoint_config WHERE singleton=1').get() as Record<string,unknown>|undefined
        try{
          v2=db.prepare('SELECT rev,body FROM endpoint_config_v2 WHERE singleton=1').get() as Record<string,unknown>|undefined
        }catch(e){
          if(!(e instanceof Error&&/no such table:\s*(?:main\.)?endpoint_config_v2\b/i.test(e.message))){
            readErr=e; readErrStage='v2'
          }
        }
      }
    }catch(e){
      readErr=e; readErrStage='main'
    }finally{
      if(started&&db.isOpen&&db.isTransaction){try{db.exec('ROLLBACK')}catch{}}
    }
    if(readErrStage==='main')return this.readFailure(readErr,this.locked?.rev??0)
    if(future){
      this.locked={rev:0,kind:'future'}
      return this.disabledPlan(0)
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
    if(readErrStage==='v2')return this.readFailure(readErr,legacy.revision)
    if(!v2){
      this.locked=null
      return legacy
    }
    let raw:unknown
    try{
      if(typeof v2.body!=='string')throw Error()
      raw=JSON.parse(v2.body)
      const parsed=validateEndpoints(raw)
      if(parsed.revision!==v2.rev)throw Error()
      if(v2.rev===legacy.revision){
        this.locked=null
        return parsed
      }
      throw Error()
    }catch{
      // Damaged extension row, or one 0.2.16 left behind: keep a verbatim copy and serve the legacy table, so every endpoint keeps working.
      this.legacyFallback=true
      // A complete object at the current revision can belong to a newer writer. Never replace
      // it with the legacy projection, even though the desktop can still read that projection.
      if(v2.rev===legacy.revision&&asObject(raw)&&typeof v2.body==='string')this.unsupportedExtension=v2.body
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
  /** Other DSH processes use the same database. A close followed by a reopen can have the same
   * visible switch but a different generation. Read both numbers in one SQLite snapshot. */
  planStamp(endpoint?:string){
    const db=this.db
    if(!db?.isOpen||this.locked)return
    try{
      if(!supported(db))return
      const row=endpoint===undefined
        ?db.prepare('SELECT rev,0 AS epoch FROM endpoint_config WHERE singleton=1').get()
        :db.prepare('SELECT rev,coalesce((SELECT generation FROM endpoint_consent_epoch WHERE id=?),0) AS epoch FROM endpoint_config WHERE singleton=1').get(endpoint)
      if(!row||!Number.isSafeInteger(row.rev)||!Number.isSafeInteger(row.epoch)||Number(row.rev)<0||Number(row.epoch)<0)return
      return {revision:Number(row.rev),generation:Number(row.epoch)}
    }catch{return}
  }
  /** Separate from both strict JSON schemas so older builds can still read and save the plan. */
  consentEpoch(id:string):number{
    if(!this.db?.isOpen||this.locked||!supported(this.db))throw Error(ENDPOINTS_READONLY)
    const row=this.db.prepare('SELECT generation FROM endpoint_consent_epoch WHERE id=?').get(id)
    if(!row)return 0
    if(!Number.isSafeInteger(row.generation)||Number(row.generation)<1)throw Error(ENDPOINTS_READONLY)
    return Number(row.generation)
  }
  private advanceEpoch(db:DatabaseSync,id:string){
    db.prepare(`INSERT INTO endpoint_consent_epoch VALUES (?,1) ON CONFLICT(id)
      DO UPDATE SET generation=generation+1`).run(id)
  }
  /** A withdrawal invalidates earlier clicks, even if there was no saved word yet. Check the caller's
   * generations and advance them under the same writer lock as changes to plan-consent.json. */
  withConsentLock(write:()=>boolean,withdrawn?:()=>readonly string[],noWait=false):boolean{
    return this.withWriter(write,withdrawn,noWait)
  }
  /** Shared files are replaced atomically, but a read and a later replace also need to be one operation. */
  withSettingsLock(write:()=>boolean,noWait=false):boolean{
    try{return this.withWriter(write,undefined,noWait)}catch{return false}
  }
  private withWriter(write:()=>boolean,withdrawn?:()=>readonly string[],noWait=false):boolean{
    if(noWait&&!this.noWait){
      let saved=false
      this.withoutWait(()=>{saved=this.withWriter(write,withdrawn)})
      return saved
    }
    const db=this.ensureWritableForMutation()
    db.exec('BEGIN IMMEDIATE')
    let committed=false
    try{
      if(!supported(db))throw Error(ENDPOINTS_READONLY)
      const ids=withdrawn?.()??[]
      const saved=write()
      if(ids.length){
        for(const id of ids)this.advanceEpoch(db,id)
        db.exec('COMMIT')
        committed=true
      }
      return saved
    }finally{if(!committed)db.exec('ROLLBACK')}
  }
  /** Both tables in one transaction: an older version reads `endpoint_config`, this one the whole plan beside it.
   * `previous`: only over that revision (another window may have saved since). */
  private put(db:DatabaseSync,stored:EndpointPlan,previous?:EndpointPlan):void {
    // Another program holding the write lock is told in words the owner reads, never SQLite's own.
    try{db.exec('BEGIN IMMEDIATE')}catch(e){throw isBusyDb(sqlitePrimaryCode(e))?Error(ENDPOINTS_BUSY):e}
    try{
      if(!supported(db))throw Error(ENDPOINTS_READONLY)
      if(this.unsupportedExtension!==undefined){
        // Explicit rebuild only. Keep the exact extension in this transaction, or leave both tables alone.
        const row=db.prepare('SELECT rev,body FROM endpoint_config_v2 WHERE singleton=1').get()
        if(row?.rev!==previous?.revision||row?.body!==this.unsupportedExtension)throw Error(ENDPOINTS_NEWER)
        db.prepare('INSERT INTO endpoint_config_kept SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM endpoint_config_kept WHERE body=?)')
          .run(Date.now(),row.rev,this.unsupportedExtension,this.unsupportedExtension)
      }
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
        this.advanceEpoch(db,ep.id)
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
  save(plan:EndpointPlan,from?:EndpointPlan):EndpointPlan{
    const previous=this.read()
    if(this.locked?.kind==='future'||this.needsRebuild)throw Error(ENDPOINTS_NEWER)
    if(this.locked)throw Error(this.locked.kind==='busy'?ENDPOINTS_BUSY:ENDPOINTS_KEPT)
    const db=this.ensureWritableForMutation()
    const value=validateEndpoints(plan)
    // Strip limitMode and monthlyResetDay before writing to SQLite: they persist separately (limit-modes.json, the
    // reset-day file) so downgrading to 0.2.16 or 0.2.25/0.2.26 never meets an unknown strict field in endpoints.sqlite.
    const stored=stripLimitModes(validateEndpoints({...value,revision:value.revision+1}))
    if(previous.revision!==value.revision)throw Error('设置没存上：别处刚改过设置。请再试一次。')
    this.put(db,stored,previous)
    this.days.save(value,from??previous,previous,write=>this.withSettingsLock(write),this.noWait?{maxWaitMs:0}:undefined)
    return this.days.on(stored)
  }
  /** 「用默认重建」, only on the user's word: the initial plan replaces an unreadable one, whose verbatim copy
   * stays in endpoint_config_kept (or moved aside to endpoints.sqlite.unreadable-* for a corrupt SQLite file).
   * A readable plan is left alone; a live locked file is never moved aside. */
  rebuild():EndpointPlan{
    const current=this.read()
    if(this.needsRebuild){
      const defaults=stripLimitModes(validateEndpoints({...this.initial,revision:current.revision+1}))
      this.put(this.ensureWritableForMutation(),defaults,current)
      return this.read()
    }
    if(!this.locked)return current
    if(this.locked.kind==='busy')throw Error(ENDPOINTS_BUSY)
    if(this.locked.kind==='future')throw Error(ENDPOINTS_NEWER)
    const rev=this.locked.rev+1
    if(this.locked.kind==='corrupt'){this.setAsideCorruptFile();this.openWritable(2000)}
    this.put(this.ensureWritableForMutation(),stripLimitModes(validateEndpoints({...this.initial,revision:rev})))
    return this.read()
  }
  close(){if(this.db?.isOpen)this.db.close()}
}
