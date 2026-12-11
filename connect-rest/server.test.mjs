import test from 'node:test';
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

async function withOutreach(run,rows=[],pending=[]) {
 let calls=[];
 const app=createApp({env,request:async(url)=>{
   calls.push(url);
   if(url.endsWith('linkedin-accounts/search')) return wrap([account]);
   if(url.endsWith('linkedin-connections/search')) return wrap(rows);
   if(url.endsWith('linkedin-connection-requests/search')) return wrap(pending);
   throw Error('unexpected provider endpoint');
 }});
 await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
 const base='http://127.0.0.1:'+app.address().port;
 const post=(path,b,auth=true)=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',...(auth?{Authorization:'Bearer '+env.CONNECT_API_TOKEN}:{})},body:JSON.stringify(b)});
 try {await run(post,calls);} finally {app.closeAllConnections();await new Promise(resolve=>app.close(resolve));}
}
const draft={kind:'invitation',profile_url:'https://www.linkedin.com/in/test-fixture/',text:'Hola, me gustaría conectar.',member_id:'123'};
test('outreach requires authentication and validates profile',async()=>withOutreach(async(post,calls)=>{
 assert.equal((await post('/v1/outreach/preview',draft,false)).status,401);
 assert.equal(calls.length,0);
 assert.equal((await post('/v1/outreach/preview',{...draft,profile_url:'https://evil.example/in/test'})).status,400);
}));
test('preview and approval preserve exact draft and never send',async()=>withOutreach(async(post,calls)=>{
 const p=await post('/v1/outreach/preview',draft);assert.equal(p.status,200);
 const b=await p.json();assert.equal(b.outbound_enabled,false);assert.equal(b.duplicate_check,'stored_member_lookup'); assert.equal(b.member_check.stored_pending_invitation,false);
 assert.equal((await post('/v1/outreach/approve',{approval_token:b.approval_token,approve:true})).status,400);
 assert.equal((await post('/v1/outreach/approve',{approval_token:b.approval_token+'a',approve:true,confirmed_manual_duplicate_check:true})).status,400);
 const a=await post('/v1/outreach/approve',{approval_token:b.approval_token,approve:true,confirmed_manual_duplicate_check:true});assert.equal(a.status,200);
 const result=await a.json();assert.equal(result.sent,false);assert.equal(result.status,'reviewed_manual_send_required');assert.equal(result.draft.text,draft.text);
 assert.equal((await post('/v1/outreach/send',draft)).status,405);
 assert.ok(calls.every(url=>url.endsWith('/search')));
}));
test('known recent connection prevents invitation, but allows message draft',async()=>withOutreach(async(post)=>{
 assert.equal((await post('/v1/outreach/preview',draft)).status,409);
 const r=await post('/v1/outreach/preview',{...draft,kind:'message'});assert.equal(r.status,200);assert.equal((await r.json()).recent_connection_match,true);
},[{linkedin_account_sid:account.sid,ln_member_id:'123'}]));
test('oversized invitation blocked',async()=>withOutreach(async post=>{
 assert.equal((await post('/v1/outreach/preview',{...draft,text:'a'.repeat(201)})).status,400);
}));

