import http from 'node:http';
import { timingSafeEqual, createHash, createHmac, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const BASE = 'https://app.gtm-api.com/linkedin/v4';
const hash = s => createHash('sha256').update(s).digest();
const error = (status, code) => Object.assign(new Error(code), {status, code});
const pick = (o, fields) => Object.fromEntries(fields.filter(k => o?.[k] !== undefined).map(k => [k, o[k]]));
const validSid = (s, prefix) => typeof s === 'string' && s.startsWith(prefix) && /^[a-zA-Z0-9_-]{6,100}$/.test(s);

export function createApp({env = process.env, request = fetch} = {}) {
  const token = env.CONNECT_API_TOKEN || '';
  const gtmKey = env.GTM_API_KEY || '';
  const accountSid = env.GTM_ACCOUNT_SID || '';
  // Drafts are signed, short-lived and stateless. No outbound LinkedIn action exists.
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
    const text = b.text;
    if (typeof text !== 'string' || text !== text.trim() || !text || [...text].length > (b.kind === 'invitation' ? 200 : 2000) || /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(text))
      throw error(400, 'invalid_text');
    const member_id = b.member_id === undefined ? null : b.member_id;
    if (member_id !== null && (typeof member_id !== 'string' || !/^\d{1,25}$/.test(member_id))) throw error(400, 'invalid_member_id');
    return {kind:b.kind, profile_url, text, member_id};
  }
  async function search(entity, body) {
    let res, result;
    try {
      res = await request(BASE + '/api/' + entity + '/search', {
        method: 'POST',
        headers: {Authorization: 'Bearer ' + gtmKey, 'Content-Type': 'application/json', Accept: 'application/json'},
        body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(15000)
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
  async function pendingInvitations(a, memberId) {
    const filter = {removal_kind:{is_null:true}, ...(memberId ? {ln_member_id:{eq:memberId}} : {})};
    return list('linkedin-connection-requests', a, 'sent_at', ['sid','linkedin_account_sid','ln_member_id','ln_id','nickname','sent_at','last_check_at','removal_kind'], filter);
  }
  async function checkMember(a, memberId) {
    const [connections, pending] = await Promise.all([
      list('linkedin-connections', a, 'connected_at', ['ln_member_id','connected_at'], {ln_member_id:{eq:memberId}}),
      pendingInvitations(a, memberId)
    ]);
    return {stored_connection:connections.items.length > 0, stored_pending_invitation:pending.items.length > 0, source:'gtm_stored_copy', live_check_required:true};
  }
  function send(res, status, body) {
    res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'});
    res.end(JSON.stringify(body));
  }
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, {service:'tres-pilares-connect', version:'0.2.1', mode:'read_and_prepare'});
      if (!token || token.length < 32 || !gtmKey) throw error(503, 'configuration_required');
      const actual = req.headers.authorization || '';
      if (!timingSafeEqual(hash(actual), hash('Bearer ' + token))) throw error(401, 'unauthorized');
      if (req.method === 'POST' && ['/v1/outreach/preview','/v1/outreach/approve'].includes(url.pathname)) {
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
          return send(res, 200, {status:'preview_only', draft, approval_token:payload+'.'+sign(payload), recent_connection_match:known, duplicate_check:member_check?'stored_member_lookup':'partial_recent_five_only', member_check, required_checks:['verify_current_connection_and_pending_invitation_in_linkedin','review_recipient_and_exact_text','confirm_platform_permission_before_any_automated_send'], outbound_enabled:false});
        }
        if (b.approve !== true || b.confirmed_manual_duplicate_check !== true || typeof b.approval_token !== 'string' || b.approval_token.length > 7000)
          throw error(400, 'explicit_review_required');
        const parts = b.approval_token.split('.');
        if (parts.length !== 2 || !timingSafeEqual(hash(parts[1]),hash(sign(parts[0])))) throw error(400, 'invalid_approval_token');
        let packet; try { packet=JSON.parse(Buffer.from(parts[0],'base64url').toString('utf8')); } catch { throw error(400,'invalid_approval_token'); }
        if (packet.account_sid !== a.sid || !Number.isFinite(packet.expires_at) || packet.expires_at <= Date.now()) throw error(409, 'approval_expired_or_wrong_account');
        const draft = validateDraft({...packet.draft, member_id:packet.draft.member_id ?? undefined});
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
