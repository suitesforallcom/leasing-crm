/**
 * Aircall voicemail → HubSpot note (2026-11-29, approved by Tony: «Да, делай скрипт»).
 *
 * Aircall gives the voicemail MP3 through its API, but the voicemail transcript only with the
 * paid AI Assist add-on. This function closes the gap:
 *   1) every 5 minutes it lists Aircall inbound calls of the last LOOKBACK_H hours that have a
 *      voicemail and ended at least MIN_AGE_MIN minutes ago (so the HubSpot workflow
 *      "missed call from contact without open deal" has already created the deal);
 *   2) skips calls already handled (Firestore workspaces/default/meta/aircallVoicemailHubspot);
 *   3) finds the HubSpot contact by the caller number (last 10 digits,
 *      hs_searchable_calculated_phone_number / _mobile_number); no contact yet → retry next run;
 *   4) downloads the MP3 (signed URL, fresh on every list call), transcribes it with Google
 *      Speech-to-Text v1p1beta1 (phone_call model, en-US) using the function's own service
 *      account (metadata server token — no key, no new dependency);
 *   5) uploads the MP3 to HubSpot Files (PRIVATE, folder "/Aircall voicemails") and creates a
 *      note "[Auto] Aircall voicemail …" with the transcript and the file attached, associated
 *      with the contact(s) and their open deals (or the newest deal when none is open).
 * hubspot-deal-timing.js ignores notes that start with NOTE_MARKER, so "Time to first note"
 * still measures the leasing agent, not this robot.
 *
 * Auth: HUBSPOT_TOKEN (service key "SuitesForAll Pulse Integration"; needs files +
 * crm.objects.contacts.write for notes), AIRCALL_API_ID / AIRCALL_API_TOKEN (same secrets as
 * aircall-ingest.js). Logs counts only — no phone numbers, names or transcript text.
 *
 * Functions:
 *   aircallVoicemailToHubspot     — every 5 minutes
 *   aircallVoicemailToHubspotNow  — onCall, root admin only, {dryRun, hours}
 */

const {onSchedule} = require('firebase-functions/v2/scheduler');
const {onCall, HttpsError} = require('firebase-functions/v2/https');
const {defineSecret} = require('firebase-functions/params');
const logger = require('firebase-functions/logger');
const admin = require('firebase-admin');

const HUBSPOT_TOKEN = defineSecret('HUBSPOT_TOKEN');
const AIRCALL_API_ID = defineSecret('AIRCALL_API_ID');
const AIRCALL_API_TOKEN = defineSecret('AIRCALL_API_TOKEN');

const HUBSPOT_API = 'https://api.hubapi.com';
const AIRCALL_API = 'https://api.aircall.io/v1';
const SPEECH_API = 'https://speech.googleapis.com/v1p1beta1';
const ROOT_ADMINS = ['tony@al-en.com'];
const TZ = 'America/New_York';
const LOOKBACK_H = 6;
const MIN_AGE_MIN = 8;
const MAX_PER_RUN = 10;
const KEEP_DONE = 400;
const META_PATH = 'workspaces/default/meta/aircallVoicemailHubspot';
const NOTE_MARKER = '[Auto] Aircall voicemail';
const FILE_FOLDER = '/Aircall voicemails';

if (!admin.apps.length) admin.initializeApp();

const _sleep = ms => new Promise(r => setTimeout(r, ms));
const _esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]));
const _last10 = s => String(s || '').replace(/\D/g, '').slice(-10);