test('pending stored invitation prevents new invitation draft',async()=>withOutreach(async(post)=>{
 const r=await post('/v1/outreach/preview',draft);assert.equal(r.status,409);assert.equal((await r.json()).error,'pending_invitation_in_stored_data');
},[],[{sid:'request_fixture',linkedin_account_sid:account.sid,ln_member_id:'123',removal_kind:null}]));
test('pending invitation search scopes account and member and strips notes',async()=>withApp(async(url,opts)=>{
 if(url.endsWith('linkedin-accounts/search'))return wrap([account]);
 assert.ok(url.endsWith('linkedin-connection-requests/search'));
 assert.deepEqual(JSON.parse(opts.body).filter,{linkedin_account_sid:{eq:account.sid},removal_kind:{is_null:true},ln_member_id:{eq:'123'}});
 return wrap([{sid:'request_fixture',linkedin_account_sid:account.sid,ln_member_id:'123',removal_kind:null,note:'private'}]);
},async get=>{
 const r=await get('/v1/invitations/pending?member_id=123');assert.equal(r.status,200);assert.equal((await r.json()).items[0].note,undefined);
}));
test('pending invitation rejects wrong member or terminal rows',async()=>withApp(async(url)=>url.endsWith('linkedin-accounts/search')?wrap([account]):wrap([{linkedin_account_sid:account.sid,ln_member_id:'456',removal_kind:'accepted'}]),async get=>{
 assert.equal((await get('/v1/invitations/pending?member_id=123')).status,502);
 assert.equal((await get('/v1/invitations/pending')).status,502);
}));
test('missing member id remains partial and never promises no duplicate',async()=>withOutreach(async post=>{
 const {member_id,...without}=draft;const r=await post('/v1/outreach/preview',without);assert.equal(r.status,200);const b=await r.json();assert.equal(b.duplicate_check,'partial_recent_five_only');assert.equal(b.member_check,null);
}));

const pilotDraft={kind:'invitation',profile_url:'https://www.linkedin.com/in/test-fixture',text:'Hola, me gustaría conectar.',member_id:'123',profile_id:'ACoAAfixture'};
async function withPilot(run,{draft=pilotDraft,enabled=true,connections=[],response='success',auditDir,chatKey}={}) {
 const ownDir=auditDir===undefined;
 if(ownDir) auditDir=await mkdtemp(join(tmpdir(),'tp-pilot-test-'));
 const fingerprint=createHash('sha256').update(JSON.stringify({account_sid:account.sid,draft})).digest('hex');
 const calls=[];
 const app=createApp({env:{...env,CONNECT_ENABLE_OUTBOUND:String(enabled),CONNECT_PILOT_FINGERPRINT:fingerprint,CONNECT_AUDIT_DIR:auditDir,CONNECT_CHAT_APPROVAL_KEY:chatKey},request:async(url,opts)=>{
   if(url.endsWith('linkedin-accounts/search'))return wrap([account]);
   if(url.endsWith('linkedin-connections/search'))return wrap(connections);
   if(url.endsWith('linkedin-connection-requests/search'))return wrap([]);
   if(url.endsWith('/send')){
     const body=JSON.parse(opts.body);calls.push({url,body});
     if(response==='timeout')throw Error('fixture timeout');
     if(response==='quota')return new Response(JSON.stringify({success:false,error:{code:'rate_limited'}}),{status:429});
     return new Response(JSON.stringify({success:true,operation:'action',item:{sid:'test_result',linkedin_account_sid:account.sid,ln_member_id:draft.member_id??'456',linkedin_conversation_sid:'ln_cv_fixture',text:body.text,note:body.note,client_reference:body.client_reference,sent_at:'2026-12-01T18:00:00Z'}}));
   }
   throw Error('unexpected route');
 }});
 await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
 const base='http://127.0.0.1:'+app.address().port;
 const post=(path,b)=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+env.CONNECT_API_TOKEN},body:JSON.stringify(b)});
 const preview=async d=>{const r=await post('/v1/outreach/preview',d);assert.equal(r.status,200);return r.json()};
 const execute=(p,extra={})=>post('/v1/outreach/execute',{approval_token:p.approval_token,approve:true,confirmed_manual_duplicate_check:true,confirmed_exact_recipient_and_text:true,confirmed_recipient_consent:true,...extra});
 try {await run({post,preview,execute,calls,fingerprint});} finally {app.closeAllConnections();await new Promise(resolve=>app.close(resolve));if(ownDir)await rm(auditDir,{recursive:true,force:true});}
}
test('pilot disabled by default makes no external send',async()=>withPilot(async({preview,execute,calls})=>{
 const p=await preview(pilotDraft);assert.equal(p.outbound_enabled,false);
 assert.equal((await execute(p)).status,403);assert.equal(calls.length,0);
},{enabled:false}));
test('pilot requires individual consent and exact fingerprint, then sends only once',async()=>withPilot(async({preview,execute,calls,fingerprint})=>{
 const p=await preview(pilotDraft);assert.equal(p.pilot_fingerprint,fingerprint);assert.equal(p.outbound_enabled,true);
 assert.equal((await execute(p,{confirmed_recipient_consent:false})).status,400);
 const altered=await preview({...pilotDraft,text:'Other text'});assert.equal((await execute(altered)).status,403);
 assert.equal(calls.length,0);
 const r=await execute(p);assert.equal(r.status,200);assert.equal((await r.json()).sent,true);
 assert.equal(calls[0].url.endsWith('linkedin-connection-requests/send'),true);
 assert.equal(calls[0].body.profile_id,pilotDraft.profile_id);assert.equal(calls[0].body.note,pilotDraft.text);
 assert.equal((await execute(p)).status,409);assert.equal(calls.length,1);
}));
test('pilot message requires an existing connection',async()=>withPilot(async({preview,execute,calls})=>{
 const d={...pilotDraft,kind:'message'};const p=await preview(d);assert.equal((await execute(p)).status,409);assert.equal(calls.length,0);
},{draft:{...pilotDraft,kind:'message'}}));
test('pilot sends a message to a known connection using exact text',async()=>withPilot(async({preview,execute,calls})=>{
 const p=await preview({...pilotDraft,kind:'message'});const r=await execute(p);assert.equal(r.status,200);
 assert.equal(calls[0].url.endsWith('linkedin-messages/send'),true);assert.equal(calls[0].body.text,pilotDraft.text);assert.equal(calls[0].body.ln_member_id,'123');
},{draft:{...pilotDraft,kind:'message'},connections:[{linkedin_account_sid:account.sid,ln_member_id:'123'}]}));
test('unknown outcome stops further attempts',async()=>withPilot(async({preview,execute,calls})=>{
 const p=await preview(pilotDraft);const r=await execute(p);assert.equal(r.status,502);assert.equal((await r.json()).sent,null);
 assert.equal((await execute(p)).status,409);assert.equal(calls.length,1);
},{response:'timeout'}));
test('provider quota stops further attempts',async()=>withPilot(async({preview,execute,calls})=>{
 const p=await preview(pilotDraft);const r=await execute(p);assert.equal(r.status,429);assert.equal((await r.json()).sent,null);
 assert.equal((await execute(p)).status,409);assert.equal(calls.length,1);
},{response:'quota'}));

