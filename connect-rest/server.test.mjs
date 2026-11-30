import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './server.mjs';
const env = {CONNECT_API_TOKEN:'a'.repeat(40),GTM_API_KEY:'fixture-only',GTM_ACCOUNT_SID:'ln_ac_fixture'};
const account = {sid:'ln_ac_fixture',status:'active',full_name:'Cuenta de prueba',secret:'must-not-return'};
const wrap = (items) => new Response(JSON.stringify({success:true,operation:'search',items:items.map(item=>({item})),counts:{total_count:items.length},pagination:{has_more:false}}));
async function withApp(request,run,config=env) {
 const app=createApp({env:config,request}); await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
 const base='http://127.0.0.1:'+app.address().port;
 const get=(path,method='GET',auth=true)=>fetch(base+path,{method,headers:auth?{Authorization:'Bearer '+env.CONNECT_API_TOKEN}:{}});
 try {await run(get);} finally {app.closeAllConnections(); await new Promise(resolve=>app.close(resolve));}
}
test('health works without secrets; private route fails closed',async()=>withApp(()=>{throw Error('no upstream')},async get=>{
 assert.equal((await get('/health')).status,200);
 assert.equal((await get('/v1/account')).status,503);
},{}));
test('unauthorized and write requests never call upstream',async()=>withApp(()=>{throw Error('no upstream')},async get=>{
 assert.equal((await get('/v1/account','GET',false)).status,401);
 assert.equal((await get('/v1/account','POST')).status,405);
}));
test('account discovery strips sensitive fields',async()=>withApp(async(url,opts)=>{
 assert.equal(url,'https://app.gtm-api.com/linkedin/v4/api/linkedin-accounts/search');
 assert.deepEqual(JSON.parse(opts.body),{page_size:5});
 return wrap([account]);
},async get=>{
 const r=await get('/v1/account'); assert.equal(r.status,200);
 assert.deepEqual(await r.json(),{account:{sid:account.sid,status:'active',full_name:account.full_name}});
}));
test('multiple accounts blocked',async()=>withApp(async()=>wrap([account,{sid:'ln_ac_other'}]),async get=>{
 assert.equal((await get('/v1/account')).status,409);
}));
test('conversation read uses scoped search and latest activity sort',async()=>withApp(async(url,opts)=>{
 if(url.endsWith('linkedin-accounts/search')) return wrap([account]);
 assert.ok(url.endsWith('linkedin-conversations/search'));
 const b=JSON.parse(opts.body);
 assert.equal(b.page_size,5); assert.deepEqual(b.filter.linkedin_account_sid,{eq:account.sid});
 assert.deepEqual(b.sort,{field:'last_activity_at',direction:'desc'});
 return wrap([{sid:'ln_cv_fixture',linkedin_account_sid:account.sid,last_activity_at:'2026-11-29',secret:'no'}]);
},async get=>{const r=await get('/v1/conversations'); assert.equal(r.status,200); assert.equal((await r.json()).items[0].secret,undefined);}));
test('wrong account row fails closed',async()=>withApp(async(url)=>url.endsWith('linkedin-accounts/search')?wrap([account]):wrap([{sid:'ln_cv_fixture',linkedin_account_sid:'ln_ac_other'}]),async get=>assert.equal((await get('/v1/conversations')).status,502)));
test('rate limit is returned without automatic retry',async()=>withApp(async()=>new Response(JSON.stringify({success:false,error:{code:'rate_limited'}}),{status:429}),async get=>assert.equal((await get('/v1/account')).status,429)));
