// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useOverflowTitle } from '../../../subscription/client-ui.tsx'

function Header({text}:{text:string}){
  return <small ref={useOverflowTitle<HTMLElement>(text)}>{text}</small>
}

it('repeats only a clipped status, following width, content and visibility changes',()=>{
  const box=document.createElement('div'),root=createRoot(box)
  const disconnect=vi.fn()
  let resize:()=>void=()=>{}
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  vi.stubGlobal('ResizeObserver',class {
    constructor(measure:()=>void){resize=measure}
    observe(){}
    disconnect=disconnect
  })
  try{
    const text='Usage checked at 13:52'
    act(()=>root.render(<Header text={text}/>))
    const header=box.querySelector('small')!
    let width=190
    Object.defineProperties(header,{
      clientWidth:{get:()=>width},
      scrollWidth:{get:()=>Math.max(width,header.textContent!.length*7)},
    })
    resize()
    expect(header.hasAttribute('title')).toBe(false)
    width=114
    resize()
    expect(header.title).toBe(text)
    act(()=>root.render(<Header text="Checked"/>))
    expect(header.hasAttribute('title')).toBe(false)
    act(()=>root.render(<Header text={text}/>))
    expect(header.title).toBe(text)
    width=0
    resize()
    expect(header.hasAttribute('title')).toBe(false)
    width=110
    resize()
    expect(header.title).toBe(text)
    width=300
    resize()
    expect(header.hasAttribute('title')).toBe(false)
  }finally{
    act(()=>root.unmount())
    vi.unstubAllGlobals()
  }
  expect(disconnect).toHaveBeenCalled()
})
