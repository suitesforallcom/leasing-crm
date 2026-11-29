/**
 * HubSpot: время до первой заметки и короткая дата создания сделки (только HubSpot, Firestore не трогает).
 *
 * Раньше это делала задача через Chrome 4 раза в день (bayvista-hubspot-first-note-sync) —
 * у новой заявки «Time to first note» появлялся с задержкой до 4 часов. Теперь — сервер, каждые 10 минут.
 *
 * Что делает:
 *  1) first_note_at (datetime) — время первой ЗАМЕТКИ (note, не задачи/письма) по сделке, созданной
 *     за последние FIRST_NOTE_DAYS дней. Формула time_to_first_note в HubSpot считает «45 min», «1 d 8 h».
 *     Каждые 10 минут проверяются только сделки, где за последние 30 минут была активность
 *     (notes_last_updated); раз в час (первый запуск часа) — все сделки без first_note_at.
 *  2) created (текст) — короткая дата для таблицы: сегодня «10:46 AM», раньше «Nov 25»,
 *     другой год «Nov 25 '25» (America/New_York). Пересчитываются сделки за 3 дня и все пустые.
 *  3) building / looking_for — заполняет ПУСТЫЕ поля сделки по сайту Bay Vista, ответам формы Facebook
 *     у контакта, номеру Aircall и названию рекламной кампании (сделки за 3 дня; раз в час — за 21 день;
 *     {backfill:true} в hubspotDealTimingNow — все открытые сделки за 400 дней, только этот шаг).
 *
 * Триггеры:
 *   - hubspotDealTiming     — onSchedule каждые 10 минут
 *   - hubspotDealTimingNow  — onCall (root admin), {dryRun:true} = только посчитать, {full:true} = полный проход
 *
 * Auth: HUBSPOT_TOKEN (сервисный ключ «SuitesForAll Pulse Integration»; запись сделок — crm.objects.deals.write).
 * В логах только счётчики.
 */

const {onCall, HttpsError} = require('firebase-functions/v2/https');
const {onSchedule} = require('firebase-functions/v2/scheduler');
const {defineSecret} = require('firebase-functions/params');
const logger = require('firebase-functions/logger');

const HUBSPOT_TOKEN = defineSecret('HUBSPOT_TOKEN');
const ROOT_ADMINS = ['tony@al-en.com'];
const HUBSPOT_API = 'https://api.hubapi.com';
const TZ = 'America/New_York';
const FIRST_NOTE_DAYS = 21;
const RECENT_ACTIVITY_MIN = 30;
const CREATED_DAYS = 3;

function _sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function _hs(token, method, path, body) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(HUBSPOT_API + path, {
      method,
      headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'},
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 429) { await _sleep(1500 * (attempt + 1)); continue; }
    if (!res.ok) {
      const t = await res.text();
      throw new Error(`HubSpot ${res.status} ${method} ${path.split('?')[0]}: ${t.slice(0, 300)}`);
    }
    return res.status === 204 ? null : res.json();
  }
  throw new Error('HubSpot 429: rate limited');
}

// Поиск сделок с пагинацией (search API: до 200 на страницу, ~4 запроса/с).
async function _searchDeals(token, filterGroups, properties, max = 2000) {
  const out = [];
  let after;
  while (out.length < max) {
    const body = {filterGroups, properties, limit: 200, sorts: [{propertyName: 'createdate', direction: 'DESCENDING'}]};
    if (after) body.after = after;
    const r = await _hs(token, 'POST', '/crm/v3/objects/deals/search', body);
    out.push(...(r.results || []));
    after = r.paging && r.paging.next && r.paging.next.after;
    if (!after) break;
    await _sleep(300);
  }
  return out;
}

async function _batchUpdate(token, inputs) {
  let ok = 0;
  for (let i = 0; i < inputs.length; i += 100) {
    const chunk = inputs.slice(i, i + 100);
    await _hs(token, 'POST', '/crm/v3/objects/deals/batch/update', {inputs: chunk});
    ok += chunk.length;
    await _sleep(200);
  }
  return ok;
}