// ---------- Aircall ----------
async function _aircall(path) {
  const basic = Buffer.from(`${AIRCALL_API_ID.value()}:${AIRCALL_API_TOKEN.value()}`).toString('base64');
  const url = path.startsWith('http') ? path : AIRCALL_API + path;
  const res = await fetch(url, {headers: {Authorization: `Basic ${basic}`, Accept: 'application/json'}});
  if (!res.ok) throw new Error(`Aircall ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
  return res.json();
}

async function _voicemailCalls(hours) {
  const from = Math.floor(Date.now() / 1000) - hours * 3600;
  const out = [];
  let next = `/calls?from=${from}&order=desc&per_page=50`;
  for (let page = 0; next && page < 20; page++) {
    const r = await _aircall(next);
    for (const c of (r.calls || [])) if (c && c.voicemail && c.direction === 'inbound') out.push(c);
    next = r.meta && r.meta.next_page_link ? r.meta.next_page_link : null;
    if (next) await _sleep(250);
  }
  return out;
}

// ---------- HubSpot ----------
async function _hs(token, method, path, body) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(HUBSPOT_API + path, {
      method,
      headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 429 || res.status >= 500) { await _sleep(1500 * (attempt + 1)); continue; }
    const text = await res.text();
    if (!res.ok) throw new Error(`HubSpot ${method} ${path.split('?')[0]} ${res.status}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : {};
  }
  throw new Error(`HubSpot ${method} ${path.split('?')[0]}: retries exhausted`);
}

async function _findContacts(token, digits10) {
  if (digits10.length !== 10) return [];
  const r = await _hs(token, 'POST', '/crm/v3/objects/contacts/search', {
    filterGroups: [
      {filters: [{propertyName: 'hs_searchable_calculated_phone_number', operator: 'EQ', value: digits10}]},
      {filters: [{propertyName: 'hs_searchable_calculated_mobile_number', operator: 'EQ', value: digits10}]},
    ],
    properties: ['lastmodifieddate'],
    sorts: [{propertyName: 'lastmodifieddate', direction: 'DESCENDING'}],
    limit: 3,
  });
  return (r.results || []).map(x => String(x.id));
}

async function _dealsFor(token, contactIds) {
  const ids = new Set();
  for (const cid of contactIds) {
    const r = await _hs(token, 'GET', `/crm/v4/objects/contacts/${cid}/associations/deals?limit=100`);
    for (const x of (r.results || [])) ids.add(String(x.toObjectId));
  }
  if (!ids.size) return [];
  const r = await _hs(token, 'POST', '/crm/v3/objects/deals/batch/read', {inputs: [...ids].slice(0, 100).map(id => ({id})), properties: ['hs_is_closed', 'createdate']});
  const deals = (r.results || []).map(d => ({id: String(d.id), open: d.properties.hs_is_closed !== 'true', created: Date.parse(d.properties.createdate || d.createdAt || '') || 0}));
  const open = deals.filter(d => d.open).map(d => d.id);
  if (open.length) return open.slice(0, 5);
  deals.sort((a, b) => b.created - a.created);
  return deals.length ? [deals[0].id] : [];
}

async function _uploadFile(token, buf, name) {
  const form = new FormData();
  form.append('file', new Blob([buf], {type: 'audio/mpeg'}), name);
  form.append('folderPath', FILE_FOLDER);
  form.append('options', JSON.stringify({access: 'PRIVATE', overwrite: false, duplicateValidationStrategy: 'NONE', duplicateValidationScope: 'EXACT_FOLDER'}));
  const res = await fetch(HUBSPOT_API + '/files/v3/files', {method: 'POST', headers: {Authorization: `Bearer ${token}`}, body: form});
  const text = await res.text();
  if (!res.ok) throw new Error(`HubSpot file upload ${res.status}: ${text.slice(0, 300)}`);
  return String(JSON.parse(text).id);
}

// ---------- Speech-to-Text ----------
function _mp3Info(buf) {
  let i = 0;
  if (buf.length > 10 && buf.slice(0, 3).toString('latin1') === 'ID3') {
    const size = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
    i = 10 + size + ((buf[5] & 0x10) ? 10 : 0);
  }
  const end = Math.min(buf.length - 3, i + 65536);
  for (; i < end; i++) {
    if (buf[i] !== 0xFF || (buf[i + 1] & 0xE0) !== 0xE0) continue;
    const ver = (buf[i + 1] >> 3) & 3;     // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
    const layer = (buf[i + 1] >> 1) & 3;   // 1 = Layer III
    const br = (buf[i + 2] >> 4) & 15;
    const sr = (buf[i + 2] >> 2) & 3;
    if (ver === 1 || layer !== 1 || sr === 3 || br === 0 || br === 15) continue;
    const base = [44100, 48000, 32000][sr];
    return {rate: ver === 3 ? base : ver === 2 ? base / 2 : base / 4, channels: ((buf[i + 3] >> 6) & 3) === 3 ? 1 : 2};
  }
  return null;
}

