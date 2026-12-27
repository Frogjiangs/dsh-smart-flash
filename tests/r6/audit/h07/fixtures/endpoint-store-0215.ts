import { DatabaseSync } from 'node:sqlite'
import { defaultEndpoints, validateEndpoints, type EndpointPlan, type EndpointStore } from '../../../../../src/endpoints.ts'

/** The same account limits apply across all projects served by this Host.
 * Save a single versioned topology, never model keys, URLs, or spending grants. */
export class LocalEndpointStore implements EndpointStore {
  private db:DatabaseSync
  constructor(file:string,initial:EndpointPlan=defaultEndpoints()){
    const db=this.db=new DatabaseSync(file)
    try{
      db.exec(`PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS endpoint_config (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1),
          rev INTEGER NOT NULL CHECK(rev>=0),
          body TEXT NOT NULL
        ) STRICT;`)
      db.prepare('INSERT OR IGNORE INTO endpoint_config VALUES (1,0,?)').run(JSON.stringify(validateEndpoints({...initial,revision:0})))
      this.read()
    }catch(e){db.close();throw e}
  }
  read():EndpointPlan{
    const row=this.db.prepare('SELECT rev,body FROM endpoint_config WHERE singleton=1').get()
    try{
      if(!row||typeof row.body!=='string')throw Error()
      const result=validateEndpoints(JSON.parse(row.body))
      if(result.revision!==row.rev)throw Error()
      return result
    }catch{throw Error('API 接入配置已损坏，请先恢复上次可用的配置。')}
  }
  save(plan:EndpointPlan):EndpointPlan{
    const value=validateEndpoints(plan)
    const stored=validateEndpoints({...value,revision:value.revision+1})
    const update=this.db.prepare('UPDATE endpoint_config SET rev=?,body=? WHERE singleton=1 AND rev=?')
    if(update.run(stored.revision,JSON.stringify(stored),value.revision).changes!==1)
      throw Error('另一窗口已更新 API 接入配置。请刷新后重新编辑。')
    return stored
  }
  close(){if(this.db.isOpen)this.db.close()}
}