// Время первой заметки по сделке (не раньше создания сделки минус минута), либо null.
async function _firstNoteMs(token, dealId, createdMs) {
  const ids = [];
  let after;
  for (let page = 0; page < 10; page++) {
    const r = await _hs(token, 'GET', `/crm/v4/objects/deals/${dealId}/associations/notes?limit=500` + (after ? '&after=' + encodeURIComponent(after) : ''));
    for (const x of (r.results || [])) ids.push(String(x.toObjectId));
    after = r.paging && r.paging.next && r.paging.next.after;
    if (!after) break;
  }
  if (!ids.length) return null;
  let first = null;
  for (let i = 0; i < ids.length; i += 100) {
    const r = await _hs(token, 'POST', '/crm/v3/objects/notes/batch/read', {inputs: ids.slice(i, i + 100).map(id => ({id})), properties: ['hs_createdate', 'hs_timestamp', 'hs_note_body']});
    for (const n of (r.results || [])) {
      // Automatic voicemail notes (aircall-voicemail-hubspot.js) are not the agent's first contact.
      if (String((n.properties && n.properties.hs_note_body) || '').includes('[Auto] Aircall voicemail')) continue;
      const t = Date.parse(n.createdAt || (n.properties && (n.properties.hs_createdate || n.properties.hs_timestamp)) || '');
      if (!isNaN(t) && t >= createdMs - 60000 && (first === null || t < first)) first = t;
    }
  }
  return first;
}

function _ymd(ms) { return new Date(ms).toLocaleDateString('en-CA', {timeZone: TZ}); }
function _norm(s) { return String(s || '').replace(/[  ]/g, ' ').trim(); }
function _shortCreated(ms, today) {
  if (_ymd(ms) === today) return _norm(new Date(ms).toLocaleTimeString('en-US', {timeZone: TZ, hour: 'numeric', minute: '2-digit'}));
  const s = _norm(new Date(ms).toLocaleDateString('en-US', {timeZone: TZ, month: 'short', day: 'numeric'}));
  return _ymd(ms).slice(0, 4) === today.slice(0, 4) ? s : s + " '" + _ymd(ms).slice(2, 4);
}

// ---- 3) Building / Looking for: автозаполнение пустых полей сделки ----
// Источники (по убыванию надёжности): сайт Bay Vista (bay_vista_site), ответы формы Facebook у контакта,
// номер Aircall, на который звонил контакт, название рекламной кампании. Заполненное вручную не трогаем.
const BUILDING = {
  bay: '16001 Bay Vista Dr, Clearwater',
  pp: '6698 68th Ave N, Pinellas Park',
  tampa: '18205 Crane Nest Dr, Tampa',
  sp: '1135 Pasadena Ave S, South Pasadena',
};
const LOOKING = {
  mini: 'One-person mini office',
  po: 'Private office (1-3 people)', team: 'Team office (4+ people)', salon: 'Salon suite',
  massage: 'Massage / therapy room', cowork: 'Coworking desk', virtual: 'Virtual office',
  meeting: 'Meeting room (hourly / daily)', other: 'Other',
};
const C_ADDRESS = ['which_location_works_best_for_you', 'which_address_would_you_prefer', 'what_address_prefer', 'choose_your_location'];
// i_am_interested_in — выбор «I am interested in» из формы CF7 на suitesforall.com (/join-now/ и страницы помещений):
// свойство создано 2026-11-28, HubSpot (сбор «non-HubSpot forms») пишет его сам.
const C_LOOKING = ['what_are_you_looking_for_', 'what_type_of_premises_do_you_want_to_rent', 'what_are_you_looking_for', 'what_type_of_suite_are_you_looking_for', 'what_service_are_you_interested_in', 'i_am_interested_in'];
// message — текст заявки с сайта Bay Vista (офисный сайт пишет «Need: Private office.»);
// *_conversion_event_name — по ним видно форму CF7 suitesforall.com («… : .wpcf7-form, .submitting»).
const C_PROPS = [...C_ADDRESS, ...C_LOOKING, 'bay_vista_site', 'last_used_aircall_phone_number', 'message', 'recent_conversion_event_name', 'first_conversion_event_name'];
const AIRCALL_BUILDING = {'8134676923': 'bay', '7276164781': 'bay', '7278770079': 'pp', '8134288159': 'tampa'};
const FILL_RECENT_DAYS = 3;
const FILL_FULL_DAYS = 21;
const FILL_BACKFILL_DAYS = 400;