const profilePilot={kind:'message',profile_url:'https://www.linkedin.com/in/test-fixture',text:'Test message with consent.',member_id:null};
test('profile URL pilot sends regular DM without previous conversation or member ID',async()=>withPilot(async({preview,execute,calls})=>{
 const {member_id,...d}=profilePilot;
 const p=await preview(d);assert.equal(p.pilot_eligible,true);assert.equal(p.outbound_enabled,true);
 assert.equal(p.connection_check,'provider_first_degree_guard');
 const r=await execute(p);assert.equal(r.status,200);
 const result=await r.json();assert.equal(result.sent,true);assert.equal(result.recipient_verification,'provider_resolved_profile_requires_manual_verification');
 assert.equal(calls.length,1);assert.equal(calls[0].body.public_identifier,profilePilot.profile_url);
 assert.equal(calls[0].body.ln_member_id,undefined);assert.equal(calls[0].body.text,profilePilot.text);
 assert.equal((await execute(p)).status,409);assert.equal(calls.length,1);
},{draft:profilePilot}));

const fixtureRef='tp-'+'c'.repeat(64);
async function withReferenceRefresh(run,{foreign=false,missing=false}={}) {
 const calls=[];
 const app=createApp({env,request:async(url,opts)=>{
   const body=JSON.parse(opts.body);
   calls.push({url,body});
   if(url.endsWith('linkedin-accounts/search'))return wrap([account]);
   if(url.endsWith('linkedin-messages/search')){
     assert.deepEqual(body.filter,{linkedin_account_sid:{eq:account.sid},client_reference:{eq:fixtureRef}});
     return wrap(missing?[]:[{sid:'ln_ms_fixture',linkedin_account_sid:foreign?'ln_ac_foreign':account.sid,client_reference:fixtureRef,type:'outbox',messenger_type:'linkedin',linkedin_conversation_sid:'ln_cv_fixture'}]);
   }
   if(url.endsWith('linkedin-messages/get-my-latest')){
     assert.deepEqual(body,{linkedin_conversation_sid:'ln_cv_fixture',page_size:10});
     return wrap([{sid:'ln_ms_reply',linkedin_account_sid:account.sid,linkedin_conversation_sid:'ln_cv_fixture',messenger_type:'linkedin',type:'inbox',text:'Received',sent_at:'2026-12-02T17:00:00Z'}]);
   }
   throw Error('unexpected route');
 }});
 await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
 const post=(ref=fixtureRef,auth=true)=>fetch('http://127.0.0.1:'+app.address().port+'/v1/messages/refresh-by-reference',{method:'POST',headers:{'Content-Type':'application/json',...(auth?{Authorization:'Bearer '+env.CONNECT_API_TOKEN}:{})},body:JSON.stringify({client_reference:ref})});
 try {await run(post,calls);} finally {app.closeAllConnections();await new Promise(resolve=>app.close(resolve));}
}
test('refresh by sent reference resolves and reads exact conversation without sending',async()=>withReferenceRefresh(async(post,calls)=>{
 const r=await post();assert.equal(r.status,200);const data=await r.json();assert.equal(data.conversation_sid,'ln_cv_fixture');assert.equal(data.items[0].type,'inbox');assert.equal(data.items[0].text,'Received');assert.ok(calls.every(c=>!c.url.endsWith('/send')));
}));
test('reference refresh rejects foreign account before browser read',async()=>withReferenceRefresh(async(post,calls)=>{
 assert.equal((await post()).status,502);assert.equal(calls.length,2);
},{foreign:true}));
test('reference refresh returns not found without reading unknown thread',async()=>withReferenceRefresh(async(post,calls)=>{
 assert.equal((await post()).status,404);assert.equal(calls.length,2);
},{missing:true}));
test('reference refresh requires authentication and valid reference',async()=>withReferenceRefresh(async(post,calls)=>{
 assert.equal((await post(fixtureRef,false)).status,401);assert.equal(calls.length,0);assert.equal((await post('invalid')).status,400);assert.equal(calls.length,1);
}));

