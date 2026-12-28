import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const cli=fileURLToPath(new URL('../../../../scripts/smart-flash-cli.mjs',import.meta.url))
const run=(...args:string[])=>spawnSync(process.execPath,[cli,...args],{
  encoding:'utf8',env:{...process.env,SMART_FLASH_TOKEN:'sk-hidden-gateway',SMART_FLASH_API_KEY:'sk-hidden-probe'},
})

describe('Smart Flash CLI',()=>{
  it.each(['--help','init --help','serve --help','probe --help','--lang zh --help'])('prints %s and exits successfully',args=>{
    const result=run(...args.split(' '))
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).toContain('--lang en|zh')
    expect(result.stdout).toContain('--json')
  })
  it.each(['en','zh'])('emits one JSON document for %s',lang=>{
    const sample=run('probe','--format-sample','--lang',lang,'--json')
    const preview=run('serve','--dry-run','--lang',lang,'--port=19123','--json')
    expect(JSON.parse(sample.stdout)).toMatchObject({ok:true,sample:true,lang,title:lang==='zh'?'测试额度读取':'Test Quota Read'})
    expect(JSON.parse(preview.stdout)).toMatchObject({ok:true,running:false,lang,host:'127.0.0.1',port:19123})
    expect(sample.stdout+preview.stdout+sample.stderr+preview.stderr).not.toContain('sk-hidden')
  })
  it.each(['--model=mimo-v2.6-pro','--key-env=LAB','--timeout-ms=999999'])('rejects a missing probe adapter with %s',flag=>{
    const result=run('probe',flag,'--json')
    expect(result.status).toBe(1)
    expect(JSON.parse(result.stdout)).toMatchObject({command:'probe',ok:false,error:'args'})
  })
  it('lists supported clients and never repeats invalid input',()=>{
    const result=run('init','sk-hidden-argument','--json','--lang=zh')
    expect(result.status).toBe(1)
    expect(JSON.parse(result.stdout).text).toMatch(/未知客户端.*claude-code.*t3-code.*generic/)
    expect(result.stdout+result.stderr).not.toContain('sk-hidden')
  })
  const templates=new URL('../../../../subscription/harness/client-templates.mjs',import.meta.url)
  it.runIf(existsSync(templates))('uses the installed template renderer for OpenCode v1',()=>{
    const result=run('init','opencode','--opencode-version=1','--port=12345','--model=demo','--json')
    expect(result.status).toBe(0)
    const guide=JSON.parse(result.stdout)
    expect(JSON.parse(guide.snippet).provider.smart_flash.options.baseURL).toBe('http://127.0.0.1:12345/v1')
    expect(guide.snippet).not.toContain('sk-hidden')
  })
})
