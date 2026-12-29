import assert from 'node:assert/strict'
import {once} from 'node:events'
import {createServer} from 'node:http'
import test from 'node:test'
import {createGateway,createFullGatewayOptions} from '../../../subscription/harness/gateway-server.mjs'

test('when shutdown wins a pending bind, a late listen error does not escape or keep a server alive',async t=>{
  const busy=createServer()
  busy.listen({host:'127.0.0.1',port:0,exclusive:true})
  await once(busy,'listening')
  t.after(()=>{if(busy.listening)busy.close()})
  const port=busy.address().port
  const start=signal=>createGateway({async *run(){}},createFullGatewayOptions({port,signal}))
  await assert.rejects(start(),{code:'EADDRINUSE'})
  const controller=new AbortController()
  const opening=start(controller.signal)
  process.nextTick(()=>controller.abort())
  await assert.rejects(opening,err=>err.code==='ABORT_ERR'||err.name==='AbortError'||err.code==='EADDRINUSE')
  await new Promise(resolve=>setImmediate(resolve))
  await new Promise(resolve=>busy.close(resolve))
  const gateway=await start()
  try{assert.equal(gateway.port,port)}finally{await gateway.close()}
  assert.equal(gateway.drained,true)
})
