#!/usr/bin/env node
/** DSH-native subscription preflight and an explicit, one-request live check.
 * Uses the installed runtime's credential service and its own pi-ai adapter.
 * There is no generic URL, input text, API key, or fallback parameter. */
import {existsSync,readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {resolveDshAppDir} from './xplat-cli-paths.mjs'
import {confirmSubscription, subscriptionProfile, GO} from '../subscription/native.mjs'
import {DEFAULT_REGISTRY} from '../subscription/channels.ts'

function takeLang(argv) {
  const eq=argv.findIndex(arg=>arg.startsWith('--lang='))
  if(eq>=0)return argv.splice(eq,1)[0].slice(7)
  const sp=argv.indexOf('--lang')
  if(sp>=0){
    const next=argv[sp+1]
    if(next!==undefined&&!next.startsWith('-'))return argv.splice(sp,2)[1]
    argv.splice(sp,1)
    return ''
  }
  return process.env.SMART_FLASH_LOCALE?.trim()||process.env.DSH_LOCALE?.trim()
}

// The default report is machine-readable JSON. Keep its codes and only add prose on request.
function englishMessage({phase,error}) {
  if(!error){
    if(phase==='prepared-no-send')return 'Model capabilities confirmed. No request was sent.'
    if(phase==='entitlement-ok')return 'Subscription allowance confirmed. No model request was sent.'
    return 'Subscription verified with one model request.'
  }
  const messages={
    USAGE_REQUIRES_DSH_DIRECTORY_PROVIDER_AND_ACTION:`Usage: node scripts/check-subscription.mjs <DSH directory> <${GO}|ollama-cloud> <usage|check|capability> [--lang=en]`,
    INVALID_PROVIDER_BINDING:'Check the provider configuration in DSH.',
    UNAPPROVED_PROVIDER_TARGET:'The configured provider, model or endpoint is not approved for this check.',
    MODEL_NOT_CONFIGURED:'Configure the required Flash model in DSH.',
    FLASH_1214_NOT_CONFIRMED:'The provider catalog did not confirm Flash 1214.',
    PROVIDER_CHANGED:'The provider configuration changed during the check.',
    NOT_CONFIGURED:'No credential is configured for this provider.',
    INVALID_CREDENTIAL:'The provider credential has an invalid format.',
    METER_EXPIRED:'The usage data has expired. Refresh it and try again.',
    METER_UNAVAILABLE:'The provider did not return usable quota data.',
    INCLUDED_USAGE_UNKNOWN:'Could not determine the included subscription allowance.',
    INSUFFICIENT_INCLUDED_ALLOWANCE:'Could not confirm sufficient included allowance.',
    UNEXPECTED_PREPARED_CALL:'The prepared request did not match the approved settings.',
    NO_VERIFIED_RESPONSE:'Could not verify the model response.',
    DSH_HOST_UNAVAILABLE:'The DSH runtime is unavailable.',
    TIMEOUT:'The subscription check timed out.',
    ETIMEDOUT:'The connection timed out.',
    UND_ERR_CONNECT_TIMEOUT:'The connection timed out.',
    ECONNRESET:'The connection was reset.',
    ECONNREFUSED:'The connection was refused.',
    ENOTFOUND:'The provider host name could not be resolved.',
  }
  if(/^SERVICE_HTTP_\d{3}$/.test(error))return 'The provider returned HTTP '+error.slice(-3)+'.'
  return messages[error]??'The subscription check failed.'
}
// Select a usable host package before loading any plugin or reading its profile.
function resolveHost(installation) {
  const modules=['cordis','dsh-home-paths','dsh-credentials-local','dsh-llm','dsh-llm-pi-ai']
  const dir=resolveDshAppDir(installation,{existsSync(manifest){
    if(!existsSync(manifest))return false
    const require=createRequire(manifest)
    require.resolve('yaml')
    for(const name of modules)require.resolve('@deepseek-ai/'+name)
    return true
  }})
  if(!dir)throw Error('DSH_HOST_UNAVAILABLE')
  return createRequire(join(dir,'package.json'))
}

async function main(args) {
  const lang=takeLang(args)
  const [installation, provider, action]=args
  const report={attempts:0,phase:'configuration',simulation:false}
  let ctx
  try {
    if(!installation?.trim()||![GO,'ollama-cloud'].includes(provider)||!['usage','check','capability'].includes(action))
      throw Error('USAGE_REQUIRES_DSH_DIRECTORY_PROVIDER_AND_ACTION')
    const require=resolveHost(installation)
    const load=name=>import(pathToFileURL(require.resolve('@deepseek-ai/'+name)).href)
    const {Context}=await load('cordis')
    const {dshPath}=await load('dsh-home-paths')
    const {LocalCredentialProvider}=await load('dsh-credentials-local')
    const {LlmRuntime}=await load('dsh-llm')
    const adapter=await load('dsh-llm-pi-ai')
    const yaml=require('yaml')
    // Only import the named provider declaration; no project config, agents,
    // arbitrary patches or other providers run in this connectivity check.
    const layers=yaml.parse(readFileSync(dshPath('profiles','desktop','cordis.patch.yml'),'utf8'),{logLevel:'silent'})
    const row=layers.find(x=>x?.id==='llm-pi-ai')?.config?.providers?.[provider]
    const route=provider===GO?'go':'ollama'
    const target=subscriptionProfile(route,provider,row)
    const profile={apiKeyEnv:row.apiKeyEnv,models:row.models.filter(x=>x.id===target.model),
      ...(row.api?{api:row.api,baseURL:row.baseURL}:{}),timeoutMs:25000}
    report.phase='host'
    ctx=new Context()
    await ctx.plugin(LocalCredentialProvider,{watch:false})
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(adapter,{providers:{[provider]:profile}})
    const sessionHeader=DEFAULT_REGISTRY.get(route)?.sessionHeader
    ctx.on('llm-pi-ai/request-headers',(request,headers,next)=>{
      if(report.attempts!==0||request.provider!==provider||request.model!==target.model||
         request.baseURL.replace(/\/$/,'')!==target.baseURL||!request.sessionId)throw Error('UNAPPROVED_PROVIDER_TARGET')
      if(sessionHeader)headers.set(sessionHeader,request.sessionId)
      report.attempts++
      report.origin=target.baseURL
      return next()
    })
    if(action==='capability'){
      const prepared=await ctx.llm.prepareCall({provider,model:target.model,maxTokens:32768},AbortSignal.timeout(5000))
      report.provider=provider
      report.model=prepared.config.model
      report.window=prepared.context?.contextWindow
      report.outputLimit=prepared.config.maxTokens
      report.phase='prepared-no-send'
    }else await confirmSubscription(ctx,profile,route,provider,report,action==='check')
  }catch(error){
    report.error=/^[A-Z0-9_]{2,72}$/.test(error?.message||'')?error.message:
      ['ETIMEDOUT','ECONNRESET','ECONNREFUSED','ENOTFOUND','UND_ERR_CONNECT_TIMEOUT'].includes(error?.cause?.code)?error.cause.code:
      error?.name==='TimeoutError'?'TIMEOUT':report.phase==='host'?'DSH_HOST_UNAVAILABLE':'SUBSCRIPTION_CHECK_FAILED'
    process.exitCode=1
  }finally{
    try{await ctx?.fiber.dispose()}catch{report.close='failed'}
    if(/^en(?:[-_]|$)/i.test(String(lang??'').trim()))report.message=englishMessage(report)
    console.log(JSON.stringify(report))
  }
}

if(import.meta.main)await main(process.argv.slice(2))
