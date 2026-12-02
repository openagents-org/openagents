// @vitest-environment jsdom
import React,{act} from 'react';
import {createRoot,type Root} from 'react-dom/client';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
const mocks=vi.hoisted(()=>({get:vi.fn(),status:vi.fn(),prefill:vi.fn()}));
vi.mock('@/components/chat/composer-prefill',()=>({prefillComposer:mocks.prefill,attachToComposer:vi.fn()}));
vi.mock('@/components/chat/chat-message-cache',()=>({draftStore:{}}));
vi.mock('sonner',()=>({toast:{success:vi.fn(),error:vi.fn()}}));
vi.mock('@/lib/workspace-context',()=>({useWorkspace:()=>({files:[],currentSessionId:'thread'})}));
vi.mock('@/lib/api',()=>({workspaceApi:{getLivePreview:mocks.get,getLivePreviewStatus:mocks.status}}));
vi.mock('@/lib/openagents-auth-context',()=>({useOpenAgentsAuth:()=>({idToken:'member'})}));
vi.mock('@/lib/i18n',()=>({useT:()=>(key:string,vars?:Record<string,string>)=>vars?`${key}|${Object.values(vars).join('|')}`:key}));
import {LivePreview} from './live-preview';
const URL_='https://demo.trycloudflare.com/app/';
let host:HTMLDivElement,root:Root;
beforeEach(()=>{Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});vi.clearAllMocks();host=document.createElement('div');document.body.append(host);root=createRoot(host);
  mocks.get.mockResolvedValue({id:'lp',url:URL_,title:'Demo',can_update:true});});
afterEach(async()=>{await act(async()=>root.unmount());host.remove();});
const render=async()=>{await act(async()=>root.render(React.createElement(LivePreview,{id:'lp'})));await act(async()=>{});};

it('loads the running site directly in a sandboxed frame with its own origin',async()=>{
  mocks.status.mockResolvedValue({url:URL_,state:'up',status_code:200,embeddable:true});
  await render();
  const frame=host.querySelector('iframe')!;
  expect(frame.src).toBe(URL_);
  expect(frame.getAttribute('sandbox')).toContain('allow-scripts');
  expect(frame.getAttribute('sandbox')).toContain('allow-same-origin');
  expect(host.querySelector<HTMLAnchorElement>('a[target="_blank"]')!.href).toBe(URL_);
});
it('stays on the shared site when someone types another address',async()=>{
  mocks.status.mockResolvedValue({url:URL_,state:'up',status_code:200,embeddable:true});
  await render();
  const input=host.querySelector('input')!;
  const type=async(value:string)=>{await act(async()=>{const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!;set.call(input,value);input.dispatchEvent(new Event('input',{bubbles:true}));});
    await act(async()=>host.querySelector('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));};
  await type('/share/flow.html');
  expect(host.querySelector('iframe')!.src).toBe('https://demo.trycloudflare.com/share/flow.html');
  await type('https://evil.test/');
  expect(host.querySelector('iframe')!.src).toBe('https://demo.trycloudflare.com/share/flow.html');
});
it('says the server stopped instead of showing a tunnel error page',async()=>{
  mocks.status.mockResolvedValue({url:URL_,state:'down',status_code:530,embeddable:false});
  await render();
  expect(host.querySelector('iframe')).toBeNull();
  expect(host.textContent).toContain('livePreview.down');
});
it('offers a new tab when the site refuses framing, and can show it anyway',async()=>{
  mocks.status.mockResolvedValue({url:URL_,state:'up',status_code:200,embeddable:false});
  await render();
  expect(host.textContent).toContain('livePreview.blocked');
  const anyway=[...host.querySelectorAll('button')].find(b=>b.textContent==='livePreview.showAnyway')!;
  await act(async()=>anyway.click());
  expect(host.querySelector('iframe')).not.toBeNull();
});
it('refuses an address the workspace cannot frame',async()=>{
  mocks.get.mockResolvedValue({id:'lp',url:'http://example.com/',title:'x',can_update:false});
  mocks.status.mockResolvedValue({url:'',state:'up',status_code:200,embeddable:true});
  await render();
  expect(host.querySelector('iframe')).toBeNull();
  expect(host.textContent).toContain('livePreview.invalid');
});

it('asks the agent who shared it to restart a stopped server instead of offering a dead new tab',async()=>{
  mocks.status.mockResolvedValue({url:URL_,state:'down',status_code:530,embeddable:false});
  await act(async()=>root.render(React.createElement(LivePreview,{id:'lp',annotate:true,agent:'coder',sessionId:'thread'})));await act(async()=>{});
  expect([...host.querySelectorAll('a')].some(a=>a.textContent==='livePreview.openTab')).toBe(false);
  const ask=[...host.querySelectorAll('button')].find(b=>b.textContent?.startsWith('livePreview.askRestart|coder'))!;
  await act(async()=>ask.click());
  expect(mocks.prefill).toHaveBeenCalledWith('livePreview.askRestartMessage|@coder |Demo|lp');
});