function _n2(s) { return String(s || '').toLowerCase().replace(/_/g, ' ').trim(); }
function _buildingFromText(t) {
  t = _n2(t);
  if (!t) return null;
  if (/bay vista|16001|clearwater/.test(t)) return 'bay';
  if (/6698|pinel|pinnel|68th/.test(t)) return 'pp';
  if (/18205|crane nest|tampa/.test(t)) return 'tampa';
  if (/1135|pasaden|pasadin/.test(t)) return 'sp';
  return null;
}
function _lookingFromText(t) {
  t = _n2(t);
  if (!t) return null;
  if (/one-person|1-person|mini office/.test(t)) return 'mini';
  if (t === 'office' || t === 'offices') return 'po'; // CF7 suitesforall.com: «Office» = небольшой частный офис
  if (/team office|4-20/.test(t)) return 'team';
  if (/private office|dedicated office/.test(t)) return 'po';
  if (/co-?working|open desk|dedicated desk/.test(t)) return 'cowork';
  if (/virtual/.test(t)) return 'virtual';
  if (/meeting room|event space|conference/.test(t)) return 'meeting';
  if (/salon|nail|hair|lash|brow|barber|beauty|esthetic/.test(t)) return 'salon';
  if (/massage|therap/.test(t)) return 'massage';
  if (t === 'other') return 'other';
  return null;
}

// Решение по одной сделке: {building, looking} — ключи BUILDING/LOOKING или null.
function _decideFill(deal, contacts) {
  const dp = deal.properties || {};
  const site = dp.bay_vista_site || contacts.map(c => c.bay_vista_site).find(Boolean) || null;
  let b = site ? 'bay' : null;
  for (const c of contacts) for (const k of C_ADDRESS) if (!b) b = _buildingFromText(c[k]);
  // Форма CF7 есть только на suitesforall.com — это здание 6698 68th Ave N, Pinellas Park.
  for (const c of contacts) {
    if (b) break;
    if (c.i_am_interested_in || /wpcf7/i.test(`${c.recent_conversion_event_name || ''} ${c.first_conversion_event_name || ''}`)) b = 'pp';
  }
  for (const c of contacts) {
    if (b) break;
    const d = String(c.last_used_aircall_phone_number || '').replace(/\D/g, '').slice(-10);
    if (AIRCALL_BUILDING[d]) b = AIRCALL_BUILDING[d];
  }
  const campaign = [dp.hs_analytics_source_data_1, dp.hs_analytics_source_data_2].filter(Boolean).join(' ');
  if (!b && (dp.hs_analytics_source === 'PAID_SOCIAL' || dp.hs_analytics_source === 'PAID_SEARCH')) b = _buildingFromText(campaign);

  let l = site === 'salon' ? 'salon' : null;
  for (const c of contacts) for (const k of C_LOOKING) if (!l) l = _lookingFromText(c[k]);
  // Офисный сайт Bay Vista: тип офиса только в тексте заявки — «Need: Private office.» («Not sure yet» не ставим).
  for (const c of contacts) {
    if (l) break;
    if (c.bay_vista_site !== 'office' && !/\(office wing\)/.test(c.message || '')) continue;
    const m = /\bNeed: ([^.\n]+)\./.exec(c.message || '');
    if (m) l = _lookingFromText(m[1]);
  }
  for (const c of contacts) {
    if (l) break;
    if (String(c.last_used_aircall_phone_number || '').replace(/\D/g, '').endsWith('7276164781')) l = 'salon';
  }
  // Кампания: только явно салонные. «massage/tatoo/lash/cosm», «massage salon …», «оffices beauty …» — смешанные, не ставим.
  const cn = _n2(campaign);
  if (!l && (dp.hs_analytics_source === 'PAID_SOCIAL' || dp.hs_analytics_source === 'PAID_SEARCH') && /salon/.test(cn) && !/massage|office|ffices/.test(cn)) l = 'salon';
  return {building: b, looking: l};
}

