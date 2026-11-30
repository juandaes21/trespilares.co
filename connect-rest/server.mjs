import http from 'node:http';
import { timingSafeEqual, createHash } from 'node:crypto';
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
    if (extraFilter.linkedin_conversation_sid && rows.some(r => r.linkedin_conversation_sid !== extraFilter.linkedin_conversation_sid.eq))
      throw error(502, 'unverified_conversation_scope');
    return {account_sid: a.sid, source: 'gtm_stored_copy', fetched_at: new Date().toISOString(), sort: sortField, items: rows.slice(0,5).map(r => pick(r, fields))};
  }
  function send(res, status, body) {
    res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'});
    res.end(JSON.stringify(body));
  }
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, {service:'tres-pilares-connect', version:'0.1.0', mode:'read_only'});
      if (!token || token.length < 32 || !gtmKey) throw error(503, 'configuration_required');
      const actual = req.headers.authorization || '';
      if (!timingSafeEqual(hash(actual), hash('Bearer ' + token))) throw error(401, 'unauthorized');
      if (req.method !== 'GET') throw error(405, 'read_only');
      if (!['/v1/account','/v1/connections','/v1/conversations','/v1/messages'].includes(url.pathname)) throw error(404, 'not_found');
      const a = await account();
      if (url.pathname === '/v1/account') return send(res, 200, {account:a});
      if (!accountSid) throw error(503, 'account_sid_configuration_required');
      if (url.pathname === '/v1/connections') return send(res, 200, await list('linkedin-connections', a, 'connected_at', ['sid','linkedin_account_sid','full_name','first_name','last_name','headline','linkedin_url','profile_url','public_identifier','ln_member_id','connected_at','created_at']));
      if (url.pathname === '/v1/conversations') return send(res, 200, await list('linkedin-conversations', a, 'last_activity_at', ['sid','linkedin_account_sid','messenger_type','subject','title','participant_name','participants','last_activity_at','last_stored_message_at','last_message_sync_at','last_message','unread_count'], {messenger_type:{eq:'linkedin'}}));
      const sid = url.searchParams.get('conversation_sid');
      if (!validSid(sid, 'ln_cv_')) throw error(400, 'invalid_conversation_sid');
      return send(res, 200, await list('linkedin-messages', a, 'sent_at', ['sid','linkedin_account_sid','linkedin_conversation_sid','type','linkedin_type','sent_at','text','body','message','content','is_deleted','automation'], {linkedin_conversation_sid:{eq:sid}}));
    } catch (e) { return send(res, e.status || 500, {error: e.code || 'internal_error'}); }
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) createApp().listen(Number(process.env.PORT || 8080), '0.0.0.0');
