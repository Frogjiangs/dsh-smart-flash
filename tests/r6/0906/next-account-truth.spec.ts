/** A reopened conversation should show the same subscription that its next real send will use. */
import { createSessionTracker } from '../../../subscription/host-runtime-helpers.ts'
import { wrapLiveReplay } from '../../../subscription/history.ts'
import { afterEach, expect, it, vi } from 'vitest'
import { A, B, PARENT, ROW_B, closeAll, rig } from '../service/home-account-rig.ts'

afterEach(closeAll)

it('an old chat, before it sends anything in this run, is shown on the account it goes back to', async () => {
  const r = await rig()
  await r.say(r.parent, 'first')
  const talk = await r.start('main', {})
  await r.say(talk.agent, 'one')
  expect([r.sent(PARENT), r.sent('main')]).toEqual([[A], [B]])
  await r.release(talk)
  await r.reload()
  const again = await r.resume('main'), before = r.flash.view('main')
  expect(before.receipts).toEqual([])
  expect(before.preferredEndpoint).toBe(ROW_B)
  expect(before.earlierSubscription).toBe(true)
  expect(r.flash.view('main').preferredEndpoint).toBe(ROW_B)
  expect(r.sent('main')).toEqual([B])
  await r.say(again.agent, 'two')
  expect(r.sent('main')).toEqual([B, B])
  expect(r.flash.view('main').earlierSubscription).toBeUndefined()
  // A new chat has no such account.
  await r.start('fresh', {})
  expect(r.flash.view('fresh').preferredEndpoint).toBeUndefined()
  expect(r.flash.view('fresh').earlierSubscription).toBeUndefined()
})

const answer = (id:string) => ({
  role:'assistant', source:{ replayState:wrapLiveReplay({route:'go',provider:'opencode-go',model:'deepseek-v4.1-flash',endpointId:id},undefined) },
  content:[{type:'text',text:'only in memory'}],
})
function shell(id:string, events:unknown[], header={}) {
  return {id,seq:events.length,surface:{contentGeneration:0},header,deriveMessages:vi.fn(()=>events)}
}
it('reuses an unchanged history hint and invalidates it on new events, projections and a replacement session',()=>{
  const rows=[answer('a')]
  let live=shell('same',rows)
  const tracker=createSessionTracker({getSession:()=>live} as never)
  const read=()=>tracker.earlierAccount('same')
  expect(read()?.id).toBe('a')
  expect(JSON.stringify(read())).not.toContain('only in memory')
  expect(live.deriveMessages).toHaveBeenCalledTimes(1)
  rows[0]=answer('b'); live.surface.contentGeneration++
  expect(read()?.id).toBe('b')
  rows.push(answer('c')); live.seq++
  expect(read()?.id).toBe('c')
  live=shell('same',[])
  expect(read()).toBeUndefined()
  live=shell('same',[answer('d')])
  expect(read()?.id).toBe('d')
})
it('an unreadable or inherited transcript cannot assign a parent account to a child',()=>{
  const live=shell('seed',[answer('parent')],{isSeeded:true,origin:'subagent',parentSession:'original'})
  const tracker=createSessionTracker({getSession:()=>live} as never)
  live.deriveMessages.mockImplementationOnce(()=>{throw Error('history not ready')})
  expect(tracker.earlierAccount('seed')).toBeUndefined()
  expect(tracker.earlierAccount('seed')).toBeUndefined()
  expect(live.deriveMessages).toHaveBeenCalledTimes(2)
  live.deriveMessages.mockReturnValue([answer('parent'),{role:'user',source:{senderSessionId:'original'},content:[]},answer('mine')])
  live.seq+=2
  expect(tracker.earlierAccount('seed')?.id).toBe('mine')
})