async function _fillBuildingLooking(token, {dryRun, full, backfill}, out) {
  const now = Date.now();
  const days = backfill ? FILL_BACKFILL_DAYS : (full ? FILL_FULL_DAYS : FILL_RECENT_DAYS);
  const since = String(now - days * 864e5);
  const base = [{propertyName: 'createdate', operator: 'GTE', value: since}];
  if (backfill) base.push({propertyName: 'hs_is_closed', operator: 'EQ', value: 'false'});
  const deals = await _searchDeals(token, [
    {filters: [...base, {propertyName: 'building', operator: 'NOT_HAS_PROPERTY'}]},
    {filters: [...base, {propertyName: 'looking_for', operator: 'NOT_HAS_PROPERTY'}]},
  ], ['createdate', 'building', 'looking_for', 'bay_vista_site', 'hs_analytics_source', 'hs_analytics_source_data_1', 'hs_analytics_source_data_2'], backfill ? 10000 : 2000);
  out.fillChecked = deals.length;
  if (!deals.length) return;

  // Сделка → контакты (v4 batch, до 1000 за запрос).
  const dealContacts = new Map();
  for (let i = 0; i < deals.length; i += 1000) {
    const r = await _hs(token, 'POST', '/crm/v4/associations/deals/contacts/batch/read', {inputs: deals.slice(i, i + 1000).map(d => ({id: d.id}))});
    for (const x of (r.results || [])) dealContacts.set(String(x.from.id), (x.to || []).map(t => String(t.toObjectId)));
    await _sleep(200);
  }
  // Свойства контактов (v3 batch read, до 100 за запрос). Личные данные не читаем и не логируем.
  const cids = [...new Set([].concat(...dealContacts.values()))];
  const cprops = new Map();
  for (let i = 0; i < cids.length; i += 100) {
    const r = await _hs(token, 'POST', '/crm/v3/objects/contacts/batch/read', {inputs: cids.slice(i, i + 100).map(id => ({id})), properties: C_PROPS});
    for (const c of (r.results || [])) cprops.set(String(c.id), c.properties || {});
    await _sleep(150);
  }

  const updates = [];
  let bSet = 0, lSet = 0;
  for (const d of deals) {
    const contacts = (dealContacts.get(String(d.id)) || []).map(id => cprops.get(id)).filter(Boolean);
    const {building, looking} = _decideFill(d, contacts);
    const props = {};
    if (!d.properties.building && building) { props.building = BUILDING[building]; bSet++; }
    if (!d.properties.looking_for && looking) { props.looking_for = LOOKING[looking]; lSet++; }
    if (Object.keys(props).length) updates.push({id: d.id, properties: props});
  }
  out.buildingToSet = bSet;
  out.lookingForToSet = lSet;
  out.fillToUpdate = updates.length;
  if (!dryRun && updates.length) out.fillUpdated = await _batchUpdate(token, updates);
}

