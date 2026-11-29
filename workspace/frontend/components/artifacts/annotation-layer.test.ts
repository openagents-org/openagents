// @vitest-environment jsdom
import React,{act} from 'react';
import {createRoot,type Root} from 'react-dom/client';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
const mocks=vi.hoisted(()=>({capture:vi.fn(),crop:vi.fn(),prefill:vi.fn(),attach:vi.fn(),toast:{success:vi.fn(),error:vi.fn()}}));
vi.mock('@/lib/annotations',async(orig)=>({...(await orig<typeof import('@/lib/annotations')>()),captureElement:mocks.capture,cropAnnotation:mocks.crop}));
vi.mock('@/components/chat/composer-prefill',()=>({prefillComposer:mocks.prefill,attachToComposer:mocks.attach}));
vi.mock('@/components/chat/chat-message-cache',()=>({draftStore:{thread:'earlier draft'}}));
vi.mock('@/lib/workspace-context',()=>({useWorkspace:()=>({currentSessionId:'thread',files:[{id:'lp',owner:'openagents:coder',uploadedBy:'openagents:coder'}]})}));
vi.mock('@/lib/i18n',()=>({useT:()=>(key:string,vars?:Record<string,unknown>)=>vars?`${key}:${JSON.stringify(vars)}`:key}));
vi.mock('sonner',()=>({toast:mocks.toast}));
import {AnnotationLayer} from './annotation-layer';
let host:HTMLDivElement,root:Root;
beforeEach(()=>{Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});vi.clearAllMocks();host=document.createElement('div');document.body.append(host);root=createRoot(host);
  vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockReturnValue({left:0,top:0,width:1000,height:500,right:1000,bottom:500,x:0,y:0,toJSON(){}} as DOMRect);
  if(!globalThis.crypto?.randomUUID) Object.assign(globalThis.crypto,{randomUUID:()=>Math.random().toString(36)});});
afterEach(async()=>{await act(async()=>root.unmount());host.remove();vi.restoreAllMocks();});

const render=()=>act(async()=>root.render(React.createElement(AnnotationLayer,{fileId:'lp',title:'Signup',url:'https://x.trycloudflare.com/',children:React.createElement('iframe',{title:'page'})})));
const button=(label:string)=>[...host.querySelectorAll('button')].find(b=>b.textContent?.startsWith(label)||b.getAttribute('aria-label')===label)!;
const pointer=(type:string,x:number,y:number)=>{const e=new MouseEvent(type,{bubbles:true,clientX:x,clientY:y,button:0});Object.defineProperty(e,'pointerId',{value:1});return e;};
async function mark(x1:number,y1:number,x2:number,y2:number,note:string){
  const surface=host.querySelector('[data-annotation-surface]')!;
  await act(async()=>{surface.dispatchEvent(pointer('pointerdown',x1,y1));});
  await act(async()=>{surface.dispatchEvent(pointer('pointermove',x2,y2));});
  await act(async()=>{surface.dispatchEvent(pointer('pointerup',x2,y2));});
  const area=host.querySelector('textarea')!;
  await act(async()=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(area,note);area.dispatchEvent(new Event('input',{bubbles:true}));});
  await act(async()=>{area.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));});
}

it('bundles several notes with their screenshots into the composer for the agent',async()=>{
  const canvas=document.createElement('canvas');
  mocks.capture.mockResolvedValue({canvas,cssWidth:1000,cssHeight:500});
  vi.spyOn(HTMLCanvasElement.prototype,'toDataURL').mockReturnValue('data:image/png;base64,');
  mocks.crop.mockImplementation(async(_s:unknown,_b:unknown,i:number)=>new File(['x'],`annotation-${i+1}.png`,{type:'image/png'}));
  await render();
  await act(async()=>button('annotate.start').click());
  expect(host.querySelector('img')).not.toBeNull(); // the frozen screenshot
  await mark(100,100,300,200,'Make the button blue');
  await mark(500,250,700,400,'Fix the typo');
  expect(host.querySelectorAll('[data-annotation-surface] > div.border-red-500').length).toBe(2);
  await act(async()=>button('annotate.send').click());
  expect(mocks.crop).toHaveBeenCalledTimes(2);
  expect(mocks.attach).toHaveBeenCalledWith('thread',[expect.objectContaining({name:'annotation-1.png'}),expect.objectContaining({name:'annotation-2.png'})]);
  const text=mocks.prefill.mock.calls[0][0] as string;
  expect(text.startsWith('earlier draft\n\n@coder Please fix these 2 issues in Signup (https://x.trycloudflare.com/):')).toBe(true);
  expect(text).toContain('1. Make the button blue — see annotation-1.png');
  expect(text).toContain('2. Fix the typo — see annotation-2.png');
  expect(host.querySelector('[data-annotation-surface]')).toBeNull(); // back to the live page
});

it('still sends notes with their position when the screenshot is declined',async()=>{
  mocks.capture.mockResolvedValue(null);
  await render();
  await act(async()=>button('annotate.start').click());
  expect(host.textContent).toContain('annotate.noShot');
  await mark(0,0,500,250,'Too much padding');
  await act(async()=>button('annotate.send').click());
  expect(mocks.attach).not.toHaveBeenCalled();
  expect(mocks.prefill.mock.calls[0][0]).toContain('1. Too much padding — area at 0% from left, 0% from top, 50% wide, 50% tall');
});

it('drops a box left without a note and can be cancelled',async()=>{
  mocks.capture.mockResolvedValue(null);
  await render();
  await act(async()=>button('annotate.start').click());
  await mark(100,100,300,200,'');
  expect(host.querySelectorAll('[data-annotation-surface] > div.border-red-500').length).toBe(0);
  expect(button('annotate.send').disabled).toBe(true);
  await act(async()=>button('annotate.cancel').click());
  expect(button('annotate.start')).toBeTruthy();
});
