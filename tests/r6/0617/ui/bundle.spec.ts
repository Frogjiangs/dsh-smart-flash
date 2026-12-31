/** The card reaches the browser through pure templates only: no Node built-ins, Host code or gateway engine. */
import {readFileSync} from 'node:fs'
import {builtinModules} from 'node:module'
import {resolve} from 'node:path'
import {build} from 'esbuild'
import {expect,it} from 'vitest'

const root=resolve(import.meta.dirname,'../../../..')
const read=(path:string)=>readFileSync(resolve(root,path),'utf8')
const NODE=new Set([...builtinModules,...builtinModules.map(name=>'node:'+name)])

// Same options as scripts/build-package.mjs, without writing a file.
async function bundle(entry:string){
  const {metafile,outputFiles}=await build({
    absWorkingDir:root,entryPoints:[entry],bundle:true,packages:'external',write:false,metafile:true,outfile:'lib/check.js',
    platform:'browser',format:'cjs',target:'es2022',jsx:'automatic',logLevel:'silent',
    define:{__HB_VERSION__:'"0.0.0"',__SMART_CSS__:'""'},
  })
  return {
    inputs:Object.keys(metafile.inputs).map(path=>path.replaceAll('\\','/')).sort(),
    externals:[...new Set(Object.values(metafile.outputs).flatMap(o=>o.imports.map(i=>i.path)))].sort(),
    code:outputFiles[0]!.text,
  }
}

it('bundles the card from an exact list of browser-safe files',async()=>{
  const {inputs,externals,code}=await bundle('subscription/client-gateway.tsx')
  expect(externals).toEqual(['react','react/jsx-runtime'])
  expect(inputs).toEqual([
    'subscription/client-gateway-i18n.ts','subscription/client-gateway-picker.tsx','subscription/client-gateway-telemetry.tsx','subscription/client-gateway.tsx',
    'subscription/client-i18n-map.ts','subscription/client-i18n-phrases.ts','subscription/client-i18n-terms.ts','subscription/client-i18n.ts',
    'subscription/client-tool-usage.tsx','subscription/client-ui.tsx','subscription/gateway-contract.ts','subscription/gateway-telemetry.mjs','subscription/harness/error-hints.mjs',
    ...['catalog','cli-agents','community-json','community-next','community-plan','community-toml','community','ide-extensions','ides-and-frameworks','index','launchers','providers','write30-recipes'].map(name=>`subscription/harness/templates/${name}.mjs`),
    'subscription/probe-format-i18n.mjs',
    // The date of the reference rates (client-tool-usage.tsx) comes with the plan guide and its catalog.
    ...['bailian-profiles.mjs','catalog-0615.mjs','chutes-profiles.mjs','glm-kimi-profiles.mjs','minimax-profiles.mjs','plan-guide.mjs','savings.ts','stepfun-profiles.mjs','tencent-profiles.mjs','venice-profiles.mjs','zenmux-profiles.mjs'].map(name=>'subscription/profiles/'+name),
  ])
  expect(code).not.toMatch(/require\("node:|createGateway|openPoolStore|bootOwner/)
})

it('keeps Node built-ins out of the whole client bundle',async()=>{
  const {inputs,externals}=await bundle('subscription/client.tsx')
  expect(externals.filter(name=>NODE.has(name))).toEqual([])
  expect(inputs.filter(path=>/subscription\/harness\/(?!templates\/|error-hints\.mjs$)|^scripts\//.test(path))).toEqual([])
})

it('leaves the token no way into storage, logs or markup',()=>{
  for(const file of ['client-gateway.tsx','client-gateway-picker.tsx','client-gateway-i18n.ts','client-gateway-telemetry.tsx','client-tool-usage.tsx','gateway-telemetry.mjs'])
    expect(read('subscription/'+file),file).not.toMatch(/console\.|localStorage|sessionStorage|indexedDB|document\.cookie|dangerouslySetInnerHTML|innerHTML/)
})

it('scopes the styles to the card and stacks it on narrow widths',()=>{
  const css=read('subscription/client.css').replaceAll('\r\n','\n')
  const from=css.indexOf('/* 06b'),block=css.slice(from,css.indexOf('/* 07',from))
  expect(from).toBeGreaterThan(0)
  for(const line of block.split('\n').slice(1))if(line&&line!=='}'&&!line.startsWith('@container'))expect(line).toMatch(/^\.sfl \.sfl-gateway/)
  expect(block).toMatch(/max-width:480px\)\{[\s\S]*grid-template-columns:minmax\(0,1fr\)[\s\S]*min-height:36px/)
  expect(block).toMatch(/white-space:pre-wrap;overflow-wrap:anywhere/)
  expect(block).not.toMatch(/#[\da-f]{3,8}\b|rgba?\(/i)
})