async function _gcpToken() {
  const res = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {headers: {'Metadata-Flavor': 'Google'}});
  if (!res.ok) throw new Error(`metadata token ${res.status}`);
  return (await res.json()).access_token;
}

async function _transcribe(buf) {
  const info = _mp3Info(buf);
  if (!info) throw new Error('not an MP3 the parser understands');
  const token = await _gcpToken();
  const base = {encoding: 'MP3', sampleRateHertz: info.rate, audioChannelCount: info.channels, languageCode: 'en-US', enableAutomaticPunctuation: true};
  const configs = [{...base, model: 'phone_call', useEnhanced: true}, base];
  let lastErr;
  for (const config of configs) {
    const res = await fetch(`${SPEECH_API}/speech:longrunningrecognize`, {
      method: 'POST',
      headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
      body: JSON.stringify({config, audio: {content: buf.toString('base64')}}),
    });
    const text = await res.text();
    if (!res.ok) { lastErr = new Error(`Speech ${res.status}: ${text.slice(0, 300)}`); continue; }
    const op = JSON.parse(text);
    for (let k = 0; k < 40; k++) {
      await _sleep(3000);
      const p = await (await fetch(`${SPEECH_API}/operations/${op.name}`, {headers: {Authorization: `Bearer ${token}`}})).json();
      if (p.error) { lastErr = new Error(`Speech op: ${JSON.stringify(p.error).slice(0, 300)}`); break; }
      if (p.done) {
        const parts = ((p.response && p.response.results) || []).map(r => (r.alternatives && r.alternatives[0] && r.alternatives[0].transcript) || '').map(s => s.trim()).filter(Boolean);
        return parts.join(' ');
      }
    }
    if (!lastErr) lastErr = new Error('Speech operation timed out');
  }
  throw lastErr;
}