const urlInvitation={kind:'invitation',profile_url:'https://www.linkedin.com/in/test-fixture',text:'Invitation test with consent.',member_id:null};
test('profile URL invitation requires manual duplicate review and exact approval',async()=>withPilot(async({preview,execute,calls})=>{
 const {member_id,...draft}=urlInvitation;
 const p=await preview(draft);assert.equal(p.pilot_eligible,true);assert.equal(p.outbound_enabled,true);
 assert.equal(p.duplicate_check,'partial_recent_five_only');
 assert.equal((await execute(p,{confirmed_manual_duplicate_check:false})).status,400);
 assert.equal((await execute(p,{confirmed_recipient_consent:false})).status,400);
 assert.equal(calls.length,0);
 const r=await execute(p);assert.equal(r.status,200);assert.equal((await r.json()).sent,true);
 assert.equal(calls[0].url.endsWith('linkedin-connection-requests/send'),true);
 assert.equal(calls[0].body.public_identifier,urlInvitation.profile_url);
 assert.equal(calls[0].body.note,urlInvitation.text);assert.equal(calls[0].body.profile_id,undefined);
 assert.equal((await execute(p)).status,409);assert.equal(calls.length,1);
},{draft:urlInvitation}));

test('invitation without note omits note upstream and preserves individual approval',async()=>withPilot(async({preview,execute,calls})=>{
 const {member_id,text,...draft}=urlInvitation;
 const p=await preview(draft);assert.equal(p.draft.text,'');assert.equal(p.outbound_enabled,true);
 const r=await execute(p);assert.equal(r.status,200);assert.equal((await r.json()).sent,true);
 assert.equal(calls.length,1);assert.equal(Object.hasOwn(calls[0].body,'note'),false);
 assert.equal((await execute(p)).status,409);
},{draft:{...urlInvitation,text:''}}));
test('messages still require nonempty text',async()=>withOutreach(async post=>{
 const r=await post('/v1/outreach/preview',{...draft,kind:'message',text:''});assert.equal(r.status,400);
}));

