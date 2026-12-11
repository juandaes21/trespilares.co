import http from 'node:http';
import { timingSafeEqual, createHash, createHmac, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { open, stat, unlink, readFile, readdir, link, rename } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const BASE = 'https://app.gtm-api.com/linkedin/v4';
const hash = s => createHash('sha256').update(s).digest();
const error = (status, code) => Object.assign(new Error(code), {status, code});
const pick = (o, fields) => Object.fromEntries(fields.filter(k => o?.[k] !== undefined).map(k => [k, o[k]]));
// Fail closed unless the operator configures durable storage. Never write raw
// profile URLs, message text, account IDs, credentials or approval tokens.
async function auditFile(dir,key,record) {
  let file;
  try {
    file=await open(join(dir,key+'.json'),'wx',0o600);
    await file.writeFile(JSON.stringify(record)+'\n');
    await file.sync();
  } catch(e) {
    throw error(e.code==='EEXIST'?409:503,e.code==='EEXIST'?'audit_attempt_exists_reconcile_manually':'audit_storage_unavailable');
  } finally { if(file) await file.close(); }
}
// Explicit, short-lived operator reconciliation for one independently verified provider rejection.
const reviewedIncident=Object.freeze({
  fingerprint:'43cc995c5014900e523ea7cccb84049f4233a62005f5934dbce91ed5a689c63c',providerStatus:429,
  from:'2026-12-11T04:58:00Z',until:'2026-12-11T04:59:00Z',
  validUntil:'2026-12-11T06:59:00Z'
});
export async function archiveReconciledHold(dir,accountSid,incident,now=Date.now()){
  if(!isAbsolute(dir)||!validSid(accountSid,'ln_ac_')||incident.providerStatus!==429||now>=Date.parse(incident.validUntil))return 'not_applicable';
  const accountHash=hash(accountSid).toString('hex');
  const path=join(dir,'chat-invitation-'+accountHash+'.json');
  const read=async file=>{try{return JSON.parse(await readFile(file,'utf8'))}catch(e){if(e.code==='ENOENT')return null;throw e}};
  const lock=await read(path);
  if(!lock)return 'absent';
  const ref=lock.reference;
  if(typeof ref!=='string'||!/^tp-[a-f0-9]{64}$/.test(ref)||hash(ref).toString('hex')!==incident.fingerprint)return 'different_hold';
  const when=Date.parse(lock.at);
  if(!(when>=Date.parse(incident.from)&&when<Date.parse(incident.until)))return 'different_hold';
  const outcome=await read(join(dir,'result-'+ref+'.json'));
  if(outcome?.reference!==ref||outcome.account_hash!==accountHash||outcome.status!=='provider_result_requires_review'||outcome.sent!==null)return 'audit_not_matched';
  const proofKey='reconciled-invitation-'+incident.fingerprint;
  const proofPath=join(dir,proofKey+'.json');
  try{await auditFile(dir,proofKey,{reference:ref,account_hash:accountHash,original_at:lock.at,
    status:'provider_rejection_reconciled',provider_http_status:429,at:new Date(now).toISOString(),resend:false});}
  catch(e){
    if(e.code!=='audit_attempt_exists_reconcile_manually')throw e;
    const old=await read(proofPath);
    if(old?.reference!==ref||old.account_hash!==accountHash||old.provider_http_status!==429||old.resend!==false)throw e;
  }
  const archive=join(dir,proofKey+'-original-hold.json');
  try{await link(path,archive);}
  catch(e){
    if(e.code!=='EEXIST')throw e;
    const old=await read(archive);
    if(old?.reference!==ref||old.at!==lock.at)throw e;
  }
  // Keep the original hold, original audit, and duplicate attempt receipts on the volume.
  // The active marker is removed only for the exact archived incident.
  if((await read(path))?.reference!==ref)return 'different_hold';
  await unlink(path);
  return 'archived';
}
async function reserveAudit(dir,a,draft,ref) {
  if(!dir || !isAbsolute(dir)) throw error(503,'durable_audit_storage_required');
  try { if(!(await stat(dir)).isDirectory()) throw Error(); }
  catch { throw error(503,'audit_storage_unavailable'); }
  const content=draft.kind==='invitation'?'invitation':draft.text;
  const identities=[...(draft.profile_url?['url:'+draft.profile_url.toLowerCase()]:[]),...(draft.member_id?['member:'+draft.member_id]:[]),...(draft.conversation_sid?['thread:'+draft.conversation_sid]:[])];
  if (!identities.length) throw error(409,'identity_unresolved');
  const keys=identities.map(identity=>hash(JSON.stringify([a.sid,draft.kind,identity,content])).toString('hex'));
  // Exclusive creation prevents duplicate sends across processes and restarts.
  // A partially reserved action is deliberately blocked until human reconciliation.
  for(const key of keys) await auditFile(dir,'attempt-'+key,{state:'reserved',reference:ref,kind:draft.kind,at:new Date().toISOString()});
  return async result=>{
    try {
      await auditFile(dir,'result-'+ref,{reference:ref,account_hash:hash(a.sid).toString('hex'),status:result.body.status,sent:result.body.sent,at:new Date().toISOString(),provider_sent_at:result.body.sent_at??null});
      return result;
    } catch {
      // The reservation remains durable; do not send again if result logging fails.
      return {httpStatus:503,body:{status:'outcome_requires_audit_reconciliation',sent:null,client_reference:ref,manual_reconciliation_required:true}};
    }
  };
}
const validSid = (s, prefix) => typeof s === 'string' && s.startsWith(prefix) && /^[a-zA-Z0-9_-]{6,100}$/.test(s);

export function createApp({env = process.env, request = fetch, paceNow = Date.now, paceWait = sleep} = {}) {
  const token = env.CONNECT_API_TOKEN || '';
  const gtmKey = env.GTM_API_KEY || '';
  const accountSid = env.GTM_ACCOUNT_SID || '';
  // One manually reviewed pilot action, pinned to an exact draft by its fingerprint.
  // No scheduling, bulk sends, or automatic retries. Provider limits remain in force.
  const pilotFingerprint = env.CONNECT_PILOT_FINGERPRINT || '';
  const auditDir = env.CONNECT_AUDIT_DIR || '';
  const outboundEnabled = env.CONNECT_ENABLE_OUTBOUND === 'true' && /^[a-f0-9]{64}$/.test(pilotFingerprint);
  const approvalKey = env.CONNECT_CHAT_APPROVAL_KEY || '';
  const chatEnabled = env.CONNECT_ENABLE_OUTBOUND === 'true' && /^[a-f0-9]{64}$/.test(approvalKey)
    && approvalKey !== token && isAbsolute(auditDir);
  const draftFingerprint = (a,draft) => hash(JSON.stringify({account_sid:a.sid,draft})).toString('hex');
  let pilotAttempted = false;
  const pilotRef = (a,draft) => 'tp-' + hash(JSON.stringify([a.sid,draft.kind,draft.member_id ?? draft.profile_url.toLowerCase(),draft.kind==='message'?draft.text:'invitation'])).toString('hex');
  // Draft approvals bind the exact recipient and text and expire after ten minutes.
  const sign = payload => createHmac('sha256', token).update('outreach-v1:' + payload).digest('base64url');
  async function jsonBody(req, max=8192) {
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw error(415, 'json_required');
    let size = 0, chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > max) throw error(413, 'body_too_large');
      chunks.push(chunk);
    }
    try { const b = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (!b || Array.isArray(b) || typeof b !== 'object') throw Error(); return b; }
    catch { throw error(400, 'invalid_json'); }
  }
  function canonicalURL(value) {
    if (typeof value !== 'string' || value.length > 300) throw error(400, 'invalid_profile_url');
    let u; try { u = new URL(value); } catch { throw error(400, 'invalid_profile_url'); }
    if (u.protocol !== 'https:' || !['www.linkedin.com','linkedin.com'].includes(u.hostname) || u.username || u.password || u.port || u.search || u.hash || !/^\/in\/[a-zA-Z0-9_%.-]+\/?$/.test(u.pathname))
      throw error(400, 'invalid_profile_url');
    const leaf=u.pathname.slice(4).replace(/\/$/,'');
    let slug;try{slug=decodeURIComponent(leaf);}catch{throw error(400,'invalid_profile_url');}
    if(!/^[\p{L}\p{M}\p{N}._-]{1,140}$/u.test(slug)||slug==='.'||slug==='..')throw error(400,'invalid_profile_url');
    return 'https://www.linkedin.com' + u.pathname.replace(/\/$/, '');
  }
  function validateDraft(b) {
    if (!['invitation','message'].includes(b.kind)) throw error(400, 'invalid_kind');
    const conversation_sid=b.conversation_sid;
    if(conversation_sid!==undefined&&(b.kind!=='message'||!validSid(conversation_sid,'ln_cv_')))throw error(400,'invalid_conversation_sid');
    const profile_url = conversation_sid && b.profile_url==null?null:canonicalURL(b.profile_url);
    const text = b.kind==='invitation' && b.text===undefined ? '' : b.text;
    if (typeof text !== 'string' || text !== text.trim() || (!text && b.kind!=='invitation') || [...text].length > (b.kind === 'invitation' ? 200 : 2000) || /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(text))
      throw error(400, 'invalid_text');
    const member_id = b.member_id === undefined ? null : b.member_id;
    if (member_id !== null && (typeof member_id !== 'string' || !/^\d{1,25}$/.test(member_id))) throw error(400, 'invalid_member_id');
    const profile_id = b.profile_id;
    if (profile_id !== undefined && (typeof profile_id !== 'string' || !/^[a-zA-Z0-9_-]{8,200}$/.test(profile_id))) throw error(400,'invalid_profile_id');
    if(conversation_sid&&!member_id)throw error(409,'identity_unresolved');
    const follow_up_after=b.follow_up_after;
    if(follow_up_after!==undefined&&(!conversation_sid||typeof follow_up_after!=='string'||follow_up_after.length>40||!Number.isFinite(Date.parse(follow_up_after))))throw error(400,'invalid_follow_up');
    return {kind:b.kind, profile_url, text, member_id, ...(profile_id!==undefined?{profile_id}:{}),...(conversation_sid?{conversation_sid}:{}),...(follow_up_after?{follow_up_after}:{})};
  }
  async function search(entity, body, {refresh=false}={}) {
    let res, result;
    try {
      res = await request(BASE + '/api/' + entity + (refresh ? '/get-my-latest' : '/search'), {
        method: 'POST',
        headers: {Authorization: 'Bearer ' + gtmKey, 'Content-Type': 'application/json', Accept: 'application/json'},
        body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(refresh ? 90000 : 15000)
      });
      result = await res.json();
    } catch { throw error(502, 'gtm_unreachable'); }
    if (!res.ok || result?.success !== true) {
      const providerCode = result?.error?.code;
      const code = typeof providerCode === 'string' && /^[a-z_]{1,60}$/.test(providerCode) ? providerCode : 'upstream_error';
      throw error(res.status === 429 ? 429 : 502, 'gtm_' + code);
    }
    if (result.operation !== 'search' || !Array.isArray(result.items)) throw error(502, 'unexpected_gtm_response');
    return result;
  }
  async function account() {
    const result = await search('linkedin-accounts', {page_size: 5});
    const total = result.counts?.total_count ?? result.pagination?.total_count;
    if (total !== 1 || result.items.length !== 1 || result.pagination?.has_more === true)
      throw error(409, 'single_account_key_required');
    const a = result.items[0]?.item;
    if (!validSid(a?.sid, 'ln_ac_') || (accountSid && accountSid !== a.sid))
      throw error(409, 'account_scope_mismatch');
    return pick(a, ['sid', 'status', 'full_name']);
  }
  async function list(entity, a, sortField, fields, extraFilter = {}) {
    const filter = {linkedin_account_sid: {eq: a.sid}, ...extraFilter};
    const result = await search(entity, {filter, sort: {field: sortField, direction: 'desc'}, page_size: 5});
    const rows = result.items.map(r => r.item);
    if (rows.some(r => !r || r.linkedin_account_sid !== a.sid))
      throw error(502, 'unverified_row_account_scope');
    if (extraFilter.ln_member_id && rows.some(r => String(r.ln_member_id) !== extraFilter.ln_member_id.eq))
      throw error(502, 'unverified_member_scope');
    if (extraFilter.removal_kind?.is_null && rows.some(r => r.removal_kind !== null && r.removal_kind !== undefined))
      throw error(502, 'unverified_pending_scope');
    if (extraFilter.linkedin_conversation_sid && rows.some(r => r.linkedin_conversation_sid !== extraFilter.linkedin_conversation_sid.eq))
      throw error(502, 'unverified_conversation_scope');
    return {account_sid: a.sid, source: 'gtm_stored_copy', fetched_at: new Date().toISOString(), sort: sortField, items: rows.slice(0,5).map(r => pick(r, fields))};
  }
  async function resolveRecipient(a,input) {
    const {conversation_sid,member_id,profile_id}=input;
    const wantURL=input.profile_url===undefined||input.profile_url===null?null:canonicalURL(input.profile_url);
    if(conversation_sid!==undefined&&!validSid(conversation_sid,'ln_cv_'))throw error(400,'invalid_conversation_sid');
    if(member_id!==undefined&&(typeof member_id!=='string'||!/^\d{1,25}$/.test(member_id)))throw error(400,'invalid_member_id');
    if(profile_id!==undefined&&(typeof profile_id!=='string'||!/^[a-zA-Z0-9_-]{8,200}$/.test(profile_id)))throw error(400,'invalid_profile_id');
    if(!conversation_sid&&!member_id&&!profile_id){
      if(!wantURL)throw error(400,'identity_unresolved');
      return {state:'profile_review_required',profile_url:wantURL,source:'provided_url',live_check_required:true};
    }
    const filter={linkedin_account_sid:{eq:a.sid},messenger_type:{eq:'linkedin'},
      ...(conversation_sid?{sid:{eq:conversation_sid}}:member_id?{ln_member_id:{eq:member_id}}:{ln_id:{eq:profile_id}})};
    const result=await search('linkedin-conversations',{filter,page_size:5});
    const rows=result.items.map(r=>r.item);
    if(rows.length!==1||result.pagination?.has_more===true)throw error(409,'identity_ambiguous_or_missing');
    const r=rows[0];
    if(!r||r.linkedin_account_sid!==a.sid||r.messenger_type!=='linkedin'||r.is_group!==false||r.deleted_at||
       !validSid(r.sid,'ln_cv_')||typeof r.ln_member_id!=='string'||!/^\d{1,25}$/.test(r.ln_member_id)||
       (conversation_sid&&r.sid!==conversation_sid)||(member_id&&r.ln_member_id!==member_id)||(profile_id&&r.ln_id!==profile_id))
      throw error(409,'identity_mismatch');
    // The documented one-to-one thread row is the authority for member and opaque profile IDs.
    // A public URL is returned only from an exact matching account-scoped connection record.
    const linked=await list('linkedin-connections',a,'connected_at',['linkedin_url','profile_url','public_identifier'],{ln_member_id:{eq:r.ln_member_id}});
    const urls=new Map();
    for(const row of linked.items)for(const v of [row.linkedin_url,row.profile_url,
      typeof row.public_identifier==='string'&&/^[a-zA-Z0-9_%.-]+$/.test(row.public_identifier)?'https://www.linkedin.com/in/'+row.public_identifier:null]) {
      if(!v)continue;try{const u=canonicalURL(v);urls.set(decodeURIComponent(u).toLowerCase(),u);}catch{}
    }
    if(urls.size>1||(wantURL&&!urls.has(decodeURIComponent(wantURL).toLowerCase())))throw error(409,'identity_mismatch');
    const person=Array.isArray(r.participants)?r.participants.find(x=>x?.ln_member_id===r.ln_member_id&&!x.company_ln_id):null;
    const label=person?.full_name??r.nickname;
    return {state:'verified_thread',source:'gtm_stored_copy',conversation_sid:r.sid,member_id:r.ln_member_id,
      profile_id:typeof r.ln_id==='string'&&/^[a-zA-Z0-9_-]{8,200}$/.test(r.ln_id)?r.ln_id:null,
      profile_url:wantURL??urls.values().next().value??null,
      display_name:typeof label==='string'?label.slice(0,160):null,live_check_required:true};
  }
  async function resolveFirstConnection(a,b) {
    const url=b.profile_url==null?null:canonicalURL(b.profile_url), id=b.member_id;
    if(id!==undefined&&(typeof id!=='string'||!/^\d{1,25}$/.test(id)))throw error(400,'invalid_member_id');
    if(!url&&!id)throw error(409,'verified_connection_required');
    const connected=await list('linkedin-connections',a,'connected_at',['ln_member_id','linkedin_url','profile_url','public_identifier','nickname','connected_at'],id?{ln_member_id:{eq:id}}:{});
    const matches=connected.items.flatMap(row=>{
      const urls=new Map();
      for(const value of [row.linkedin_url,row.profile_url,
        typeof row.public_identifier==='string'?'https://www.linkedin.com/in/'+row.public_identifier:null]){
        if(!value)continue;
        try{const canonical=canonicalURL(value);urls.set(decodeURIComponent(canonical).normalize('NFC').toLowerCase(),canonical);}catch{}
      }
      if(urls.size!==1||(url&&!urls.has(decodeURIComponent(url).normalize('NFC').toLowerCase()))||
        typeof row.ln_member_id!=='string'||!/^\d{1,25}$/.test(row.ln_member_id))return [];
      return [{...row,canonical:url??urls.values().next().value}];
    });
    if(matches.length!==1)throw error(409,'verified_connection_required');
    const r=matches[0], member=r.ln_member_id;
    const pending=await pendingInvitations(a,member);
    if(pending.items.length)throw error(409,'inconsistent_relationship');
    const conv=await search('linkedin-conversations',{filter:{linkedin_account_sid:{eq:a.sid},messenger_type:{eq:'linkedin'},ln_member_id:{eq:member}},page_size:5});
    if(conv.items.length||conv.pagination?.has_more===true)throw error(409,'existing_conversation_required_instead');
    return {state:'verified_connection',member_id:member,profile_url:r.canonical,connected_at:r.connected_at,
      display_name:typeof r.nickname==='string'?r.nickname.slice(0,160):null,source:'gtm_stored_copy',live_check_required:true};
  }
  async function recentThread(a,sid) {
    return list('linkedin-messages',a,'sent_at',['sid','linkedin_conversation_sid','type','sent_at','text','is_deleted'],{linkedin_conversation_sid:{eq:sid}});
  }
  async function assertFollowUp(a,draft){
    if(!draft.follow_up_after)return;
    const h=await recentThread(a,draft.conversation_sid);
    const newest=h.items[0];
    if(!newest||newest.is_deleted===true||newest.type!=='outbox'||typeof newest.sent_at!=='string'||
      !Number.isFinite(Date.parse(newest.sent_at))||Date.parse(newest.sent_at)!==Date.parse(draft.follow_up_after))
      throw error(409,'follow_up_obsolete');
  }
  async function prepareDraft(a,b) {
    if(b.kind==='message'&&(b.conversation_sid||(b.profile_url==null&&(b.member_id||b.profile_id)))) {
      const r=await resolveRecipient(a,b);
      if(r.state!=='verified_thread')throw error(409,'identity_unresolved');
      const draft=validateDraft({...b,conversation_sid:r.conversation_sid,member_id:r.member_id,profile_url:r.profile_url});
      await assertFollowUp(a,draft);return draft;
    }
    return validateDraft(b);
  }
  async function pendingInvitations(a, memberId) {
    const filter = {removal_kind:{is_null:true}, ...(memberId ? {ln_member_id:{eq:memberId}} : {})};
    return list('linkedin-connection-requests', a, 'sent_at', ['sid','linkedin_account_sid','ln_member_id','ln_id','nickname','sent_at','last_check_at','removal_kind'], filter);
  }
  async function checkMember(a, memberId) {
    const [connections, pending] = await Promise.all([
      list('linkedin-connections', a, 'connected_at', ['ln_member_id','connected_at'], {ln_member_id:{eq:memberId}}),
      pendingInvitations(a, memberId)
    ]);
    const stored_connection=connections.items.length>0;
    const stored_pending_invitation=pending.items.length>0;
    const state=stored_connection && stored_pending_invitation ? 'inconsistent' : stored_connection ? 'connected' : stored_pending_invitation ? 'pending' : 'unknown';
    return {stored_connection,stored_pending_invitation,state,member_id:memberId,connected_at:connections.items[0]?.connected_at??null,invitation_sent_at:pending.items[0]?.sent_at??null,invitation_last_check_at:pending.items[0]?.last_check_at??null,checked_at:new Date().toISOString(),source:'gtm_stored_copy',live_check_required:true};
  }
  async function checkRecentProfile(a,draft) {
    const fields=['public_identifier','linkedin_url','profile_url','ln_id'];
    const [connections,pending]=await Promise.all([
      list('linkedin-connections',a,'connected_at',fields),
      list('linkedin-connection-requests',a,'sent_at',[...fields,'removal_kind'],{removal_kind:{is_null:true}})
    ]);
    const slug=new URL(draft.profile_url).pathname.slice(4).toLowerCase();
    const matches=row=>fields.some(field=>{
      const value=row[field];
      if (typeof value!=='string') return false;
      if (value.toLowerCase()===slug) return true;
      try {
        const u=new URL(value);
        return ['www.linkedin.com','linkedin.com'].includes(u.hostname) && u.pathname.replace(/\/$/,'').toLowerCase()==='/in/'+slug;
      } catch { return false; }
    });
    if ([...connections.items,...pending.items].some(matches)) throw error(409,'duplicate_in_stored_data');
  }
  async function sendPilot(a,draft,grant) {
    if (!grant && !outboundEnabled) throw error(403,'pilot_not_enabled');
    if (!grant && draftFingerprint(a,draft)!==pilotFingerprint) throw error(403,'pilot_draft_not_authorized');
    // Invitations may use the exact approved public profile URL. The explicit manual duplicate check is mandatory; the stored member check applies when an ID is available.
    if (grant && !draft.member_id) await checkRecentProfile(a,draft);
    if (draft.member_id) {
      const check=await checkMember(a,draft.member_id);
      if (draft.kind==='invitation' && (check.stored_connection || check.stored_pending_invitation)) throw error(409,'duplicate_in_stored_data');
      if (draft.kind==='message' && (!check.stored_connection || (['owner_site_thread','owner_site_first'].includes(grant?.source) && check.stored_pending_invitation))) throw error(409,'existing_connection_required');
    }
    // When only the verified profile URL is supplied, GTM resolves it and enforces
    // its documented first-degree connection guard. No InMail or fallback send.
    if(grant?.source==='owner_site_first')await resolveFirstConnection(a,draft);
    if(draft.conversation_sid)await resolveRecipient(a,{...draft,profile_url:draft.profile_url??undefined});
    await assertFollowUp(a,draft);
    if (!grant && pilotAttempted) throw error(409,'pilot_attempt_already_made_check_linkedin');
    // Set synchronously before the first external send, including on uncertain outcomes.
    if (!grant) pilotAttempted=true;
    const client_reference=pilotRef(a,draft);
    const lock='chat-invitation-'+hash(a.sid).toString('hex');
    if (grant) {
      if (grant.expires_at<=Date.now()) throw error(409,'approval_expired_or_wrong_account');
      await auditFile(auditDir,'approval-'+grant.id,{...grant,reference:client_reference,source:grant.source??'owner_chat',at:new Date().toISOString()});
      await auditFile(auditDir,lock,{reference:client_reference,approved:grant.id,at:new Date().toISOString()});
    }
    let record;
    try { record=await reserveAudit(auditDir,a,draft,client_reference); }
    catch (e) {
      if (grant) await unlink(join(auditDir,lock+'.json'));
      throw e;
    }
    const finish=async result=>{
      const recorded=await record(result);
      // An uncertain provider response, quota error, or interrupted attempt keeps the account on hold.
      if (grant && recorded.body.sent===true) await unlink(join(auditDir,lock+'.json'));
      return recorded;
    };
    const entity=draft.kind==='invitation'?'linkedin-connection-requests':'linkedin-messages';
    const payload=draft.kind==='invitation'
      ? {linkedin_account_sid:a.sid,...(draft.profile_id && draft.member_id ? {profile_id:draft.profile_id} : {public_identifier:draft.profile_url}),...(draft.text ? {note:draft.text} : {}),client_reference}
      : {linkedin_account_sid:a.sid,...(draft.conversation_sid?{linkedin_conversation_sid:draft.conversation_sid}:draft.member_id?{ln_member_id:draft.member_id}:{public_identifier:draft.profile_url}),text:draft.text,client_reference,...(draft.follow_up_after?{stop_if_replied_after:draft.follow_up_after}:{})};
    let response,result;
    try {
      response=await request(BASE+'/api/'+entity+'/send',{
        method:'POST', headers:{Authorization:'Bearer '+gtmKey,'Content-Type':'application/json',Accept:'application/json'},
        body:JSON.stringify(payload),redirect:'error',signal:AbortSignal.timeout(30000)
      });
      result=await response.json();
    } catch { return finish({httpStatus:502,body:{status:'outcome_unknown',sent:null,client_reference,manual_reconciliation_required:true}}); }
    const row=result?.item;
    const exactChatNote=!grant || draft.kind!=='invitation' || (row?.note??'')===draft.text;
    if (response.ok && result?.success===true && result.operation==='action' && row?.linkedin_account_sid===a.sid && exactChatNote && (draft.kind!=='message'||(row?.text===draft.text&&validSid(row?.linkedin_conversation_sid,'ln_cv_'))) && (!draft.conversation_sid || (row.linkedin_conversation_sid===draft.conversation_sid && row.text===draft.text)) && typeof row.sid==='string' && row.sid.length>0 && (draft.member_id ? String(row.ln_member_id)===draft.member_id : typeof row.ln_member_id==='string' && /^\d+$/.test(row.ln_member_id) && (draft.kind==='invitation' ? (draft.text ? row.note===draft.text : row.note==null || row.note==='') : row.text===draft.text && validSid(row.linkedin_conversation_sid,'ln_cv_'))) && row.client_reference===client_reference && typeof row.sent_at==='string' && Number.isFinite(Date.parse(row.sent_at))) {
      return finish({httpStatus:200,body:{status:'provider_confirmed',sent:true,client_reference,provider_sid:row.sid,sent_at:row.sent_at,kind:draft.kind,recipient_verification:draft.member_id?'member_id_match':'provider_resolved_profile_requires_manual_verification',verify_in_linkedin:true}});
    }
    const code=result?.error?.code;
    return finish({httpStatus:response.status===429?429:502,body:{status:'provider_result_requires_review',sent:null,client_reference,provider_code:typeof code==='string'&&/^[a-z_]{1,60}$/.test(code)?code:'unverified_response',manual_reconciliation_required:true}});
  }
  async function refreshByReference(a, ref) {
    if (typeof ref !== 'string' || !/^tp-[a-f0-9]{64}$/.test(ref)) throw error(400,'invalid_client_reference');
    const found=await search('linkedin-messages',{filter:{linkedin_account_sid:{eq:a.sid},client_reference:{eq:ref}},page_size:5});
    const rows=found.items.map(r=>r.item);
    if (rows.some(r=>!r || r.linkedin_account_sid!==a.sid || r.client_reference!==ref || r.type!=='outbox' || r.messenger_type!=='linkedin' || !validSid(r.linkedin_conversation_sid,'ln_cv_'))) throw error(502,'unverified_reference_scope');
    if (!rows.length) throw error(404,'sent_reference_not_found');
    if (rows.length!==1 || found.pagination?.has_more===true) throw error(409,'ambiguous_sent_reference');
    const sid=rows[0].linkedin_conversation_sid;
    const result=await search('linkedin-messages',{linkedin_conversation_sid:sid,page_size:10},{refresh:true});
    const messages=result.items.map(r=>r.item);
    if (messages.some(r=>!r || r.linkedin_account_sid!==a.sid || r.linkedin_conversation_sid!==sid || r.messenger_type!=='linkedin')) throw error(502,'unverified_refreshed_scope');
    const fields=['sid','linkedin_conversation_sid','type','sent_at','text','is_deleted'];
    return {account_sid:a.sid,conversation_sid:sid,source:'gtm_head_refresh',fetched_at:new Date().toISOString(),items:messages.slice(0,10).map(r=>pick(r,fields))};
  }
  async function previewOne(a,b) {
          const draft = await prepareDraft(a,b);
          const recent = await list('linkedin-connections', a, 'connected_at', ['ln_member_id','linkedin_url','profile_url','public_identifier']);
          const normalized = draft.profile_url?.toLowerCase();
          const known = recent.items.some(r => (draft.member_id && String(r.ln_member_id) === draft.member_id) ||
            (normalized && [r.linkedin_url,r.profile_url].some(v => typeof v === 'string' && v.split(/[?#]/)[0].replace(/\/$/,'').replace('https://linkedin.com/','https://www.linkedin.com/').toLowerCase() === normalized)));
          if (known && draft.kind === 'invitation') throw error(409, 'already_connected_in_recent_data');
          const member_check = draft.member_id ? await checkMember(a, draft.member_id) : null;
          if (draft.kind === 'invitation' && member_check?.stored_connection) throw error(409, 'already_connected_in_stored_data');
          if (draft.kind === 'invitation' && member_check?.stored_pending_invitation) throw error(409, 'pending_invitation_in_stored_data');
          const chat = chatEnabled && draft.kind === 'invitation';
          const siteThread = chatEnabled && draft.kind === 'message' && Boolean(draft.conversation_sid && draft.member_id)
            && member_check?.stored_connection === true && member_check?.stored_pending_invitation === false;
          const siteFirst=chatEnabled && draft.kind==='message' && !draft.conversation_sid && Boolean(draft.member_id&&draft.profile_url)
            && member_check?.state==='connected' && (await resolveFirstConnection(a,draft)).state==='verified_connection';
          const packet = {draft, account_sid:a.sid, nonce:randomUUID(), expires_at:Date.now()+10*60*1000, ...(chat ? {approval_channel:'owner_chat'} : siteThread ? {approval_channel:'owner_site_thread'} : siteFirst ? {approval_channel:'owner_site_first'} : {})};
          const payload = Buffer.from(JSON.stringify(packet)).toString('base64url');
          return {status:'preview_only', draft, approval_token:payload+'.'+sign(payload), chat_approval_available:chat, site_thread_approval_available:siteThread||siteFirst, recent_connection_match:known, duplicate_check:member_check?'stored_member_lookup':'partial_recent_five_only', member_check, pilot_fingerprint:draftFingerprint(a,draft), pilot_eligible:true,connection_check:draft.kind==='message'&&!draft.member_id?'provider_first_degree_guard':'stored_member_lookup_if_available', required_checks:['verify_current_connection_and_pending_invitation_in_linkedin','review_recipient_and_exact_text','review_platform_terms_and_obtain_recipient_consent_for_pilot'], outbound_enabled:outboundEnabled&&draftFingerprint(a,draft)===pilotFingerprint};
  }
  function verifyExecution(a,b,sendRequested) {
        if (b.approve !== true || b.confirmed_manual_duplicate_check !== true || typeof b.approval_token !== 'string' || b.approval_token.length > 15000)
          throw error(400, 'explicit_review_required');
        const parts = b.approval_token.split('.');
        if (parts.length !== 2 || !timingSafeEqual(hash(parts[1]),hash(sign(parts[0])))) throw error(400, 'invalid_approval_token');
        let packet; try { packet=JSON.parse(Buffer.from(parts[0],'base64url').toString('utf8')); } catch { throw error(400,'invalid_approval_token'); }
        if (packet.account_sid !== a.sid || !Number.isFinite(packet.expires_at) || packet.expires_at <= Date.now()) throw error(409, 'approval_expired_or_wrong_account');
        const draft = validateDraft({...packet.draft, member_id:packet.draft.member_id ?? undefined});
        if (sendRequested) {
          if (b.confirmed_recipient_consent!==true || b.confirmed_exact_recipient_and_text!==true) throw error(400,'pilot_explicit_consent_required');
          let grant;
          if (packet.approval_channel==='owner_chat' || (chatEnabled && draft.kind==='invitation')) {
            if (!chatEnabled || draft.kind!=='invitation' || packet.approval_channel!=='owner_chat' ||
                typeof b.chat_actor!=='string' || !/^[a-f0-9]{64}$/.test(b.chat_actor)) throw error(403,'chat_approval_required');
            const proof=createHmac('sha256',approvalKey).update('owner-chat-v1:'+b.chat_actor+':'+b.approval_token).digest('hex');
            if (typeof b.chat_proof!=='string' || !timingSafeEqual(hash(proof),hash(b.chat_proof))) throw error(403,'chat_approval_required');
            grant={id:hash(b.approval_token).toString('hex'),actor:b.chat_actor,fingerprint:draftFingerprint(a,draft),expires_at:packet.expires_at,
              confirmed_manual_duplicate_check:true,confirmed_exact_recipient_and_text:true,confirmed_recipient_consent:true};
          }
          if (['owner_site_thread','owner_site_first'].includes(packet.approval_channel)) {
            if (!chatEnabled || draft.kind!=='message' || !draft.member_id ||
                (packet.approval_channel==='owner_site_thread'?!draft.conversation_sid:(!draft.profile_url||Boolean(draft.conversation_sid))) ||
                typeof b.site_actor!=='string' || !/^[a-f0-9]{64}$/.test(b.site_actor)) throw error(403,'site_thread_approval_required');
            const proof=createHmac('sha256',approvalKey).update('owner-site-thread-v1:'+b.site_actor+':'+b.approval_token).digest('hex');
            if (typeof b.site_proof!=='string' || !timingSafeEqual(hash(proof),hash(b.site_proof))) throw error(403,'site_thread_approval_required');
            grant={id:hash(b.approval_token).toString('hex'),actor:b.site_actor,source:packet.approval_channel,
              fingerprint:draftFingerprint(a,draft),expires_at:packet.expires_at,confirmed_manual_duplicate_check:true,
              confirmed_exact_recipient_and_text:true,confirmed_recipient_consent:true};
          }
          return {draft,grant};
        }
        return {draft};
  }
  async function previewGroup(actions){
    if(!accountSid||!Array.isArray(actions)||!actions.length||actions.length>5)throw error(400,'invalid_preview_group');
    const a=await account();if(a.status!=='active')throw error(409,'account_not_active');
    const rows=[];let stopped=false;
    for(const input of actions){
      if(stopped){rows.push({error:'provider_paused'});continue;}
      try{
        if(!input||typeof input!=='object'||!['invitation','message'].includes(input.kind)||
          Object.keys(input).some(k=>!['kind','text','profile_url','profile_id','conversation_sid','member_id','follow_up','first_message'].includes(k)))throw error(400,'invalid_draft');
        const b=pick(input,['kind','text','profile_url','profile_id','conversation_sid','member_id']);
        let resolved;
        if(input.first_message===true){
          if(b.kind!=='message'||b.conversation_sid||b.profile_id||input.follow_up)throw error(400,'invalid_first_message');
          resolved=await resolveFirstConnection(a,b);
          b.member_id=resolved.member_id;b.profile_url=resolved.profile_url;
        }else if(b.member_id||b.profile_id||b.conversation_sid){
          resolved=await resolveRecipient(a,b);
          if(b.kind==='message')b.conversation_sid=resolved.conversation_sid;else delete b.conversation_sid;
          b.member_id=resolved.member_id;
          if(resolved.profile_url)b.profile_url=resolved.profile_url;else delete b.profile_url;
        }
        if(input.follow_up===true){
          if(!b.conversation_sid)throw error(409,'existing_conversation_required');
          const last=(await recentThread(a,b.conversation_sid)).items[0];
          if(!last||last.type!=='outbox'||last.is_deleted===true||!Number.isFinite(Date.parse(last.sent_at)))throw error(409,'follow_up_obsolete');
          b.follow_up_after=last.sent_at;
        }
        rows.push({preview:await previewOne(a,b),display_name:resolved?.display_name??null});
      }catch(e){
        rows.push({error:e?.code??'preview_unavailable'});
        if(e?.status===429||e?.status>=500||e?.status===403)stopped=true;
      }
    }
    return {rows,stopped};
  }
  const running=new Map();
  // This is a minimum pause between attempts, not a workaround for GTM quotas.
  const configuredInterval=Number(env.CONNECT_BATCH_INVITATION_INTERVAL_MS??30000);
  const invitationInterval=Number.isSafeInteger(configuredInterval)&&configuredInterval>=30000&&configuredInterval<=300000?configuredInterval:30000;
  async function reserveInvitationWindow(tenant,expires){
    const file=join(auditDir,'invitation-pace-'+tenant+'.json');
    let last=null;
    try{last=JSON.parse(await readFile(file,'utf8')).at;}
    catch(e){if(e.code!=='ENOENT')throw e;}
    if(last!==null&&(!Number.isSafeInteger(last)||last<0))throw error(503,'invitation_pace_unavailable');
    const earliest=last===null?paceNow():last+invitationInterval;
    // Do not stretch the grant or mark an action attempted if it cannot wait.
    if(Date.now()+Math.max(0,earliest-paceNow())>=expires)return false;
    let delay=earliest-paceNow();
    while(delay>0){
      await paceWait(delay);
      if(Date.now()>=expires)return false;
      delay=earliest-paceNow();
    }
    if(Date.now()>=expires)return false;
    const scratch='invitation-pace-tmp-'+randomUUID();
    try{
      await auditFile(auditDir,scratch,{at:paceNow()});
      await rename(join(auditDir,scratch+'.json'),file);
    }finally{await unlink(join(auditDir,scratch+'.json')).catch(e=>{if(e.code!=='ENOENT')throw e;});}
    return Date.now()<expires;
  }
  async function startLargeJob(tenant,id,input,expires){
    if(running.has(tenant))throw error(409,'another_batch_is_running');
    if(!Array.isArray(input)||input.length<1||input.length>30)throw error(400,'invalid_selection');
    const a=await account();if(a.status!=='active')throw error(409,'account_not_active');
    let last=0;
    const prepared=input.map(entry=>{
      const n=entry?.row;
      if(!Number.isInteger(n)||n<=last||n>30||!entry?.payload)throw error(400,'invalid_selection');
      last=n;const {draft,grant}=verifyExecution(a,entry.payload,true);
      if(!grant)throw error(403,'batch_owner_proof_required');
      return {row:n,draft,grant};
    });
    const debugKey='batch-job-'+tenant+'-'+id;
    const claim='batch-claim-'+tenant+'-'+id;
    try{
      await stat(join(auditDir,'chat-invitation-'+hash(a.sid).toString('hex')+'.json'));
      throw error(409,'account_hold_requires_reconciliation');
    }catch(e){if(e.code!=='ENOENT')throw e;}
    // Reserve the whole approved selection before dispatch. The receipt contains only row
    // numbers and hashes; no plaintext or provider credentials are stored on disk.
    if(running.has(tenant))throw error(409,'another_batch_is_running');
    running.set(tenant,id);
    try{
      await auditFile(auditDir,claim,{state:'reserved',channel:'reviewed_job',at:new Date().toISOString(),rows:prepared.map(r=>r.row),digest:hash(JSON.stringify(prepared.map(r=>[r.row,r.grant.id]))).toString('hex')});
    }catch(e){running.delete(tenant);throw e;}
    // The run belongs to the service, not the Web request. On restart it is never replayed.
    // Read-only status can still see durable, per-action receipts already written.
    (async()=>{
      let stop=false;
      for(let start=0;start<prepared.length;start+=5){
        for(const row of prepared.slice(start,start+5)){
          if(stop||Date.now()>=expires){stop=true;continue;}
          const rowFile=debugKey+'-row-'+row.row;
          try{
            if(row.draft.kind==='invitation'&&!await reserveInvitationWindow(tenant,Math.min(expires,row.grant.expires_at))){stop=true;continue;}
            if(Date.now()>=Math.min(expires,row.grant.expires_at)){stop=true;continue;}
            await auditFile(auditDir,rowFile+'-start',{at:new Date().toISOString()});
            const result=await sendPilot(a,row.draft,row.grant);
            const body=result.body;
            const state=body.sent===true?'provider_confirmed':'uncertain';
            await auditFile(auditDir,rowFile,{state,client_reference:body.client_reference,sent_at:body.sent_at,...(result.httpStatus===429?{error:"provider_rate_limited"}:{})});
            if(state!=='provider_confirmed')stop=true;
          }catch(e){
            // A known HTTP precondition rejection occurred before provider dispatch.
            const state=e?.status>=400&&e?.status<500?'blocked':'uncertain';
            await auditFile(auditDir,rowFile,{state,error:e?.code??'dispatch_not_verified'}).catch(()=>{});
            stop=true;
          }
        }
      }
      await auditFile(auditDir,debugKey+'-finished',{at:new Date().toISOString()});
    })().catch(()=>{}).finally(()=>running.delete(tenant));
    return {queued:true};
  }
  async function jobStatus(tenant,id){
    const claim='batch-claim-'+tenant+'-'+id, key='batch-job-'+tenant+'-'+id;
    const get=async name=>{try{return JSON.parse(await readFile(join(auditDir,name+'.json'),'utf8'));}
      catch(e){if(e.code==='ENOENT')return null;throw e;}};
    const job=await get(claim);
    if(!job||!Array.isArray(job.rows))throw error(404,'batch_job_not_found');
    const done=Boolean(await get(key+'-finished')),active=!done&&running.get(tenant)===id;
    const rows=await Promise.all(job.rows.map(async row=>{
      const r=await get(key+'-row-'+row);
      if(r)return {row,...r};
      const started=await get(key+'-row-'+row+'-start');
      return {row,state:started?(active?'executing':'uncertain'):'pending'};
    }));
    return {status:done?'batch_finished':active?'batch_running':'batch_interrupted',rows};
  }
  // Only the authenticated Bridge can store opaque, owner-sealed data on the existing volume.
  const batchFiles = /^batch-([a-f0-9]{24})-([0-9]{13})-([a-f0-9-]{36})\.json$/;
  async function batchStorage(req) {
    if(!accountSid || !isAbsolute(auditDir) || !/^[a-f0-9]{64}$/.test(approvalKey) || approvalKey===token)
      throw error(503,'batch_storage_unavailable');
    const b=await jsonBody(req,1260000), {op,id,expires,opaque,digest,channel}=b;
    const now=Date.now(), stamp=Number(req.headers['x-tp-batch-time']);
    const auth=createHmac('sha256',approvalKey).update('batch-store-v1:'+JSON.stringify([stamp,b])).digest('hex');
    if(!Number.isSafeInteger(stamp)||Math.abs(stamp-now)>60_000||
      !timingSafeEqual(hash(auth),hash(String(req.headers['x-tp-batch-proof']||''))))
      throw error(403,'bridge_only');
    const tenant=hash(accountSid).toString('hex').slice(0,24);
    if(op==='preview')return previewGroup(b.actions);
    const contents=await readdir(auditDir,{withFileTypes:true});
    const oldResults=contents.filter(n=>n.isFile()&&n.name.startsWith('batch-result-'+tenant+'-'));
    for(const row of oldResults){
      const path=join(auditDir,row.name);
      try{if((await stat(path)).mtimeMs<now-7*86400000)await unlink(path);}
      catch(e){if(e.code!=='ENOENT')throw e;}
    }
    const names=contents.map(x=>x.name).filter(n=>batchFiles.exec(n)?.[1]===tenant);
    const valid=[];
    for(const name of names){
      const [, , until, key]=batchFiles.exec(name);
      if(Number(until)+86400000>now)valid.push([name,Number(until),key]);
      else await unlink(join(auditDir,name)).catch(e=>{if(e.code!=='ENOENT')throw e;});
    }
    const withState=async ([name,until,key])=>{
      const row=JSON.parse(await readFile(join(auditDir,name),'utf8'));
      let receipt=null, result=null;
      try{receipt=JSON.parse(await readFile(join(auditDir,'batch-claim-'+tenant+'-'+key+'.json'),'utf8'));}
      catch(e){if(e.code!=='ENOENT')throw e;}
      if(receipt)try{result=JSON.parse(await readFile(join(auditDir,'batch-result-'+tenant+'-'+key+'.json'),'utf8')).opaque;}
      catch(e){if(e.code!=='ENOENT')throw e;}
      return {id:key,expires:until,opaque:row.opaque,state:receipt?'claimed':'review',job:receipt?.channel==='reviewed_job',...(result?{receipt:result}:{})};
    };
    if(op==='list'){
      const records=valid.filter(x=>x[1]>now).sort((x,y)=>y[1]-x[1]).slice(0,20);
      if(b.compact!==true)return {batches:await Promise.all(records.map(withState))};
      const summaries=[];
      for(const item of valid.sort((x,y)=>y[1]-x[1])){
        if(summaries.length===20)break;
        const [name,until,key]=item;
        // Read small claim metadata only; listing never loads large encrypted payloads.
        let claim=null;
        try{claim=JSON.parse(await readFile(join(auditDir,'batch-claim-'+tenant+'-'+key+'.json'),'utf8'));}
        catch(e){if(e.code!=='ENOENT')throw e;}
        if((!claim&&until<=now)||claim?.state==='superseded')continue;
        summaries.push({id:key,expires:until,state:claim?'claimed':'review',has_result:claim?.channel==='reviewed_job'});
      }
      return {batches:summaries};
    }
    if(typeof id!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))throw error(400,'invalid_batch_reference');
    const resultKey='batch-result-'+tenant+'-'+id;
    if(op==='job_status')return jobStatus(tenant,id);
    if(op==='recover_once'){
      const job=await jobStatus(tenant,id);
      if(job.status!=='batch_finished'||!job.rows.some(r=>r.state==='pending'))throw error(409,'no_recoverable_rows');
      await auditFile(auditDir,'batch-recovery-'+tenant+'-'+id,{at:new Date().toISOString()});
      return {reserved:true};
    }
    if(op==='supersede'){
      if(!valid.some(row=>row[2]===id&&row[1]>now))throw error(404,'batch_reference_not_found');
      await auditFile(auditDir,'batch-claim-'+tenant+'-'+id,{state:'superseded',at:new Date().toISOString()});
      return {superseded:true};
    }
    if(op==='get'){
      const record=valid.find(x=>x[2]===id);
      if(!record)throw error(404,'batch_reference_not_found');
      return withState(record);
    }
    if(op==='result'){
      let row;try{row=JSON.parse(await readFile(join(auditDir,resultKey+'.json'),'utf8'));}
      catch(e){if(e.code==='ENOENT')throw error(404,'batch_reference_not_found');throw e;}
      if(row.expires<=now){await unlink(join(auditDir,resultKey+'.json')).catch(()=>{});throw error(404,'batch_reference_not_found');}
      return {receipt:row.opaque};
    }
    if(!Number.isSafeInteger(expires)||(op==='complete'?expires+300000<=now:expires<=now)||expires>now+9*60_000)
       throw error(400,'invalid_batch_reference');
    const name='batch-'+tenant+'-'+expires+'-'+id+'.json';
    if(op==='put'){
      if(valid.filter(x=>x[1]>now).length>=20)throw error(429,'too_many_active_batches');
      if(typeof opaque!=='string'||opaque.length>1200000||!/^tpbq1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{20,}$/.test(opaque))
        throw error(400,'invalid_envelope');
      const tmp=join(auditDir,'batch-tmp-'+randomUUID());
      try{
        const file=await open(tmp,'wx',0o600);
        try{await file.writeFile(JSON.stringify({opaque}));await file.sync();}finally{await file.close();}
        await link(tmp,join(auditDir,name));
      }finally{await unlink(tmp).catch(e=>{if(e.code!=='ENOENT')throw e;});}
      return {stored:true};
    }
    const entry=valid.find(x=>x[0]===name);
    if(!entry)throw error(404,'batch_reference_not_found');
    if(op==='start_job')return startLargeJob(tenant,id,b.selection,expires);
    if(op==='complete'){
      if(typeof opaque!=='string'||!/^tpbo1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{20,23000}$/.test(opaque))throw error(400,'invalid_envelope');
      await stat(join(auditDir,'batch-claim-'+tenant+'-'+id+'.json'));
      await auditFile(auditDir,resultKey,{expires:now+7*86400000,opaque});
      return {stored:true};
    }
    if(op==='claim'){
      if(!['site','chatgpt'].includes(channel)||typeof digest!=='string'||!/^[a-f0-9]{64}$/.test(digest))throw error(400,'invalid_selection');
      await auditFile(auditDir,'batch-claim-'+tenant+'-'+id,{state:'reserved',digest,channel,at:new Date().toISOString()});
      return {claimed:true};
    }
    throw error(400,'invalid_batch_operation');
  }
  function send(res, status, body) {
    res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'});
    res.end(JSON.stringify(body));
  }
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, {service:'tres-pilares-connect', version:'0.5.2', mode:'individual_pilot', audit_ready:Boolean(auditDir)});
      if (!token || token.length < 32 || !gtmKey) throw error(503, 'configuration_required');
      const actual = req.headers.authorization || '';
      if (!timingSafeEqual(hash(actual), hash('Bearer ' + token))) throw error(401, 'unauthorized');
      if(req.method==='POST' && url.pathname==='/v1/outreach/batches') return send(res,200,await batchStorage(req));
      if (req.method === 'POST' && url.pathname === '/v1/messages/refresh-by-reference') {
        if (!accountSid) throw error(503,'account_sid_configuration_required');
        const b=await jsonBody(req);
        const a=await account();
        return send(res,200,await refreshByReference(a,b.client_reference));
      }
      if(req.method==='GET'&&url.pathname==='/v1/outreach/status'){
        const ref=url.searchParams.get('client_reference');
        if(!ref||!/^tp-[a-f0-9]{64}$/.test(ref)) throw error(400,'invalid_client_reference');
        if(!accountSid||!isAbsolute(auditDir))throw error(503,'durable_audit_storage_required');
        const a=await account();
        let record;try{record=JSON.parse(await readFile(join(auditDir,'result-'+ref+'.json'),'utf8'));}
        catch(e){if(e.code==='ENOENT')throw error(404,'audit_reference_not_found');throw error(503,'audit_storage_unavailable');}
        if(record.reference!==ref||record.account_hash!==hash(a.sid).toString('hex'))throw error(404,'audit_reference_not_found');
        return send(res,200,pick(record,['reference','status','sent','at','provider_sent_at']));
      }
      if(req.method==='POST'&&url.pathname==='/v1/outreach/resolve'){
        if(!accountSid)throw error(503,'account_sid_configuration_required');
        const b=await jsonBody(req);
        if(Object.keys(b).some(k=>!['conversation_sid','profile_url','member_id','profile_id','first_message'].includes(k)))throw error(400,'invalid_identity_fields');
        if(b.first_message!==undefined&&(b.first_message!==true||b.conversation_sid!==undefined||b.profile_id!==undefined))throw error(400,'invalid_identity_fields');
        const a=await account();
        return send(res,200,b.first_message===true?await resolveFirstConnection(a,b):await resolveRecipient(a,b));
      }
      if (req.method === 'POST' && ['/v1/outreach/preview','/v1/outreach/approve','/v1/outreach/execute'].includes(url.pathname)) {
        if (!accountSid) throw error(503, 'account_sid_configuration_required');
        const b = await jsonBody(req);
        const a = await account();
        if (a.status !== 'active') throw error(409, 'account_not_active');
        if (url.pathname.endsWith('/preview')) {
          return send(res,200,await previewOne(a,b));
        }
        const {draft,grant}=verifyExecution(a,b,url.pathname.endsWith('/execute'));
        if(url.pathname.endsWith('/execute')){
          const result=await sendPilot(a,draft,grant);
          return send(res,result.httpStatus,result.body);
        }
        if (draft.member_id && draft.kind === 'invitation') {
          const check = await checkMember(a, draft.member_id);
          if (check.stored_connection || check.stored_pending_invitation) throw error(409, 'duplicate_in_stored_data');
        }
        return send(res, 200, {status:'reviewed_manual_send_required', draft, sent:false, outbound_enabled:false, note:'Review is not proof of sending; verify on LinkedIn before updating CRM.'});
      }
      if (req.method !== 'GET') throw error(405, 'outbound_disabled');
      if (!['/v1/account','/v1/connections','/v1/conversations','/v1/messages','/v1/invitations/pending','/v1/outreach/member-check'].includes(url.pathname)) throw error(404, 'not_found');
      const a = await account();
      if (url.pathname === '/v1/account') return send(res, 200, {account:a});
      if (!accountSid) throw error(503, 'account_sid_configuration_required');
      if (url.pathname === '/v1/invitations/pending') {
        const member = url.searchParams.get('member_id');
        if (member !== null && !/^\d{1,25}$/.test(member)) throw error(400, 'invalid_member_id');
        return send(res, 200, await pendingInvitations(a, member));
      }
      if (url.pathname === '/v1/outreach/member-check') {
        const member = url.searchParams.get('member_id');
        if (!member || !/^\d{1,25}$/.test(member)) throw error(400, 'invalid_member_id');
        return send(res, 200, await checkMember(a, member));
      }
      if (url.pathname === '/v1/connections') return send(res, 200, await list('linkedin-connections', a, 'connected_at', ['sid','linkedin_account_sid','full_name','first_name','last_name','headline','linkedin_url','profile_url','public_identifier','ln_member_id','connected_at','created_at']));
      if (url.pathname === '/v1/conversations') return send(res, 200, await list('linkedin-conversations', a, 'last_activity_at', ['sid','linkedin_account_sid','messenger_type','subject','title','participant_name','participants','last_activity_at','last_stored_message_at','last_message_sync_at','last_message','unread_count'], {messenger_type:{eq:'linkedin'}}));
      const sid = url.searchParams.get('conversation_sid');
      if (!validSid(sid, 'ln_cv_')) throw error(400, 'invalid_conversation_sid');
      return send(res, 200, await list('linkedin-messages', a, 'sent_at', ['sid','linkedin_account_sid','linkedin_conversation_sid','type','linkedin_type','sent_at','text','body','message','content','is_deleted','automation'], {linkedin_conversation_sid:{eq:sid}}));
    } catch (e) { return send(res, e.status || 500, {error: e.code || 'internal_error'}); }
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const recovered=await archiveReconciledHold(process.env.CONNECT_AUDIT_DIR??'',process.env.GTM_ACCOUNT_SID??'',reviewedIncident)
    .catch(()=> 'failed_closed');
  if(recovered!=='not_applicable')console.info('reviewed_invitation_hold:',recovered);
  createApp().listen(Number(process.env.PORT || 8080), '0.0.0.0');
}


