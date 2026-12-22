// @vitest-environment jsdom
import React,{act} from 'react';
import {createRoot,type Root} from 'react-dom/client';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
const mocks=vi.hoisted(()=>({create:vi.fn(),refresh:vi.fn(),open:vi.fn(),toast:{error:vi.fn(),success:vi.fn()}}));
vi.mock('@/lib/api',()=>({workspaceApi:{createLivePreview:mocks.create}}));
vi.mock('@/lib/workspace-context',()=>({useWorkspace:()=>({currentSessionId:'thread',refreshFiles:mocks.refresh})}));
vi.mock('@/lib/thread-artifacts',()=>({openArtifactPreview:mocks.open}));
vi.mock('@/lib/i18n',()=>({useT:()=>(key:string)=>key}));
vi.mock('sonner',()=>({toast:mocks.toast}));
import {OpenWebPage} from './open-web-page';
let host:HTMLDivElement,root:Root;
beforeEach(()=>{Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});vi.clearAllMocks();host=document.createElement('div');document.body.append(host);root=createRoot(host);});
afterEach(async()=>{await act(async()=>root.unmount());host.remove();});
const submit=async(value:string)=>{
  await act(async()=>root.render(React.createElement(OpenWebPage)));
  const input=host.querySelector('input')!;
  await act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,value);input.dispatchEvent(new Event('input',{bubbles:true}));});
  await act(async()=>{host.querySelector('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));});
};
it('opens a typed address in the panel as a live preview in this thread',async()=>{
  mocks.create.mockResolvedValue({id:'lp',title:'example.com',url:'https://example.com/'});
  await submit('example.com');
  expect(mocks.create).toHaveBeenCalledWith({url:'https://example.com/',channel_name:'thread',visibility:'inherit'});
  expect(mocks.open).toHaveBeenCalledWith({kind:'file',id:'lp'});
});
it('explains instead of saving something that is not a web address',async()=>{
  await submit('hello');
  expect(mocks.create).not.toHaveBeenCalled();
  expect(mocks.toast.error).toHaveBeenCalledWith('openWebPage.invalid');
});