for(const [connected,pending,expected] of [[true,false,'connected'],[false,true,'pending'],[false,false,'unknown'],[true,true,'inconsistent']]){
 test('member check classifies stored evidence: '+expected,async()=>withApp(async(url,opts)=>{
  if(url.endsWith('linkedin-accounts/search'))return wrap([account]);
  const filter=JSON.parse(opts.body).filter;
  assert.deepEqual(filter.ln_member_id,{eq:'123'});
  const base={linkedin_account_sid:account.sid,ln_member_id:'123'};
  if(url.endsWith('linkedin-connections/search'))return wrap(connected?[{...base,connected_at:'2026-12-02T20:00:00Z'}]:[]);
  if(url.endsWith('linkedin-connection-requests/search'))return wrap(pending?[{...base,removal_kind:null,sent_at:'2026-12-02T19:00:00Z',last_check_at:'2026-12-02T19:10:00Z'}]:[]);
  throw Error('unexpected request');
 },async get=>{
  const r=await get('/v1/outreach/member-check?member_id=123');
  assert.equal(r.status,200);const result=await r.json();
  assert.equal(result.state,expected);assert.equal(result.stored_connection,connected);assert.equal(result.stored_pending_invitation,pending);
  assert.equal(result.live_check_required,true);assert.equal(result.connected_at,connected?'2026-12-02T20:00:00Z':null);
  assert.equal(result.invitation_sent_at,pending?'2026-12-02T19:00:00Z':null);
 }));
}

test('pilot fails closed without durable audit configuration',async()=>withPilot(async({preview,execute,calls})=>{
 const p=await preview(pilotDraft);const r=await execute(p);
 assert.equal(r.status,503);assert.equal((await r.json()).error,'durable_audit_storage_required');assert.equal(calls.length,0);
},{auditDir:''}));
for(const response of ['success','timeout','quota']) {
 test('durable reservation blocks replay across app restarts: '+response,async()=>{
  const auditDir=await mkdtemp(join(tmpdir(),'tp-restart-test-'));
  try {
   await withPilot(async({preview,execute,calls})=>{
    const p=await preview(pilotDraft);const r=await execute(p);
    assert.equal(r.status,response==='success'?200:response==='quota'?429:502);
    assert.equal(calls.length,1);
   },{auditDir,response});
   await withPilot(async({preview,execute,calls})=>{
    const p=await preview(pilotDraft);const r=await execute(p);
    assert.equal(r.status,409);assert.equal((await r.json()).error,'audit_attempt_exists_reconcile_manually');assert.equal(calls.length,0);
   },{auditDir});
   const files=await readdir(auditDir);
   assert.equal(files.length,3);
   for(const file of files){
    const content=await readFile(join(auditDir,file),'utf8');
    assert.ok(!content.includes(pilotDraft.text));assert.ok(!content.includes(pilotDraft.profile_url));assert.ok(!content.includes(account.sid));
   }
  }finally{await rm(auditDir,{recursive:true,force:true});}
 });
}

