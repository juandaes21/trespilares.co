import http from 'node:http';
import { timingSafeEqual, createHash, createHmac, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { open, stat } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';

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
async function reserveAudit(dir,a,draft,ref) {
  if(!dir || !isAbsolute(dir)) throw error(503,'durable_audit_storage_required');
  try { if(!(await stat(dir)).isDirectory()) throw Error(); }
  catch { throw error(503,'audit_storage_unavailable'); }
  const content=draft.kind==='invitation'?'invitation':draft.text;
  const identities=['url:'+draft.profile_url.toLowerCase(),...(draft.member_id?['member:'+draft.member_id]:[])];
  const keys=identities.map(identity=>hash(JSON.stringify([a.sid,draft.kind,identity,content])).toString('hex'));
  // Exclusive creation prevents duplicate sends across processes and restarts.
  // A partially reserved action is deliberately blocked until human reconciliation.
  for(const key of keys) await auditFile(dir,'attempt-'+key,{state:'reserved',reference:ref,kind:draft.kind,at:new Date().toISOString()});
  return async result=>{
    try {
      await auditFile(dir,'result-'+ref,{reference:ref,status:result.body.status,sent:result.body.sent,at:new Date().toISOString(),provider_sent_at:result.body.sent_at??null});
      return result;
    } catch {
      // The reservation remains durable; do not send again if result logging fails.
      return {httpStatus:503,body:{status:'outcome_requires_audit_reconciliation',sent:null,client_reference:ref,manual_reconciliation_required:true}};
    }
  };
}
const validSid = (s, prefix) => typeof s === 'string' && s.startsWith(prefix) && /^[a-zA-Z0-9_-]{6,100}$/.test(s);

export function createApp({env = process.env, request = fetch} = {}) {
  const token = env.CONNECT_API_TOKEN || '';
  const gtmKey = env.GTM_API_KEY || '';
  const accountSid = env.GTM_ACCOUNT_SID || '';
  // One manually reviewed pilot action, pinned to an exact draft by its fingerprint.
  // No scheduling, bulk sends, or automatic retries. Provider limits remain in force.
  const pilotFingerprint = env.CONNECT_PILOT_FINGERPRINT || '';
  const auditDir = env.CONNECT_AUDIT_DIR || '';
  const outboundEnabled = env.CONNECT_ENABLE_OUTBOUND === 'true' && /^[a-f0-9]{64}$/.test(pilotFingerprint);
  const draftFingerprint = (a,draft) => hash(JSON.stringify({account_sid:a.sid,draft})).toString('hex');
  let pilotAttempted = false;
  const pilotRef = (a,draft) => 'tp-' + hash(JSON.stringify([a.sid,draft.kind,draft.member_id ?? draft.profile_url.toLowerCase(),draft.kind==='message'?draft.text:'invitation'])).toString('hex');
  // Draft approvals bind the exact recipient and text and expire after ten minutes.
  const sign = payload => createHmac('sha256', token).update('outreach-v1:' + payload).digest('base64url');
  async function jsonBody(req) {
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw error(415, 'json_required');
    let size = 0, chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 8192) throw error(413, 'body_too_large');
      chunks.push(chunk);
    }
    try { const b = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (!b || Array.isArray(b) || typeof b !== 'object') throw Error(); return b; }
    catch { throw error(400, 'invalid_json'); }
  }
  function validateDraft(b) {
    if (!['invitation','message'].includes(b.kind)) throw error(400, 'invalid_kind');
    if (typeof b.profile_url !== 'string' || b.profile_url.length > 300) throw error(400, 'invalid_profile_url');
    let u; try { u = new URL(b.profile_url); } catch { throw error(400, 'invalid_profile_url'); }
    if (u.protocol !== 'https:' || !['www.linkedin.com','linkedin.com'].includes(u.hostname) || u.username || u.password || u.port || !/^\/in\/[a-zA-Z0-9_%.-]+\/?$/.test(u.pathname))
      throw error(400, 'invalid_profile_url');
    const profile_url = 'https://www.linkedin.com' + u.pathname.replace(/\/$/, '');
    const text = b.kind==='invitation' && b.text===undefined ? '' : b.text;
    if (typeof text !== 'string' || text !== text.trim() || (!text && b.kind!=='invitation') || [...text].length > (b.kind === 'invitation' ? 200 : 2000) || /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(text))
      throw error(400, 'invalid_text');
    const member_id = b.member_id === undefined ? null : b.member_id;
    if (member_id !== null && (typeof member_id !== 'string' || !/^\d{1,25}$/.test(member_id))) throw error(400, 'invalid_member_id');
    const profile_id = b.profile_id;
    if (profile_id !== undefined && (typeof profile_id !== 'string' || !/^[a-zA-Z0-9_-]{8,200}$/.test(profile_id))) throw error(400,'invalid_profile_id');
    return {kind:b.kind, profile_url, text, member_id, ...(profile_id!==undefined?{profile_id}:{})};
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
  // Query a bounded list of exact profile nicknames in the owning account's stored copy.
  // Do not fetch LinkedIn profile URLs or refresh, send, or return unrelated rows.
  const profileNickname = (value, isUrl) => {
    if (typeof value !== 'string' || value.length > 300) return null;
    let raw = value;
    if (isUrl) {
      let url;
      try { url = new URL(value); } catch { return null; }
      if (url.protocol !== 'https:' || !/^(?:(?:www|[a-z]{2})\.)?linkedin\.com$/.test(url.hostname)
          || url.username || url.password || url.port) return null;
      const match = url.pathname.match(/^\/in\/([^/]+)(?:\/[a-z]{2})?\/?$/i);
      if (!match) return null;
      raw = match[1];
    }
    let key;
    try { key = decodeURIComponent(raw).normalize('NFC').toLowerCase(); } catch { return null; }
    return /^[\p{L}\p{M}\p{N}._-]{1,140}$/u.test(key) && key !== '.' && key !== '..' ? key : null;
  };
  const canonicalProfile = key => 'https://www.linkedin.com/in/' + encodeURIComponent(key);
  async function lookupConnections(a, input) {
    const aliases = [...new Set(input.flatMap(key => [key, encodeURIComponent(key), encodeURIComponent(key).replace(/%[0-9A-F]{2}/g, m=>m.toLowerCase())]))];
    const result = await search('linkedin-connections', {
      filter: {linkedin_account_sid:{eq:a.sid}, nickname:{in:aliases}, deleted_at:{is_null:true}},
      page_size:200,
    });
    const found = new Map();
    const keys = new Set(input);
    for (const entry of result.items) {
      const row = entry?.item;
      if (!row || row.linkedin_account_sid !== a.sid) throw error(502,'unverified_row_account_scope');
      if (row.deleted_at != null || row.removal_kind != null) throw error(502,'unverified_live_connection_scope');
      const key = profileNickname(row.nickname, false);
      if (!key || !keys.has(key)) throw error(502,'unverified_profile_scope');
      const matches = found.get(key) ?? [];
      matches.push(row);
      found.set(key,matches);
    }
    const complete = result.pagination?.has_more === false && !result.pagination.next_cursor;
    const iso = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)
      && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
    return {account_sid:a.sid,source:'gtm_stored_copy',checked_at:new Date().toISOString(),complete,
      results:input.map(key => {
        const rows = found.get(key) ?? [];
        const state = rows.length > 1 ? 'ambiguous' : rows.length === 1 && complete ? 'connected' : 'unknown';
        return {profile_url:canonicalProfile(key),state,connected_at:state==='connected'?iso(rows[0].connected_at):null};
      })};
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
  async function sendPilot(a,draft) {
    if (!outboundEnabled) throw error(403,'pilot_not_enabled');
    if (draftFingerprint(a,draft)!==pilotFingerprint) throw error(403,'pilot_draft_not_authorized');
    // Invitations may use the exact approved public profile URL. The explicit manual duplicate check is mandatory; the stored member check applies when an ID is available.
    if (draft.member_id) {
      const check=await checkMember(a,draft.member_id);
      if (draft.kind==='invitation' && (check.stored_connection || check.stored_pending_invitation)) throw error(409,'duplicate_in_stored_data');
      if (draft.kind==='message' && !check.stored_connection) throw error(409,'existing_connection_required');
    }
    // When only the verified profile URL is supplied, GTM resolves it and enforces
    // its documented first-degree connection guard. No InMail or fallback send.
    if (pilotAttempted) throw error(409,'pilot_attempt_already_made_check_linkedin');
    // Set synchronously before the first external send, including on uncertain outcomes.
    pilotAttempted=true;
    const client_reference=pilotRef(a,draft);
    const finish=await reserveAudit(auditDir,a,draft,client_reference);
    const entity=draft.kind==='invitation'?'linkedin-connection-requests':'linkedin-messages';
    const payload=draft.kind==='invitation'
      ? {linkedin_account_sid:a.sid,...(draft.profile_id && draft.member_id ? {profile_id:draft.profile_id} : {public_identifier:draft.profile_url}),...(draft.text ? {note:draft.text} : {}),client_reference}
      : {linkedin_account_sid:a.sid,...(draft.member_id ? {ln_member_id:draft.member_id} : {public_identifier:draft.profile_url}),text:draft.text,client_reference};
    let response,result;
    try {
      response=await request(BASE+'/api/'+entity+'/send',{
        method:'POST', headers:{Authorization:'Bearer '+gtmKey,'Content-Type':'application/json',Accept:'application/json'},
        body:JSON.stringify(payload),redirect:'error',signal:AbortSignal.timeout(30000)
      });
      result=await response.json();
    } catch { return finish({httpStatus:502,body:{status:'outcome_unknown',sent:null,client_reference,manual_reconciliation_required:true}}); }
    const row=result?.item;
    if (response.ok && result?.success===true && result.operation==='action' && row?.linkedin_account_sid===a.sid && typeof row.sid==='string' && row.sid.length>0 && (draft.member_id ? String(row.ln_member_id)===draft.member_id : typeof row.ln_member_id==='string' && /^\d+$/.test(row.ln_member_id) && (draft.kind==='invitation' ? (draft.text ? row.note===draft.text : row.note==null || row.note==='') : row.text===draft.text && validSid(row.linkedin_conversation_sid,'ln_cv_'))) && row.client_reference===client_reference && typeof row.sent_at==='string' && Number.isFinite(Date.parse(row.sent_at))) {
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
  function send(res, status, body) {
    res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'});
    res.end(JSON.stringify(body));
  }
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, {service:'tres-pilares-connect', version:'0.3.7', mode:'individual_pilot', audit_ready:Boolean(auditDir)});
      if (!token || token.length < 32 || !gtmKey) throw error(503, 'configuration_required');
      const actual = req.headers.authorization || '';
      if (!timingSafeEqual(hash(actual), hash('Bearer ' + token))) throw error(401, 'unauthorized');
      if (req.method === 'POST' && url.pathname === '/v1/connections/lookup') {
        if (!accountSid) throw error(503,'account_sid_configuration_required');
        const b=await jsonBody(req);
        if (Object.keys(b).some(k=>k!=='profile_urls') || !Array.isArray(b.profile_urls)
            || b.profile_urls.length<1 || b.profile_urls.length>25) throw error(400,'invalid_profile_urls');
        const keys=b.profile_urls.map(value=>profileNickname(value,true));
        if (keys.some(key=>!key) || new Set(keys).size!==keys.length) throw error(400,'invalid_profile_urls');
        const a=await account();
        if (a.status!=='active') throw error(409,'account_not_active');
        return send(res,200,await lookupConnections(a,keys));
      }
      if (req.method === 'POST' && url.pathname === '/v1/messages/refresh-by-reference') {
        if (!accountSid) throw error(503,'account_sid_configuration_required');
        const b=await jsonBody(req);
        const a=await account();
        return send(res,200,await refreshByReference(a,b.client_reference));
      }
      if (req.method === 'POST' && ['/v1/outreach/preview','/v1/outreach/approve','/v1/outreach/execute'].includes(url.pathname)) {
        if (!accountSid) throw error(503, 'account_sid_configuration_required');
        const b = await jsonBody(req);
        const a = await account();
        if (a.status !== 'active') throw error(409, 'account_not_active');
        if (url.pathname.endsWith('/preview')) {
          const draft = validateDraft(b);
          const recent = await list('linkedin-connections', a, 'connected_at', ['ln_member_id','linkedin_url','profile_url','public_identifier']);
          const normalized = draft.profile_url.toLowerCase();
          const known = recent.items.some(r => (draft.member_id && String(r.ln_member_id) === draft.member_id) ||
            [r.linkedin_url,r.profile_url].some(v => typeof v === 'string' && v.split(/[?#]/)[0].replace(/\/$/,'').replace('https://linkedin.com/','https://www.linkedin.com/').toLowerCase() === normalized));
          if (known && draft.kind === 'invitation') throw error(409, 'already_connected_in_recent_data');
          const member_check = draft.member_id ? await checkMember(a, draft.member_id) : null;
          if (draft.kind === 'invitation' && member_check?.stored_connection) throw error(409, 'already_connected_in_stored_data');
          if (draft.kind === 'invitation' && member_check?.stored_pending_invitation) throw error(409, 'pending_invitation_in_stored_data');
          const packet = {draft, account_sid:a.sid, nonce:randomUUID(), expires_at:Date.now()+10*60*1000};
          const payload = Buffer.from(JSON.stringify(packet)).toString('base64url');
          return send(res, 200, {status:'preview_only', draft, approval_token:payload+'.'+sign(payload), recent_connection_match:known, duplicate_check:member_check?'stored_member_lookup':'partial_recent_five_only', member_check, pilot_fingerprint:draftFingerprint(a,draft), pilot_eligible:true,connection_check:draft.kind==='message'&&!draft.member_id?'provider_first_degree_guard':'stored_member_lookup_if_available', required_checks:['verify_current_connection_and_pending_invitation_in_linkedin','review_recipient_and_exact_text','review_platform_terms_and_obtain_recipient_consent_for_pilot'], outbound_enabled:outboundEnabled&&draftFingerprint(a,draft)===pilotFingerprint});
        }
        if (b.approve !== true || b.confirmed_manual_duplicate_check !== true || typeof b.approval_token !== 'string' || b.approval_token.length > 7000)
          throw error(400, 'explicit_review_required');
        const parts = b.approval_token.split('.');
        if (parts.length !== 2 || !timingSafeEqual(hash(parts[1]),hash(sign(parts[0])))) throw error(400, 'invalid_approval_token');
        let packet; try { packet=JSON.parse(Buffer.from(parts[0],'base64url').toString('utf8')); } catch { throw error(400,'invalid_approval_token'); }
        if (packet.account_sid !== a.sid || !Number.isFinite(packet.expires_at) || packet.expires_at <= Date.now()) throw error(409, 'approval_expired_or_wrong_account');
        const draft = validateDraft({...packet.draft, member_id:packet.draft.member_id ?? undefined});
        if (url.pathname.endsWith('/execute')) {
          if (b.confirmed_recipient_consent!==true || b.confirmed_exact_recipient_and_text!==true) throw error(400,'pilot_explicit_consent_required');
          const result=await sendPilot(a,draft);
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
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) createApp().listen(Number(process.env.PORT || 8080), '0.0.0.0');
