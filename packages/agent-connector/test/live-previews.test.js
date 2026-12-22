'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {WorkspaceClient} = require('../src/workspace-client');
const {buildToolDefs} = require('../src/mcp-server');

test('live preview create and update keep the same id and workspace identity', async()=>{
  const client = new WorkspaceClient('https://example.test'); const calls=[];
  client._post=async(...args)=>{calls.push(args);return {data:{id:'lp',title:'App',url:'https://a.trycloudflare.com'}};};
  client._put=async(...args)=>{calls.push(args);return {data:{id:'lp',title:'App',url:'https://b.trycloudflare.com'}};};
  assert.equal((await client.shareLivePreview('w','t',{url:'https://a.trycloudflare.com',channel_name:'general',visibility:'inherit'})).id,'lp');
  await client.shareLivePreview('w','t',{url:'https://b.trycloudflare.com'},'lp');
  assert.equal(calls[0][0],'/v1/live-previews');
  assert.equal(calls[1][0],'/v1/live-previews/lp');
  assert.equal(calls[1][1].network,'w');
  assert.equal(calls[1][2]['X-Workspace-Token'],'t');
});

test('live preview tool follows the files module setting',()=>{
  assert.ok(buildToolDefs(new Set()).some(t=>t.name==='workspace_share_live_preview'));
  assert.ok(!buildToolDefs(new Set(['files'])).some(t=>t.name==='workspace_share_live_preview'));
});
