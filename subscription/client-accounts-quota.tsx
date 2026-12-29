import {useId,useRef,useState,type JSX} from 'react'
import {t,useLocale} from './client-i18n.ts'
import type {CatalogProfile} from './profiles/catalog-0615.mjs'
import {validateQuotaCredential} from './quota-adapters/credential-kind.mjs'

type Props={
  profile:NonNullable<CatalogProfile['quotaCredential']>
  save:(value:string|null)=>Promise<void>
}

export function QuotaKeyEditor({profile,save}:Props):JSX.Element {
  useLocale()
  const id=useId(), input=useRef<HTMLInputElement>(null)
  const [open,setOpen]=useState(false)
  const [state,setState]=useState<'idle'|'invalid'|'saving'|'saved'|'cleared'|'failed'>('idle')
  const busy=state==='saving'
  const submit=async(clear=false)=>{
    if(!input.current||busy)return
    const value=clear?null:input.current.value.trim()
    input.current.value=''
    if(!clear&&!validateQuotaCredential(profile.kind,value)){setState('invalid');return}
    setState('saving')
    try{await save(value);setState(clear?'cleared':'saved')}catch{setState('failed')}
  }
  return <div className="sfl-probe-actions sfl-probe-key">
    <button type="button" className="sfl-btn" data-sfl="edit-quota-key" disabled={busy} aria-expanded={open}
      aria-controls={id} onClick={()=>{setOpen(!open);setState('idle')}}>
      {open?t('收起管理密钥','Close key settings'):t('设置管理密钥（可选）','Set management key (optional)')}
    </button>
    {open&&<div id={id}>
      <label htmlFor={id+'-key'}>{t('用量查询管理密钥','Usage management key')}</label>
      <div className="sfl-note">{t('请从同一账号创建，仅用于查用量。','Create it on the same account. Used only for usage checks.')} {profile.keyPage}</div>
      <input id={id+'-key'} className="sfl-input" type="password" autoComplete="off" spellCheck={false}
        ref={input} placeholder="sk-mg-v1-…" disabled={busy} aria-invalid={state==='invalid'}
        onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing){e.preventDefault();e.stopPropagation();void submit()}}}/>
      <div className="sfl-probe-actions">
        <button type="button" className="sfl-btn" data-sfl="save-quota-key" disabled={busy} onClick={()=>void submit()}>{t('保存','Save')}</button>
        <button type="button" className="sfl-btn" data-sfl="clear-quota-key" disabled={busy} onClick={()=>void submit(true)}>{t('清除管理密钥','Clear management key')}</button>
      </div>
      <div role="status" aria-live="polite">
        {state==='invalid'&&t('请填写 sk-mg-v1- 开头的管理密钥。','Enter a management key starting with sk-mg-v1-.')}
        {state==='saving'&&t('正在保存…','Saving…')}
        {state==='saved'&&t('已保存。可点「测试额度读取」查看用量。','Saved. Test the quota read to check usage.')}
        {state==='cleared'&&t('已清除。此账号将不再查询余量。','Cleared. Usage checks are off for this account.')}
        {state==='failed'&&t('未能更新管理密钥，请核对账号后重试。','Could not update the management key. Check the account and try again.')}
      </div>
    </div>}
  </div>
}