const chatKey='d'.repeat(64);
const chatActor='b'.repeat(64);
const chatGrant=p=>({
 chat_actor:chatActor,
 chat_proof:createHmac('sha256',chatKey).update('owner-chat-v1:'+chatActor+':'+p.approval_token).digest('hex')
});
test('chat binds the owner approval to one preview and persists it before dispatch',async()=>{
 const auditDir=await mkdtemp(join(tmpdir(),'tp-chat-'));
 try {
  await withPilot(async({preview,execute,calls})=>{
   const first=await preview(urlInvitation);
   const second=await preview({...urlInvitation,profile_url:urlInvitation.profile_url+'-two'});
   assert.equal(first.chat_approval_available,true);
   assert.equal(first.outbound_enabled,false);
   assert.equal((await execute(first)).status,403);
   assert.equal((await execute(second,chatGrant(first))).status,403);
   assert.equal((await execute(first,{...chatGrant(first),confirmed_recipient_consent:false})).status,400);
   assert.equal(calls.length,0);
   const concurrent=await Promise.all([execute(first,chatGrant(first)),execute(first,chatGrant(first))]);
   assert.deepEqual(concurrent.map(r=>r.status).sort(),[200,409]);
   assert.equal((await execute(second,chatGrant(second))).status,200);
   const changed=await preview({...urlInvitation,text:'Another note'});
   assert.equal((await execute(changed,chatGrant(changed))).status,409);
   assert.equal(calls.length,2);
   const dm=await preview({...urlInvitation,kind:'message'});
   assert.equal(dm.chat_approval_available,false);
   assert.equal((await execute(dm,chatGrant(dm))).status,403);
  },{chatKey,auditDir});
  const receipts=(await readdir(auditDir)).filter(f=>f.startsWith('approval-'));
  assert.ok(receipts.length>=2);
  for(const file of receipts){
   const record=JSON.parse(await readFile(join(auditDir,file),'utf8'));
   assert.equal(record.actor,chatActor);
   assert.equal(record.confirmed_recipient_consent,true);
   assert.match(record.fingerprint,/^[a-f0-9]{64}$/);
   assert.equal(JSON.stringify(record).includes(urlInvitation.profile_url),false);
  }
 }finally{await rm(auditDir,{recursive:true,force:true});}
});
for (const response of ['timeout','quota']) {
 test('chat pauses the account after '+response+' across restarts',async()=>{
  const auditDir=await mkdtemp(join(tmpdir(),'tp-chat-hold-'));
  try {
   await withPilot(async({preview,execute,calls})=>{
    const first=await preview(urlInvitation);
    assert.equal((await execute(first,chatGrant(first))).status,response==='quota'?429:502);
    assert.equal(calls.length,1);
   },{chatKey,auditDir,response});
   await withPilot(async({preview,execute,calls})=>{
    const next=await preview({...urlInvitation,profile_url:urlInvitation.profile_url+'-two'});
    assert.equal((await execute(next,chatGrant(next))).status,409);
    assert.equal(calls.length,0);
   },{chatKey,auditDir});
  }finally{await rm(auditDir,{recursive:true,force:true});}
 });
}
test('chat checks profile slugs again on execution before reserving a send',async()=>{
 const connections=[];
 await withPilot(async({preview,execute,calls})=>{
  const p=await preview(urlInvitation);
  connections.push({linkedin_account_sid:account.sid,public_identifier:'test-fixture'});
  assert.equal((await execute(p,chatGrant(p))).status,409);
  assert.equal(calls.length,0);
 },{chatKey,connections});
});