// ---------- Main ----------
function _noteBody(call, transcript, sttError) {
  const endMs = ((call.ended_at || (call.started_at + (call.duration || 0))) || call.started_at) * 1000;
  const when = new Date(call.started_at * 1000).toLocaleString('en-US', {timeZone: TZ, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'});
  const line = (call.number && call.number.name) || 'Aircall';
  const secs = Math.max(0, Math.round((endMs - call.started_at * 1000) / 1000));
  const said = transcript
    ? `<p><strong>Transcript:</strong> ${_esc(transcript)}</p>`
    : `<p><strong>Transcript:</strong> ${sttError ? 'not available (speech service error) — listen to the file.' : '(no speech recognized) — listen to the file.'}</p>`;
  return `<p><strong>${NOTE_MARKER}</strong> — ${_esc(line)}, ${_esc(when)} ET, call ${secs} s.</p>${said}`
    + `<p>The audio file is attached to this note.${call.asset ? ` Also in Aircall: <a href="${_esc(call.asset)}">open the call</a>.` : ''}</p>`;
}

async function _run({dryRun = false, hours = LOOKBACK_H} = {}) {
  const token = HUBSPOT_TOKEN.value();
  if (!token) throw new Error('HUBSPOT_TOKEN secret not bound');
  const metaRef = admin.firestore().doc(META_PATH);
  const meta = (await metaRef.get()).data() || {};
  const done = Object.assign({}, meta.done || {});
  const now = Date.now();
  const stats = {voicemails: 0, alreadyDone: 0, tooFresh: 0, noContact: 0, processed: 0, transcribed: 0, sttFailed: 0, failed: 0, dryRun};

  const calls = await _voicemailCalls(Math.max(1, Math.min(72, Number(hours) || LOOKBACK_H)));
  stats.voicemails = calls.length;
  for (const call of calls.sort((a, b) => a.started_at - b.started_at)) {
    if (stats.processed >= MAX_PER_RUN) break;
    const id = String(call.id);
    if (done[id]) { stats.alreadyDone++; continue; }
    const endMs = ((call.ended_at || (call.started_at + (call.duration || 0))) || call.started_at) * 1000;
    if (now - endMs < MIN_AGE_MIN * 60000) { stats.tooFresh++; continue; }
    try {
      const contacts = await _findContacts(token, _last10(call.raw_digits));
      if (!contacts.length) { stats.noContact++; continue; }
      if (dryRun) { stats.processed++; continue; }
      const audioRes = await fetch(call.voicemail);
      if (!audioRes.ok) throw new Error(`voicemail download ${audioRes.status}`);
      const buf = Buffer.from(await audioRes.arrayBuffer());
      let transcript = '', sttError = null;
      try { transcript = await _transcribe(buf); stats.transcribed++; } catch (e) { sttError = e; stats.sttFailed++; logger.warn(`[aircall-voicemail] speech: ${String(e.message || e).slice(0, 300)}`); }
      const fileId = await _uploadFile(token, buf, `voicemail-${new Date(call.started_at * 1000).toISOString().slice(0, 10)}-${id}.mp3`);
      const deals = await _dealsFor(token, contacts);
      const associations = [
        ...contacts.map(cid => ({to: {id: cid}, types: [{associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 202}]})),
        ...deals.map(did => ({to: {id: did}, types: [{associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 214}]})),
      ];
      const note = await _hs(token, 'POST', '/crm/v3/objects/notes', {
        properties: {hs_timestamp: new Date(endMs).toISOString(), hs_note_body: _noteBody(call, transcript, sttError), hs_attachment_ids: fileId},
        associations,
      });
      done[id] = now;
      stats.processed++;
      logger.info(`[aircall-voicemail] note ${note.id}: contacts ${contacts.length}, deals ${deals.length}, transcript ${transcript ? transcript.length + ' chars' : 'none'}`);
    } catch (e) {
      stats.failed++;
      logger.error(`[aircall-voicemail] call failed: ${String(e.message || e).slice(0, 400)}`);
    }
  }

  if (!dryRun) {
    const kept = Object.entries(done).sort((a, b) => b[1] - a[1]).slice(0, KEEP_DONE);
    await metaRef.set({done: Object.fromEntries(kept), lastRunAt: now, lastStats: stats}, {merge: false});
  }
  logger.info(`[aircall-voicemail] ${JSON.stringify(stats)}`);
  return stats;
}

exports.aircallVoicemailToHubspot = onSchedule(
  {schedule: 'every 5 minutes', timeZone: TZ, secrets: [HUBSPOT_TOKEN, AIRCALL_API_ID, AIRCALL_API_TOKEN], timeoutSeconds: 540, memory: '512MiB', maxInstances: 1},
  async () => { await _run(); }
);

exports.aircallVoicemailToHubspotNow = onCall(
  {secrets: [HUBSPOT_TOKEN, AIRCALL_API_ID, AIRCALL_API_TOKEN], timeoutSeconds: 540, memory: '512MiB'},
  async (req) => {
    const email = req.auth && req.auth.token && req.auth.token.email;
    if (!email || !ROOT_ADMINS.includes(String(email).toLowerCase()) || req.auth.token.email_verified !== true) {
      throw new HttpsError('permission-denied', 'root admin only');
    }
    const data = req.data || {};
    try { return await _run({dryRun: !!data.dryRun, hours: data.hours}); } catch (e) { throw new HttpsError('internal', String(e.message || e).slice(0, 300)); }
  }
);

exports._mp3Info = _mp3Info;
exports._noteBody = _noteBody;