async function _runDealTiming(token, {dryRun = false, full = false, backfill = false} = {}) {
  const now = Date.now();
  const out = {dryRun, full, firstNoteChecked: 0, firstNoteSet: 0, noNoteYet: 0, createdChecked: 0, createdSet: 0, failed: 0};

  // 3) Building / Looking for (первым: не зависит от остального; backfill — только этот шаг).
  try {
    await _fillBuildingLooking(token, {dryRun, full, backfill}, out);
  } catch (e) {
    out.failed++;
    logger.warn(`[hubspot-deal-timing] building/looking: ${String((e && e.message) || e).slice(0, 300)}`);
  }
  if (backfill) return out;

  // 1) first_note_at
  try {
    const filters = [
      {propertyName: 'first_note_at', operator: 'NOT_HAS_PROPERTY'},
      {propertyName: 'num_notes', operator: 'GT', value: '0'},
      {propertyName: 'createdate', operator: 'GTE', value: String(now - FIRST_NOTE_DAYS * 864e5)},
    ];
    if (!full) filters.push({propertyName: 'notes_last_updated', operator: 'GTE', value: String(now - RECENT_ACTIVITY_MIN * 60000)});
    const deals = await _searchDeals(token, [{filters}], ['createdate']);
    out.firstNoteChecked = deals.length;
    const updates = [];
    for (const d of deals) {
      try {
        const first = await _firstNoteMs(token, d.id, Date.parse(d.properties.createdate));
        if (first === null) { out.noNoteYet++; continue; }
        updates.push({id: d.id, properties: {first_note_at: new Date(first).toISOString()}});
      } catch (e) {
        out.failed++;
        logger.warn(`[hubspot-deal-timing] first note: ${String((e && e.message) || e).slice(0, 300)}`);
      }
      await _sleep(150);
    }
    out.firstNoteToSet = updates.length;
    if (!dryRun && updates.length) out.firstNoteSet = await _batchUpdate(token, updates);
  } catch (e) {
    out.failed++;
    logger.warn(`[hubspot-deal-timing] first note search: ${String((e && e.message) || e).slice(0, 300)}`);
  }

  // 2) created (короткая дата)
  try {
    const today = _ymd(now);
    const deals = await _searchDeals(token, [
      {filters: [{propertyName: 'createdate', operator: 'GTE', value: String(now - CREATED_DAYS * 864e5)}]},
      {filters: [{propertyName: 'created', operator: 'NOT_HAS_PROPERTY'}]},
    ], ['createdate', 'created'], 5000);
    out.createdChecked = deals.length;
    const updates = [];
    for (const d of deals) {
      const v = _shortCreated(Date.parse(d.properties.createdate), today);
      if (v !== _norm(d.properties.created)) updates.push({id: d.id, properties: {created: v}});
    }
    out.createdToSet = updates.length;
    if (!dryRun && updates.length) out.createdSet = await _batchUpdate(token, updates);
  } catch (e) {
    out.failed++;
    logger.warn(`[hubspot-deal-timing] created: ${String((e && e.message) || e).slice(0, 300)}`);
  }
  return out;
}

exports.hubspotDealTiming = onSchedule(
  {schedule: 'every 10 minutes', timeZone: TZ, secrets: [HUBSPOT_TOKEN], timeoutSeconds: 300, memory: '256MiB', maxInstances: 1},
  async () => {
    const token = HUBSPOT_TOKEN.value();
    if (!token) throw new Error('HUBSPOT_TOKEN secret not bound');
    // Первый запуск каждого часа — полный проход (страховка, если заметку записали задним числом).
    const full = new Date().getMinutes() < 10;
    const out = await _runDealTiming(token, {full});
    logger.info('[hubspot-deal-timing] ' + JSON.stringify(out));
  }
);

exports.hubspotDealTimingNow = onCall(
  {secrets: [HUBSPOT_TOKEN], timeoutSeconds: 300, memory: '256MiB'},
  async (req) => {
    const email = req.auth && req.auth.token && req.auth.token.email;
    if (!email || !ROOT_ADMINS.includes(String(email).toLowerCase())) throw new HttpsError('permission-denied', 'root admin only');
    const token = HUBSPOT_TOKEN.value();
    if (!token) throw new HttpsError('failed-precondition', 'HUBSPOT_TOKEN secret not bound');
    const d = req.data || {};
    return _runDealTiming(token, {dryRun: !!d.dryRun, full: !!d.full, backfill: !!d.backfill});
  }
);