for(const siteReview of [false,true])test('existing direct conversation without a public URL: '+(siteReview?'isolated owner Site approval':'exact legacy fingerprint'), async()=>{
 const auditDir=await mkdtemp(join(tmpdir(),'tp-thread-'));let app;const sends=[];
 let identity={sid:'ln_cv_threadfixture',linkedin_account_sid:account.sid,messenger_type:'linkedin',is_group:false,
 ln_member_id:'123',ln_id:'provider_thread_profile',participants:[{ln_member_id:'123',full_name:'Destinatario de prueba'}]};
 const normalized={kind:'message',profile_url:null,text:'Hola de prueba',member_id:'123',conversation_sid:identity.sid};
 const fingerprint=createHash('sha256').update(JSON.stringify({account_sid:account.sid,draft:normalized})).digest('hex');
 try{
  app=createApp({env:{...env,CONNECT_ENABLE_OUTBOUND:'true',CONNECT_PILOT_FINGERPRINT:siteReview?'':fingerprint,CONNECT_AUDIT_DIR:auditDir,...(siteReview?{CONNECT_CHAT_APPROVAL_KEY:chatKey}:{})},
    request:async(url,opts)=>{
      const b=JSON.parse(opts.body);
      if(url.endsWith('linkedin-accounts/search'))return wrap([account]);
      if(url.endsWith('linkedin-conversations/search'))return wrap([identity]);
      if(url.endsWith('linkedin-connections/search'))return wrap([{linkedin_account_sid:account.sid,ln_member_id:'123'}]);
      if(url.endsWith('linkedin-connection-requests/search'))return wrap([]);
      if(url.endsWith('linkedin-messages/send')){
       sends.push(b);
       assert.equal(b.linkedin_conversation_sid,identity.sid);
       assert.equal(b.public_identifier,undefined);
       return Response.json({success:true,operation:'action',item:{sid:'ln_msg_fixture',linkedin_account_sid:account.sid,ln_member_id:'123',
         linkedin_conversation_sid:identity.sid,text:b.text,sent_at:new Date().toISOString(),client_reference:b.client_reference}});
      }
      throw Error('No other provider endpoints');
    }});
  await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
  const post=(path,body)=>fetch('http://127.0.0.1:'+app.address().port+'/v1/outreach/'+path,{method:'POST',body:JSON.stringify(body),
    headers:{Authorization:'Bearer '+env.CONNECT_API_TOKEN,'Content-Type':'application/json'}});
  for(const ids of [{conversation_sid:identity.sid},{member_id:'123'},{profile_id:identity.ln_id}]){
   const r=await post('resolve',ids);assert.equal(r.status,200);
   const parsed=await r.json();assert.equal(parsed.conversation_sid,identity.sid);assert.equal(parsed.profile_url,null);
  }
  for(const extra of [{member_id:'456'},{profile_id:'wrong_provider'},{profile_url:'https://www.linkedin.com/in/another'}]){
   assert.equal((await post('resolve',{conversation_sid:identity.sid,...extra})).status,409);
  }
  identity={...identity,is_group:true};
  assert.equal((await post('resolve',{conversation_sid:identity.sid})).status,409);
  identity={...identity,is_group:false};
  const prepared=await post('preview',{kind:'message',conversation_sid:identity.sid,text:normalized.text});
  assert.equal(prepared.status,200);
  const data=await prepared.json();assert.deepEqual(data.draft,normalized);assert.equal(data.outbound_enabled,!siteReview);assert.equal(data.site_thread_approval_available,siteReview);
  const body={approval_token:data.approval_token,approve:true,confirmed_manual_duplicate_check:true,
   confirmed_exact_recipient_and_text:true,confirmed_recipient_consent:true};
  if(siteReview) {
   assert.equal((await post('execute',body)).status,403);
   assert.equal((await post('execute',{...body,...chatGrant(data)})).status,403);
   const wrong=createHmac('sha256',chatKey).update('owner-chat-v1:'+chatActor+':'+data.approval_token).digest('hex');
   assert.equal((await post('execute',{...body,site_actor:chatActor,site_proof:wrong})).status,403);
   Object.assign(body,{site_actor:chatActor,site_proof:createHmac('sha256',chatKey)
      .update('owner-site-thread-v1:'+chatActor+':'+data.approval_token).digest('hex')});
   const other=await (await post('preview',{kind:'message',conversation_sid:identity.sid,text:'Otro texto'})).json();
   assert.equal((await post('execute',{...body,approval_token:other.approval_token})).status,403);
  }
  assert.equal((await post('execute',{...body,confirmed_recipient_consent:false})).status,400);
  identity={...identity,ln_member_id:'456'};
  assert.equal((await post('execute',body)).status,409);assert.equal(sends.length,0);
  identity={...identity,ln_member_id:'123'};
  const sent=await post('execute',body);
  assert.equal(sent.status,200);assert.equal((await sent.json()).sent,true);
  assert.equal((await post('execute',body)).status,409);assert.equal(sends.length,1);
  if(siteReview) {
   const audit=(await readdir(auditDir)).filter(n=>n.startsWith('approval-'));
   assert.equal(audit.length,1);
   const recorded=JSON.parse(await readFile(join(auditDir,audit[0]),'utf8'));
   assert.equal(recorded.source,'owner_site_thread');
   assert.equal(recorded.confirmed_recipient_consent,true);
   assert.ok(!JSON.stringify(recorded).includes(normalized.text));
  }
 }finally{if(app){app.closeAllConnections();await new Promise(resolve=>app.close(resolve));} await rm(auditDir,{recursive:true,force:true});}
});

