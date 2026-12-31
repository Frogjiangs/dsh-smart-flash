/** A custom channel's name can be the first account's mutable nickname.
 * A catalog identity belongs to the route, while a saved label belongs to a send. */
import type {LiveChannelInfo,LiveView} from './contracts.ts'
import {getCatalogProfile} from './profiles/catalog-0615.mjs'
import {t} from './client-i18n.ts'

type Channel = Pick<LiveChannelInfo,'name'|'guideId'>

export function selectedRouteName(channel:Channel|undefined):string|undefined{
  if(channel?.guideId===undefined)return channel?.name
  return getCatalogProfile(channel.guideId)?.name??t('这条自定义线路','this custom route')
}

export function sharedRouteName(channel:LiveChannelInfo|undefined,field:'name'|'shortName',view?:Pick<LiveView,'endpoints'>){
  if(channel?.guideId===undefined||!view?.endpoints)return
  const count=view.endpoints.filter(e=>e.route===channel.id).length
  if(count<2)return
  const profile=getCatalogProfile(channel.guideId)
  if(profile)return profile[field]
  const name=channel[field]
  return t(`${name} 等 ${count} 个账号`,`${name} + ${count-1}`)
}

export function recordedAccount(guideId:string,label?:string){
  const name=getCatalogProfile(guideId)?.name
  if(!name)return label||t('自定义账号','Custom account')
  return !label||label===name?name:name+' · '+label
}
