import test from 'node:test';
import { createHash } from 'node:crypto';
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
async function withPilot(run,{draft=pilotDraft,enabled=true,connections=[],response='success',auditDir}={}) {
 const ownDir=auditDir===undefined;
 if(ownDir) auditDir=await mkdtemp(join(tmpdir(),'tp-pilot-test-'));
 const fingerprint=createHash('sha256').update(JSON.stringify({account_sid:account.sid,draft})).digest('hex');
 const calls=[];
 const app=createApp({env:{...env,CONNECT_ENABLE_OUTBOUND:String(enabled),CONNECT_PILOT_FINGERPRINT:fingerprint,CONNECT_AUDIT_DIR:auditDir},request:async(url,opts)=>{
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

async function withProfileLookup(request, run, config=env) {
  const app=createApp({env:config,request});
  await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
  const url='http://127.0.0.1:'+app.address().port+'/v1/connections/lookup';
  try {
    await run((body,auth=true)=>fetch(url,{method:'POST',headers:{
      'Content-Type':'application/json',...(auth?{Authorization:'Bearer '+env.CONNECT_API_TOKEN}:{})
    },body:JSON.stringify(body)}));
  } finally {app.closeAllConnections();await new Promise(resolve=>app.close(resolve));}
}
const scopedConnection = (nickname,extra={}) => ({
  nickname,linkedin_account_sid:account.sid,connected_at:'2026-12-02T14:20:00Z', deleted_at:null, removal_kind:null, ...extra
});
test('lookup requests only exact normalized nicknames in one account; returns minimal evidence for 21 profiles',async()=>{
 const profile_urls=['https://co.linkedin.com/in/nicol%C3%A1s/es?trk=fixture',...Array.from({length:20},(_,i)=>'https://www.linkedin.com/in/prospect-'+i)];
 let calls=0;
 await withProfileLookup(async(url,opts)=>{
   calls++;
   if(url.endsWith('linkedin-accounts/search')) return wrap([account]);
   assert.ok(url.endsWith('linkedin-connections/search'));
   const body=JSON.parse(opts.body);
   assert.deepEqual(body.filter.linkedin_account_sid,{eq:account.sid});
   assert.deepEqual(body.filter.deleted_at,{is_null:true});
   assert.equal(body.page_size,200);
   assert.ok(body.filter.nickname.in.includes('nicolás'));
   assert.ok(body.filter.nickname.in.includes('nicol%c3%a1s'));
   return wrap([scopedConnection('nicolás',{full_name:'Unneeded',secret:'omit-this'}),scopedConnection('prospect-4',{connected_at:null})]);
 },async lookup=>{
    const r=await lookup({profile_urls}); assert.equal(r.status,200);
    const d=await r.json();assert.equal(d.results.length,21);assert.equal(d.complete,true);
    assert.deepEqual(d.results[0],{profile_url:'https://www.linkedin.com/in/nicol%C3%A1s',state:'connected',connected_at:'2026-12-02T14:20:00.000Z'});
    assert.equal(d.results[1].state,'unknown');assert.equal(d.results[5].state,'connected');assert.equal(d.results[5].connected_at,null);
    assert.ok(!JSON.stringify(d).includes('omit-this'));assert.ok(!JSON.stringify(d).includes('Unneeded'));
 });assert.equal(calls,2);
});
test('lookup rejects wrong hosts, duplicate URLs and unauthenticated requests without calling GTM',async()=>withProfileLookup(
 ()=>assert.fail('No provider request expected'),async lookup=>{
  assert.equal((await lookup({profile_urls:['https://www.linkedin.com/in/a']},false)).status,401);
  for(const body of [
    {profile_urls:['https://linkedin.com.example.org/in/a']},
    {profile_urls:['https://linkedin.com/in/a','https://www.linkedin.com/in/A']},
    {profile_urls:['https://linkedin.com/in/a'],account_sid:'other'},
    {profile_urls:Array.from({length:26},(_,i)=>'https://www.linkedin.com/in/a'+i)},
  ]) assert.equal((await lookup(body)).status,400);
}));
test('lookup rejects an out-of-account or out-of-profile row',async()=>{
 for(const row of [scopedConnection('requested',{linkedin_account_sid:'ln_ac_other'}),scopedConnection('other')]) {
  await withProfileLookup(async url=>url.endsWith('linkedin-accounts/search')?wrap([account]):wrap([row]),
    async lookup=>assert.equal((await lookup({profile_urls:['https://www.linkedin.com/in/requested']})).status,502));
 }
});
test('lookup marks duplicate evidence ambiguous and incomplete evidence unknown',async()=>{
 for(const [items,has_more,state] of [[[scopedConnection('requested'),scopedConnection('requested')],false,'ambiguous'],[[scopedConnection('requested')],true,'unknown']]) {
   await withProfileLookup(async url=>url.endsWith('linkedin-accounts/search')?wrap([account]):Response.json({
      success:true,operation:'search',items:items.map(item=>({item})),pagination:{has_more}
   }),async lookup=>{
      const r=await lookup({profile_urls:['https://www.linkedin.com/in/requested']});assert.equal(r.status,200);
      const d=await r.json();assert.equal(d.results[0].state,state);assert.equal(d.results[0].connected_at,null);
   });
 }
});
