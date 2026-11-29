/**
 * SuitesForAll — Cloud Functions entrypoint.
 *
 * What lives here:
 *   - Stripe integration: Customer sync, Invoice creation, Subscription
 *     (auto-pay), and the webhook handler that writes paid-status back into
 *     Firestore so the Payments matrix updates in real time.
 *
 * Secrets (set via `firebase functions:secrets:set`):
 *   - STRIPE_SECRET_KEY       live mode: sk_live_...   test mode: sk_test_...
 *   - STRIPE_WEBHOOK_SECRET   from Stripe Dashboard → Webhooks → Signing secret
 *
 * Region: us-central1 (default). If you move hosting regions later, update.
 */

const {onCall, onRequest, HttpsError} = require('firebase-functions/v2/https');
const {defineSecret, defineString} = require('firebase-functions/params');
const {setGlobalOptions} = require('firebase-functions/v2');
const logger = require('firebase-functions/logger');
const admin = require('firebase-admin');

admin.initializeApp();
const db = admin.firestore();

// Workspace model: the HTML client keeps a single state doc per workspace
// at /workspaces/{id}/data/state. Phase 1 has one workspace 'default' —
// matches WORKSPACE_ID in the client.
const WORKSPACE_ID = 'default';

// Keep cold starts fast and cost predictable.
setGlobalOptions({region: 'us-central1', memory: '512MiB', maxInstances: 10});

const STRIPE_SECRET_KEY = defineSecret('STRIPE_SECRET_KEY');
const STRIPE_WEBHOOK_SECRET = defineSecret('STRIPE_WEBHOOK_SECRET');
// Optional second secret — populated only when running in a staging /
// dev Firebase project so devs and CI can exercise the full Stripe
// integration without touching live keys.
//   firebase functions:secrets:set STRIPE_TEST_KEY
//   firebase functions:secrets:set STRIPE_TEST_WEBHOOK_SECRET
//   firebase functions:config:set env.mode="test"  (or set ENV in Cloud Run)
// In production, leave these unset — the function falls back to the
// live keys above.
const STRIPE_TEST_KEY = defineSecret('STRIPE_TEST_KEY');
const STRIPE_TEST_WEBHOOK_SECRET = defineSecret('STRIPE_TEST_WEBHOOK_SECRET');
const ENV_MODE = defineString('ENV', { default: 'production' });

function _isStripeTestMode() {
  // ENV='test' → use test keys IF they exist. If only the live keys
  // are set (single-project deployments), we still use those.
  const mode = (ENV_MODE.value() || 'production').toLowerCase();
  if (mode !== 'test' && mode !== 'staging') return false;
  try { return !!STRIPE_TEST_KEY.value(); }
  catch { return false; }
}

// Lazy Stripe client — avoids constructing it at import time.
// Reset on key rotation by checking the resolved key on each call;
// if it differs from the cached client's key, rebuild.
let _stripe = null;
let _stripeKeyUsed = null;
function getStripe() {
  const key = _isStripeTestMode()
    ? STRIPE_TEST_KEY.value()
    : STRIPE_SECRET_KEY.value();
  if (!key) {
    throw new HttpsError('failed-precondition',
      `Stripe key is not configured (mode=${_isStripeTestMode() ? 'test' : 'live'}). ` +
      `Run: firebase functions:secrets:set STRIPE_SECRET_KEY (or STRIPE_TEST_KEY for test mode)`);
  }
  if (_stripe && _stripeKeyUsed === key) return _stripe;
  _stripe = require('stripe')(key, {apiVersion: '2024-12-18.acacia'});
  _stripeKeyUsed = key;
  if (_isStripeTestMode()) logger.info('[stripe] using TEST mode key');
  return _stripe;
}

// Webhook secret resolver — symmetric with getStripe.
function getStripeWebhookSecret() {
  if (_isStripeTestMode()) {
    try {
      const v = STRIPE_TEST_WEBHOOK_SECRET.value();
      if (v) return v;
    } catch {}
  }
  return STRIPE_WEBHOOK_SECRET.value();
}

// =========================================================================
// ===== Auth helpers ======================================================
// Mirror the ROOT_ADMINS + member-role pattern used client-side. Every
// callable must pass `requireEditor(auth)` before touching billing data.
//
// SINGLE SOURCE OF TRUTH for hardcoded root admins. This list MUST stay
// in lockstep with:
//   - firestore.rules :26      (function isRootAdmin)
//   - floor-map-editor.html :ROOT_ADMINS constant
// To add a new root admin WITHOUT a redeploy of all three places, write
// a doc at /workspaces/_config/rootAdminAllowlist/{email-lowercased}.
// Cloud Functions read both lists in `_isRootAdmin()`. (Rules can't
// cheaply do the get() per-check, so for rules-side root admin you
// still need to update the hardcoded list and redeploy.)
// =========================================================================
const ROOT_ADMINS = ['tony@al-en.com'];

// In-process cache of the Firestore extension allowlist with TTL so we
// don't hammer Firestore on every callable invocation. Refreshed lazily.
let _rootAdminCache = { items: null, fetchedAt: 0 };
const ROOT_ADMIN_CACHE_TTL_MS = 60_000;

async function _isRootAdmin(email) {
  if (!email) return false;
  const lower = String(email).toLowerCase().trim();
  if (ROOT_ADMINS.includes(lower)) return true;
  // Extension allowlist — check Firestore (cached).
  try {
    if (!_rootAdminCache.items
        || Date.now() - _rootAdminCache.fetchedAt > ROOT_ADMIN_CACHE_TTL_MS) {
      const snap = await db.collection('workspaces/_config/rootAdminAllowlist')
        .select()
        .get();
      _rootAdminCache = {
        items: new Set(snap.docs.map(d => d.id.toLowerCase())),
        fetchedAt: Date.now(),
      };
    }
    return _rootAdminCache.items.has(lower);
  } catch (e) {
    logger.warn('[auth] root-admin allowlist read failed: ' + e.message);
    return false;
  }
}

async function requireEditor(auth) {
  if (!auth) throw new HttpsError('unauthenticated', 'Sign in required');
  const email = (auth.token?.email || '').toLowerCase();
  // Аудит 2026-07-16 (security): root-admin по email принимаем только если
  // провайдер НЕ пометил адрес неверифицированным (незверифицированный
  // password-аккаунт с чужим email не должен наследовать root-роль).
  // Google OAuth всегда даёт email_verified=true; отсутствие клейма не
  // блокирует (не-lockout), явный false — блокирует шорткат (дальше юзер
  // проверяется как обычный member).
  if (ROOT_ADMINS.includes(email) && auth.token?.email_verified !== false) return {role: 'admin', email};
  const memberRef = db.doc(`workspaces/${WORKSPACE_ID}/members/${auth.uid}`);
  const snap = await memberRef.get();
  if (!snap.exists) throw new HttpsError('permission-denied', 'Not a workspace member');
  const role = snap.data()?.role;
  if (!['admin', 'manager', 'mapeditor'].includes(role)) {
    throw new HttpsError('permission-denied', `Role '${role}' cannot modify billing`);
  }
  return {role, email};
}

// =========================================================================
// ===== Shared state utilities ============================================
// The client stores workspace state at /workspaces/{wid}/data/state with
// this envelope: { _rev, _updatedAt, _updatedBy, _size, state: {...} }.
// All the real content (buildings, tenants, stripeCustomers, settings...)
// lives under the `state` key — NOT at the top level. Everything here
// unwraps that envelope so callers don't have to remember.
// =========================================================================
const stateDocRef = () => db.doc(`workspaces/${WORKSPACE_ID}/data/state`);

// Read — returns the inner `state` object, or {} if doc doesn't exist yet.
// ─── Strip-aware state I/O (scaling buildings-strip — серверная поддержка) ───
// Под settings.syncBuildingsStrip монолит несёт buildings:[]; реальные здания
// живут в коллекции workspaces/{ws}/buildings, платежи — в .../payments. Хелперы
// ниже дотягивают их для серверных функций (findUnit, waiver-math, инвойсы), а на
// записи зеркалят ИЗМЕНЁННЫЕ здания обратно в коллекцию. ВСЁ под флагом strip —
// когда он выключен, поведение байт-в-байт прежнее (DORMANT, безопасный деплой).

// Сырое чтение state-дока без гидрации (для peek по флагу + для readWorkspaceState).
async function _readStateRaw() {
  const snap = await stateDocRef().get();
  const data = snap.data() || {};
  return data.state && typeof data.state === 'object' ? data.state : data;
}

function _stripOnCF(state) {
  return !!(state && state.settings && state.settings.syncBuildingsStrip);
}

// stable-serialize — чтобы зеркалить только реально изменившиеся здания.
function _stableStringCF(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(_stableStringCF).join(',') + ']';
  return '{' + Object.keys(v).filter(k => v[k] !== undefined).sort()
    .map(k => JSON.stringify(k) + ':' + _stableStringCF(v[k])).join(',') + '}';
}

// Читает все здания из коллекции (raw doc, pointsFlat-форма — findUnit матчит по id).
async function _loadBuildingsForCF() {
  const out = [];
  const colSnap = await db.collection(`workspaces/${WORKSPACE_ID}/buildings`).get();
  colSnap.forEach((d) => { const x = d.data(); if (x && x._schema === 'v2' && x.doc) out.push(x.doc); });
  return out;
}

// Дотягивает платежи из коллекции в u.payments (для waiver / already-paid math).
async function _mergePaymentsIntoBuildingsCF(buildings) {
  if (!Array.isArray(buildings) || !buildings.length) return;
  const colSnap = await db.collection(`workspaces/${WORKSPACE_ID}/payments`).get();
  const byUnit = {};
  colSnap.forEach((d) => {
    const x = d.data();
    if (!x || x._schema !== 'v2' || !x.unitId || !x.ym) return;
    const k = (x.buildingId || '') + '|' + x.unitId;
    (byUnit[k] = byUnit[k] || {})[x.ym] = x.rec || {};
  });
  for (const b of buildings) {
    for (const f of (b.floors || [])) {
      for (const u of (f.units || [])) {
        const rec = byUnit[(b.id || '') + '|' + u.id];
        if (rec) { u.payments = u.payments || {}; for (const ym in rec) u.payments[ym] = rec[ym]; }
      }
    }
  }
}

// Полная гидрация state под strip: здания + платежи. No-op если strip off
// или здания уже в монолите.
async function _rehydrateStateForStripCF(state) {
  try {
    if (!_stripOnCF(state)) return;
    if (Array.isArray(state.buildings) && state.buildings.length) return;
    const buildings = await _loadBuildingsForCF();
    await _mergePaymentsIntoBuildingsCF(buildings);
    state.buildings = buildings;
  } catch (e) {
    logger.warn(`[strip-cf:rehydrate] ${(e && e.message) || e}`);
  }
}

// Серверный аналог клиентского _buildingForV2: снять payments + сплющить
// points → pointsFlat. Идемпотентно на уже-сплющенных (rehydrated) зданиях.
function _buildingForV2CF(b) {
  const clone = JSON.parse(JSON.stringify(b));
  for (const f of (clone.floors || [])) {
    for (const u of (f.units || [])) {
      delete u.payments;
      if (Array.isArray(u.points) && u.points.length && Array.isArray(u.points[0])) {
        const flat = []; for (const pt of u.points) flat.push(+pt[0] || 0, +pt[1] || 0);
        u.pointsFlat = flat; delete u.points;
      }
    }
    if (f.outline && Array.isArray(f.outline.points) && f.outline.points.length && Array.isArray(f.outline.points[0])) {
      const flat = []; for (const pt of f.outline.points) flat.push(+pt[0] || 0, +pt[1] || 0);
      f.outline.pointsFlat = flat; delete f.outline.points;
    }
  }
  return clone;
}

// Зеркалит одно здание в коллекцию (формат 1-в-1 с клиентским _mirrorBuildingsToV2).
// ВАЖНО (FIXES_LOG 65 Layer 2): _savedRev обязан СОХРАНЯТЬСЯ И РАСТИ при
// каждой серверной записи. Старая версия делала полный set() БЕЗ _savedRev →
// поле исчезало из дока → rules-гард монотонности читал resource._savedRev
// как 0, и следующая запись stale-таба проходила гард — заново открывая
// вектор затирания 2026-06-08. Транзакция (а не get+set) закрывает заодно
// гонку с конкурентной клиентской записью: при конфликте tx ретраится и
// перечитывает свежий _savedRev. Док с отсутствующим _savedRev (наследие
// старых CF-записей) лечится: 0 → 1.
// Возвращает true при успехе / false при проглоченной ошибке — money-вебхуки
// (аудит 2026-07-03, правило №5) через opts.rethrowMirrorFailure в
// mutateWorkspaceState превращают false в throw → 500 → Stripe Smart Retry.
async function _mirrorBuildingV2CF(b) {
  if (!b || !b.id) return true;   // нечего зеркалить — не провал
  try {
    const ref = db.doc(`workspaces/${WORKSPACE_ID}/buildings/${b.id}`);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const curRev = (snap.exists && typeof snap.data()._savedRev === 'number')
        ? snap.data()._savedRev : 0;
      tx.set(ref, {
        _schema: 'v2',
        buildingId: b.id,
        doc: _buildingForV2CF(b),   // полная замена doc — merge тут запрещён (удалённые юниты не должны липнуть)
        _mirroredAt: admin.firestore.FieldValue.serverTimestamp(),
        _mirroredBy: 'cloud-function',
        // FIXES_LOG Entry 87 (hotfix 2026-10-01): +2, not +1. A tab that has
        // not yet received this write stamps appliedRev+1 = curRev+1; with +1
        // that equalled ours and the `>=` rule let its stale whole-building
        // copy erase this server change (Suite 442 depositInvoice 2026-10-01,
        // void stamps 2026-09-21). With +2 the stale write is < and rejected;
        // the tab re-pulls and shows «your change was not saved».
        _savedRev: curRev + 2,
      });
    });
    return true;
  } catch (e) {
    logger.warn(`[strip-cf:mirror] ${b.id}: ${(e && e.message) || e}`);
    return false;
  }
}

async function readWorkspaceState() {
  const state = await _readStateRaw();
  await _rehydrateStateForStripCF(state);  // no-op когда strip выключен
  return state;
}

// Write — runs a transactional mutation of the `state` sub-object. `mutate`
// receives the current state and may modify it in place. We bump _rev so
// the client's onSnapshot picks up our change and does not echo it back.
// opts.rethrowMirrorFailure (аудит 2026-07-03, правило №5): для money-вебхуков
// провал building-зеркала НЕ должен завершаться 200+done — кидаем transient-
// ошибку → внешний catch вебхука вернёт 500 → Stripe Smart Retry. При retry
// mutate-peek читает СТАРОЕ здание из коллекции → мутация и зеркало повторяются
// целиком (хендлеры идемпотентны). Дефолт (без opts) — прежнее поведение
// warn-only для кронов/callable'ов.
async function mutateWorkspaceState(mutate, opts) {
  // Под strip предзагружаем здания+платежи ВНЕ транзакции (коллекция — источник
  // истины; _rev-лок монолита защищает settings/ui/прочее). null когда strip off.
  let stripBuildings = null;
  try {
    const peek = await _readStateRaw();
    if (_stripOnCF(peek)) {
      stripBuildings = await _loadBuildingsForCF();
      await _mergePaymentsIntoBuildingsCF(stripBuildings);
    }
  } catch (e) {
    logger.warn(`[strip-cf:mutate-peek] ${(e && e.message) || e}`);
  }
  let toMirror = null;
  await db.runTransaction(async (tx) => {
    const ref = stateDocRef();
    const snap = await tx.get(ref);
    const data = snap.data() || {};
    const isWrapped = data.state && typeof data.state === 'object';
    const state = isWrapped ? data.state : data;
    let preShape = null;
    if (stripBuildings) {
      state.buildings = JSON.parse(JSON.stringify(stripBuildings)); // свежая копия на каждый retry
      preShape = {};
      for (const b of state.buildings) if (b && b.id) preShape[b.id] = _stableStringCF(b);
    }
    await mutate(state);
    if (stripBuildings) {
      toMirror = (state.buildings || []).filter((b) => b && b.id && preShape[b.id] !== _stableStringCF(b));
      state.buildings = []; // ре-стрип: монолит остаётся маленьким
    }
    const out = isWrapped ? {
      ...data,
      state,
      _rev: (data._rev || 0) + 1,
      _updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      _updatedBy: 'cloud-function',
    } : {
      ...state,
      _rev: (state._rev || 0) + 1,
      _updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      _updatedBy: 'cloud-function',
    };
    tx.set(ref, out);
  });
  // После транзакции — зеркалим только реально изменившиеся здания в коллекцию.
  if (toMirror && toMirror.length) {
    const failedMirrors = [];
    for (const b of toMirror) {
      const ok = await _mirrorBuildingV2CF(b);
      if (!ok) failedMirrors.push(b.id);
    }
    if (failedMirrors.length && opts && opts.rethrowMirrorFailure) {
      // «[mirror-failed]» сознательно НЕ матчится под permanent-паттерны
      // вебхука → классифицируется как transient → 500 → Smart Retry.
      throw new Error(`[mirror-failed] building mirror failed for: ${failedMirrors.join(', ')}`);
    }
  }
}

function findUnit(state, {buildingId, floorId, unitId}) {
  if (!state || !Array.isArray(state.buildings)) return null;
  const building = state.buildings.find(b => b.id === buildingId);
  if (!building || !Array.isArray(building.floors)) return null;
  const floor = building.floors.find(f => f.id === floorId);
  if (!floor || !Array.isArray(floor.units)) return null;
  const unit = floor.units.find(u => u.id === unitId);
  if (!unit) return null;
  return {building, floor, unit};
}

// ─── Phase 1 dual-write — server-side mirror to v2 payments collection ───
// Mirrors floor-map-editor.html:31966 (client _mirrorSet/_mirrorDel). Each
// per-payment doc lives at workspaces/{ws}/payments/{buildingId__unitId__ym}
// with _schema:'v2'. Gate-checked by state.settings.syncV2 — when false the
// whole block no-ops, so prod can roll back via flag without redeploying CF.
// Fire-and-forget pattern: errors are logged but never propagate to the
// caller — monolith write remains source of truth during soak (per
// SCALING_PLAN_v2.md). Mismatches are caught by sfaReconcilePaymentsV2().

// Reads state, returns it only when syncV2 is enabled; otherwise null.
// Callers use the truthy state both as a gate AND as the fresh post-mutate
// snapshot for grabbing the just-written u.payments[ym] record.
async function _stateIfSyncV2() {
  try {
    const state = await readWorkspaceState();
    return state && state.settings && state.settings.syncV2 ? state : null;
  } catch (e) {
    logger.warn(`[mirror-v2:gate] state read failed: ${e.message}`);
    return null;
  }
}

// Точечная запись одного per-payment дока. Caller уже проверил gate.
// Аудит 2026-07-16 (error-swallowing): под strip коллекция payments —
// ЕДИНСТВЕННОЕ долговременное хранилище платежа. Раньше сбой записи
// глотался warn'ом, событие вебхука помечалось 'done' и Stripe больше
// не ретраил — оплаченная рента навсегда не доходила до леджера (тенанта
// даннили за оплаченный месяц). Теперь: 3 внутренних ретрая с бэкоффом,
// затем THROW — money-колбэки пробрасывают его, вебхук отвечает 500, и
// штатный retry-протокол ('processing' → attempts≤6 → dead-letter) чинит
// транзиент сам, а персистентный сбой попадает в dead-letter с алертом.
async function _writePaymentV2(buildingId, floorId, unitId, ym, rec) {
  const key = `${buildingId}__${unitId}__${ym}`;
  const ref = db.doc(`workspaces/${WORKSPACE_ID}/payments/${key}`);
  const payload = {
    _schema: 'v2',
    buildingId: buildingId || '',
    floorId: floorId || '',
    unitId,
    ym,
    rec: rec || {},
    _mirroredAt: admin.firestore.FieldValue.serverTimestamp(),
    _mirroredBy: 'cloud-function',
  };
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await ref.set(payload);
      return;
    } catch (e) {
      lastErr = e;
      logger.warn(`[mirror-v2:write] attempt ${attempt + 1} failed ${buildingId}/${unitId}/${ym}: ${e.message}`);
      await new Promise((r) => setTimeout(r, 500 * Math.pow(4, attempt)));
    }
  }
  logger.error(`[mirror-v2:write] EXHAUSTED ${buildingId}/${unitId}/${ym}: ${lastErr && lastErr.message}`);
  throw lastErr || new Error('payment mirror write failed');
}

// Entry 81: is the payments collection the ledger? Read from the SAME
// snapshot the caller mutates (never a separate read that fails open).
// Any v2/strip flag → yes: under syncBuildingsStrip the building mirror
// drops u.payments even if syncV2 were rolled back.
function _ledgerIsCollectionCF(s) {
  const st = (s && s.settings) || {};
  return !!(st.syncV2 || st.syncBuildingsStrip || st.syncV2StripPayments);
}

// A month whose rec is tied to a Stripe invoice (late/open/advance) is not
// auto-applied from a bank deposit — the invoice could still collect again.
function _recHasStripeInvoice(rec) {
  return !!(rec && (rec.stripeInvoiceId || (rec.stripe && rec.stripe.invoiceId)));
}
// …or the month already has a Stripe invoice issued (auto-invoice cron /
// manual send stamp it on u.stripe before any ledger rec exists). Live case
// 2026-10-01: Suite 442's October invoice was out (autoSentYm 2026-10) and a
// nameless $2,200 «Customer Deposit» was auto-applied to October anyway.
function _monthHasStripeInvoice(u, ym, rec) {
  if (_recHasStripeInvoice(rec)) return true;
  const st = (u && u.stripe) || {};
  return !!ym && (st.lastInvoiceYm === ym || st.autoSentYm === ym);
}

// Entry 81: auto-apply ledger write. Transactional so a month that another
// writer (invoice.paid webhook, operator) already recorded as paid is never
// blind-overwritten. Same payload shape as _writePaymentV2.
// Returns 'written' | 'already' (this txn's rec is there) | 'conflict'.
async function _writeAutoApplyLedgerV2(buildingId, floorId, unitId, ym, rec, bankTxnId) {
  const ref = db.doc(`workspaces/${WORKSPACE_ID}/payments/${buildingId}__${unitId}__${ym}`);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const cur = snap.exists ? ((snap.data() || {}).rec || null) : null;
    if (cur && cur.bankTxnId === bankTxnId) return 'already';
    if (cur && (cur.status === 'paid' || cur.status === 'free' || _recHasStripeInvoice(cur))) return 'conflict';
    // Carry the discount trail + history from the FRESH rec (the snapshot the
    // caller built from may be seconds old).
    let out = rec || {};
    if (cur && Object.keys(cur).length) {
      const own = { ...out };
      delete own.history;
      for (const k of DISCOUNT_REC_FIELDS) delete own[k];
      const history = Array.isArray(cur.history) ? cur.history.slice() : [];
      history.push({ ts: new Date().toISOString(), status: cur.status || null, amount: cur.amount || 0, replacedReason: 'bank-auto-apply' });
      while (history.length > 10) history.shift();
      out = { ..._discountFieldsOf(cur), ...own, history };
    }
    tx.set(ref, {
      _schema: 'v2',
      buildingId: buildingId || '',
      floorId: floorId || '',
      unitId,
      ym,
      rec: out,
      _mirroredAt: admin.firestore.FieldValue.serverTimestamp(),
      _mirroredBy: 'cloud-function',
    });
    return 'written';
  });
}

// Точечное удаление одного per-payment дока. Только по явному событию
// (move-out / undo / explicit delete) — НИКОГДА по diff'у (см. v1 incident
// 2026-05-30, SCALING_PLAN_v2.md §0). Caller уже проверил gate.
async function _deletePaymentV2(buildingId, unitId, ym) {
  const key = `${buildingId}__${unitId}__${ym}`;
  const ref = db.doc(`workspaces/${WORKSPACE_ID}/payments/${key}`);
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await ref.delete();
      return;
    } catch (e) {
      lastErr = e;
      logger.warn(`[mirror-v2:del] attempt ${attempt + 1} failed ${buildingId}/${unitId}/${ym}: ${e.message}`);
      await new Promise((r) => setTimeout(r, 500 * Math.pow(4, attempt)));
    }
  }
  logger.error(`[mirror-v2:del] EXHAUSTED ${buildingId}/${unitId}/${ym}: ${lastErr && lastErr.message}`);
  throw lastErr || new Error('payment mirror delete failed');
}

// ─── Discount-метаданные на строке леджера u.payments[ym] ────────────────
// (docs/invoice-discount-design-2026-07-03.md §2). Единый список полей:
// пишет их stripeDiscountInvoice, а КАЖДЫЙ писатель, который пересобирает
// rec целиком (handleInvoicePaid, reconcile-apply, handleInvoiceFailed),
// ОБЯЗАН spread-сохранить их из prior-записи — иначе оплата/фейл счёта
// стирает запись скидки. Возвращает объект только с реально
// присутствующими полями, чтобы spread не сеял undefined в Firestore-док.
const DISCOUNT_REC_FIELDS = [
  'wasDiscounted', 'discountAmount', 'discountPct', 'originalAmount',
  'discountReason', 'discountBy', 'discountAt',
  'discountCreditNoteId', 'discountInvoiceId',
];
function _discountFieldsOf(rec) {
  const out = {};
  if (!rec || typeof rec !== 'object') return out;
  for (const k of DISCOUNT_REC_FIELDS) {
    if (rec[k] !== undefined) out[k] = rec[k];
  }
  return out;
}

// ─── PII-маскирование email в Cloud Logging (аудит P2 2026-07-03) ────────
// Cloud Logging retains логи 30д и доступен всем с ролью Logs Viewer —
// email арендатора/оператора в открытом виде = утечка PII. Маскируем:
// оставляем первый символ local-part + домен целиком (для форензики
// достаточно: видно провайдера и первую букву, но не полный адрес).
//   'john.doe@example.com' → 'j***@example.com'
//   'a@x.com'              → 'a***@x.com'
// НЕ-email / пустое / uid → возвращаем как есть (uid тоже иногда попадает
// в actor-fallback; он не PII-email, маскировать смысла нет).
// ВАЖНО: применять ТОЛЬКО к logger.* (Cloud Logging). Audit-доки в
// Firestore (writeAudit / u.outreach) — internal, их НЕ трогаем.
function _maskEmail(v) {
  const s = String(v == null ? '' : v);
  const at = s.indexOf('@');
  if (at <= 0 || at === s.length - 1) return s; // не email-подобное — как есть
  return s[0] + '***' + s.slice(at);
}

// ─── Rate-limit для денежных callable (аудит P2 2026-07-03) ──────────────
// Переиспользует ТОЧНО тот же счётчик-паттерн, что createStripeInvoice
// (:748): Firestore-счётчики /workspaces/{ws}/rateLimits/{key}, два яруса —
//   1. per-workspace HOUR bucket: широкий runaway (скомпрометированная
//      сессия крутит credit notes / void'ы по многим юнитам);
//   2. per-unit DAY bucket: ботнутый ретрай-луп по одному юниту.
// Инкремент внутри транзакции (как в оригинале). Бросает
// HttpsError('resource-exhausted') при превышении — вызов не доходит до
// Stripe. Ключи неймспейснуты префиксом `ns` чтобы не пересекаться со
// счётчиками createStripeInvoice (ws_/u_) и takeManualBackup.
//   ns   — короткий тег операции ('disc' | 'void' | 'oob')
//   unitId — для per-unit-яруса ('' → только per-workspace ярус)
//   perWsHour / perUnitDay — капы (см. вызовы ниже, задокументированы там)
async function _rateLimitMoneyCallable(ns, unitId, perWsHour, perUnitDay) {
  const d = new Date();
  const dayKey = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
  const hourKey = dayKey + String(d.getUTCHours()).padStart(2, '0');
  // Ярус 1 — per-workspace/hour.
  const wsRef = db.doc(`workspaces/${WORKSPACE_ID}/rateLimits/ns_${ns}_ws_${hourKey}`);
  const wsCount = await db.runTransaction(async (tx) => {
    const snap = await tx.get(wsRef);
    const cur = snap.exists ? (snap.data().count || 0) : 0;
    const next = cur + 1;
    if (next > perWsHour) return next;
    tx.set(wsRef, { count: next, hourKey, _exp: Date.now() + 2 * 60 * 60 * 1000 });
    return next;
  });
  if (wsCount > perWsHour) {
    throw new HttpsError('resource-exhausted',
      `Workspace rate limit reached (${perWsHour}/hr for this operation). Wait until the next hour or contact support if this is unexpected.`);
  }
  // Ярус 2 — per-unit/day (только если unitId задан).
  if (unitId) {
    const uRef = db.doc(`workspaces/${WORKSPACE_ID}/rateLimits/ns_${ns}_u_${String(unitId).replace(/[^A-Za-z0-9_-]/g, '')}_${dayKey}`);
    const uCount = await db.runTransaction(async (tx) => {
      const snap = await tx.get(uRef);
      const cur = snap.exists ? (snap.data().count || 0) : 0;
      const next = cur + 1;
      if (next > perUnitDay) return next;
      tx.set(uRef, { count: next, unitId: String(unitId), dayKey, _exp: Date.now() + 48 * 60 * 60 * 1000 });
      return next;
    });
    if (uCount > perUnitDay) {
      throw new HttpsError('resource-exhausted',
        `Suite ${unitId} has reached the daily limit (${perUnitDay}/day) for this operation. Wait until tomorrow UTC or contact support.`);
    }
  }
}

// Pull rent amount to invoice. Contract rent (signed) wins over asking rent.
// ─── Waiver pro-rate helpers (KNOWN_ISSUES #1, FINANCIAL_MODEL_REFERENCE §EQ-5) ───
// Server-side mirror of floor-map-editor.html's `_unitProrationCredit` +
// `_mpmComputeWaiverCoverage` (lines ~141557-141694). Same algorithm, no DOM
// dependency, no state lookup — caller passes the unit (whose `payments`
// already contains the waiver records). Returns 0..1 fraction of `ym` rent
// to credit. Matches Kiwi §EQ-5 / CN1 spirit — waiver classified upfront,
// applied to billing math at every callsite (auto-invoice cron, manual
// invoice, UI A/R Aging). Clamped 0..1 so overlapping waivers can't push
// the credit above the rent amount.

function _waiverCoverageCF(startIso, endIso) {
  if (!startIso || !endIso || startIso >= endIso) return [];
  const out = [];
  const start = new Date(startIso + 'T12:00:00');
  const end = new Date(endIso + 'T12:00:00');
  let cursor = new Date(start.getFullYear(), start.getMonth(), 1);
  while (cursor < end) {
    const y = cursor.getFullYear(), m = cursor.getMonth();
    const ym = `${y}-${String(m + 1).padStart(2, '0')}`;
    const monthDays = new Date(y, m + 1, 0).getDate();
    const monthStart = new Date(y, m, 1);
    const monthEnd = new Date(y, m + 1, 1);
    const intersectStart = start > monthStart ? start : monthStart;
    const intersectEnd = end < monthEnd ? end : monthEnd;
    const daysCovered = Math.max(0, Math.round((intersectEnd - intersectStart) / 86400000));
    if (daysCovered > 0) {
      out.push({ ym, daysCovered, monthDays, fractionCovered: daysCovered / monthDays });
    }
    cursor = new Date(y, m + 1, 1);
  }
  return out;
}

function _unitProrationCreditCF(unit, ym) {
  if (!unit || !unit.payments) return 0;
  let totalFraction = 0;
  for (const k of Object.keys(unit.payments)) {
    const p = unit.payments[k];
    if (!p || p.status !== 'free') continue;
    if (!p.waiverStart || !p.waiverEnd) continue;
    const cov = _waiverCoverageCF(p.waiverStart, p.waiverEnd);
    const match = cov.find(c => c.ym === ym);
    if (match) totalFraction += match.fractionCovered;
  }
  return Math.max(0, Math.min(1, totalFraction));
}

// ── Жилая таксономия (apt_-контракт, 2026-08) ────────────────────────────
// Локальные копии предикатов монолита (рядом с TYPE_LABELS, MONO:27028) и
// m/lib/money.js — CF не может импортировать ни то, ни другое. Держать
// байт-в-байт синхронно во всех трёх местах (grep-контракт: apt_).
function _isAptType(t) { return String(t || '').slice(0, 4) === 'apt_'; }
function _isRentableType(t) { return !t || t === 'office' || _isAptType(t); }
// Customer-facing wording: жилой юнит — «Apt» вместо «Suite», rent-строка —
// «Apartment Rent» вместо «Monthly rent». ТОЛЬКО слова: money-семантика,
// metadata и дедуп-ключи не меняются. Fail-safe: неизвестный тип ведёт себя
// как сегодня (Suite / Monthly rent).
function _unitNoun(t) { return _isAptType(t) ? 'Apt' : 'Suite'; }
function _rentLineLabel(t) { return _isAptType(t) ? 'Apartment Rent' : 'Monthly rent'; }


function unitRentCents(unit, ym) {
  const r = Number(unit.contractRent) || Number(unit.rent) || 0;
  // Опциональный ym — когда передан, применяем waiver-credit (см.
  // _unitProrationCreditCF). Без ym fallback на сырую ставку для
  // обратной совместимости (subscriptions, reports без месячного
  // контекста и т.д.).
  if (ym && r > 0) {
    const credit = _unitProrationCreditCF(unit, ym);
    if (credit > 0) return Math.round(r * (1 - credit) * 100);
  }
  return Math.round(r * 100);
}

// =========================================================================
// ===== Custom invoice number encoder ====================================
// Packs purpose / suite / billing-month / issue-date into a short string
// that's human-readable: the 3-letter month abbreviation sits right
// after the suite number so the operator can decode at a glance
// without consulting a legend.
//
//   Format (rent):      {P}-{SUITE}-{MON}{YY}-{MON}{DD}-{RAND}
//   Format (non-rent):  {P}-{SUITE}-{MON}{DD}-{RAND}
//
//   P        purpose letter: R/L/K/D/C/X
//   SUITE    suite id, alphanumeric only, upper-case
//   MON      3-letter month abbreviation (JAN..DEC), upper-case
//   YY       last two digits of year (rent-only — non-rent invoices
//            are one-off, the issued month already pins them in time)
//   DD       issue day of month, zero-padded
//   RAND     two base-36 chars for uniqueness (avoids "same day, same
//            suite" collisions that would reject the invoice)
//
// Examples:
//   R-305-MAY25-APR24-X7   = Rent, Suite 305, May 2025 rent, issued Apr 24.
//   X-427-APR20-9I         = Custom (deposit), Suite 427, issued Apr 20.
//
// Length budget: Stripe allows up to 26 chars for invoice.number.
//   Rent (4-digit suite):     1+1+4+1+5+1+5+1+2 = 21 chars ✓
//   Rent (6-char alpha suite): 23 chars ✓
// =========================================================================
// Purpose → letter prefix mapping. Each invoice number starts with
// these so the operator can tell at a glance what the charge is for.
//
//   R   = rent (manually sent)
//   RA  = rent (automatically sent by the cron)
//   L   = late fee
//   D   = security deposit  (was sharing 'X' with custom; split out so
//                            deposit invoices are visually distinct)
//   DM  = damages           (was 'D'; renamed to avoid clash with deposit)
//   K   = keys / access cards
//   C   = cleaning
//   X   = custom (one-off, not falling into any above bucket)
const PURPOSE_CODE = {
  rent: 'R', late_fee: 'L', keys: 'K',
  damages: 'DM', cleaning: 'C', custom: 'X',
  deposit: 'D',
};
const MONTH_ABBR = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN',
                    'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

// Авто-генерация 3-буквенного кода здания из ЛОКАЦИИ (город из адреса, иначе
// название). Используется когда оператор не задал building.code вручную.
// Формат адреса: "улица, ГОРОД, штат[, индекс]" → первые 3 буквы города.
function _autoBuildingCode(b) {
  if (!b) return '';
  const segs = String(b.address || '').split(',').map((s) => s.trim()).filter(Boolean);
  let city = '';
  if (segs.length >= 3) city = segs[1];        // street, CITY, state[, zip]
  else if (segs.length === 2) city = segs[0];  // CITY, state
  const src = (city || b.name || '').toUpperCase().replace(/[^A-Z]/g, '');
  return src.slice(0, 3);
}

// 3-буквенный код здания для префикса номера счёта (запрос оператора 2026-06-07).
// Приоритет: явно заданный building.code (Building Info) → иначе авто-ген из
// локации. На сверку/Stripe-matching не влияет: всё по metadata, не по строке.
function buildingInvoiceCode(b) {
  if (!b) return '';
  const explicit = String(b.code || '').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 3);
  return explicit || _autoBuildingCode(b);
}

function buildCustomInvoiceNumber({purpose, unitId, ym, auto, code}) {
  // Rent + auto-flag → "RA" prefix to distinguish cron-fired invoices
  // from manually-sent ones. All other purposes ignore the auto flag.
  let p = PURPOSE_CODE[purpose] || 'X';
  if (purpose === 'rent' && auto) p = 'RA';
  const suite = String(unitId || '').replace(/[^A-Z0-9]/gi, '').toUpperCase() || 'X';
  const now = new Date();
  // Render the issue date + time in Florida time (America/New_York —
  // automatically handles EDT vs EST for daylight savings). Previously
  // we used UTC for tz-stable matching against the cron schedule, but
  // the operator runs out of Florida and 05:33 UTC stamps for invoices
  // they actually sent at 01:33 EDT created confusion later. Local tz
  // on both date + time keeps APR29-0133 readable at a glance.
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map(p => [p.type, p.value]));
  // formatToParts returns abbreviated month text ("May"); upper-case to MAY
  // so it matches the legacy MONTH_ABBR strings we use elsewhere.
  const monthCode = (parts.month || '').toUpperCase();
  // hour:'2-digit' with hour12:false returns "24" for midnight on some
  // engines; normalize to "00".
  const hh = (parts.hour === '24') ? '00' : (parts.hour || '00');
  const issuedCode = monthCode + (parts.day || '00');
  // 24-hour HHMM stamp in Florida time — encodes when the invoice was
  // sent. Lets ops distinguish multiple invoices for the same unit on
  // the same day (e.g. cron at 09:00 vs operator manual resend at 14:30)
  // at a glance, without opening Stripe.
  const timeCode = hh + (parts.minute || '00');
  // 6-char base36 random suffix (~2.18 billion values) — replaces the
  // previous 2-char (1296 values) which had a realistic collision rate
  // under burst (e.g., cron firing across 50 units in the same minute
  // produced ~1-in-26 chance of a collision pair). 6 chars makes
  // collisions essentially impossible for any realistic workload, and
  // the 26-char Stripe invoice.number limit still accommodates the
  // wider suffix in normal cases (the length guard below peels it off
  // if the unit ID is unusually long).
  const rand = Math.random().toString(36).slice(2, 8).toUpperCase().padEnd(6, '0');

  // Build with full bits, then peel off optional segments if we exceed
  // Stripe's 26-char invoice.number limit (rare — only triggers for
  // very long suite IDs + 'RA' prefix). Order of removal preserves
  // the most informational signals: random first, then time.
  const billingPart = (purpose === 'rent' && ym && /^\d{4}-\d{2}$/.test(ym))
    ? `-${MONTH_ABBR[+ym.split('-')[1] - 1]}${ym.slice(2,4)}`
    : '';
  // Префикс кода здания (если задан) — в САМОМ начале. Stripe limit = 26 симв.;
  // при переполнении код здания отбрасывается ПОСЛЕДНИМ (после rand и time).
  const bCode = String(code || '').replace(/[^A-Z]/gi, '').toUpperCase().slice(0, 3);
  const pre = bCode ? `${bCode}-` : '';
  let n = `${pre}${p}-${suite}${billingPart}-${issuedCode}-${timeCode}-${rand}`;
  if (n.length > 26) n = `${pre}${p}-${suite}${billingPart}-${issuedCode}-${timeCode}`; // -rand
  if (n.length > 26) n = `${pre}${p}-${suite}${billingPart}-${issuedCode}`;             // -time (код здания держим — он важнее времени)
  if (n.length > 26) n = `${p}-${suite}${billingPart}-${issuedCode}-${timeCode}`;       // крайний случай (очень длинный suite) → жертвуем кодом здания (Stripe лимит)
  return n;
}

// ─── Entry 95: tenant email + Stripe error mapping ───
// Инцидент 2026-10-29 (Suite 107 / Bay Vista Dr, арендатор ZEV GLUCK): email юнита
// хранился как "ZGLUCK@VIVOHC .COM" (пробел перед .COM). Все гарды (клиент и CF)
// проверяли только /@/ — адрес дошёл до Stripe, customers.create ответил
// 400 email_invalid, StripeInvalidRequestError вылетел необработанным, onCall
// превратил его в голый "INTERNAL", и оператор не увидел, какое поле чинить.
// Здесь: нормализация + валидация email ДО Stripe и маппинг 4xx-ошибок Stripe
// в HttpsError с понятным текстом; 5xx/сеть возвращаем как есть (их ретраит клиент).
// Entry 96: нормализаторы вынесены в общий модуль functions/lib/contact.js (копия для
// телефона — m/lib/contact.js, байт-в-байт; совпадение держат check-invariants и тест).
// Здесь остаются обёртки с серверной семантикой: лимит длины и HttpsError. require
// внутри блока — tests/email-guard.test.mjs исполняет блок как есть и подставляет
// свой require.
const _contact = require('./lib/contact.js');
const _TENANT_EMAIL_RE = _contact.EMAIL_RE;

// Та же нормализация, что в клиентском _normEmail (контракт один, тест
// email-guard сверяет оба): zero-width символы убрать везде; "Имя <адрес>" →
// адрес из угловых скобок; пробелы убрать ТОЛЬКО вплотную к точке или @
// ("VIVOHC .COM", "ZGLUCK @VIVOHC" — опечатка); любой другой пробел оставить
// ("a b@c.com", "jdoe@gmail.com - Jane" НЕ склеиваем в чужой валидный адрес);
// lowercase. Не валидирует.
function _normTenantEmailCF(raw) {
  return _contact.normEmail(raw).email;
}

// Плюс запрет символов «прозы» (скобки, запятые, кавычки, ; :) — зеркало
// клиентского _emailLooksValid: "zgluck@vivohc.com(primary)" не должен уйти в Stripe.
function _isValidTenantEmail(raw) {
  const e = _normTenantEmailCF(raw);
  return !!e && e.length <= 254 && _contact.emailLooksValid(e);
}

// Возвращает нормализованный email или бросает failed-precondition с текстом,
// указывающим оператору на поле (Tenant tab) и на сам адрес как он введён.
function _assertTenantEmail(raw, where) {
  const w = where || 'invoicing';
  const email = _normTenantEmailCF(raw);
  if (!email) {
    throw new HttpsError('failed-precondition',
      `Unit has no tenant email — add one on the Tenant tab before ${w}`);
  }
  if (!_isValidTenantEmail(email)) {
    throw new HttpsError('failed-precondition',
      `Tenant email "${String(raw || '').trim()}" is not a valid address (check for spaces or typos) — fix it on the Tenant tab before ${w}`);
  }
  return email;
}

// Ошибка Stripe → HttpsError. 4xx-класс (invalid_request, card, idempotency,
// permission/auth, rate limit) получает осмысленный код и текст Stripe (его
// видит оператор в тосте). Всё остальное — StripeAPIError, StripeConnectionError
// (транзиентные 5xx/сеть), не-Stripe ошибки и уже готовые HttpsError — возвращаем
// ТЕМ ЖЕ объектом, чтобы клиентский retry-слой мог повторить вызов.
function _stripeErrToHttps(err, ctx) {
  if (!err || err instanceof HttpsError || err.httpErrorCode) return err;
  const type = String(err.type || '');
  if (!type.startsWith('Stripe')) return err;
  let code;
  switch (type) {
    case 'StripeInvalidRequestError':
      code = (err.code === 'resource_missing') ? 'not-found' : 'invalid-argument';
      break;
    case 'StripeCardError':
      code = 'failed-precondition';
      break;
    case 'StripeIdempotencyError':
      code = 'aborted';
      break;
    case 'StripePermissionError':
    case 'StripeAuthenticationError':
      code = 'permission-denied';
      break;
    case 'StripeRateLimitError':
      code = 'resource-exhausted';
      break;
    default:
      return err; // StripeAPIError / StripeConnectionError — транзиентные, отдаём как есть
  }
  const message = 'Stripe rejected the request' + (ctx ? ` (${ctx})` : '') + ': '
    + (err.message || err.code || err.type);
  // В лог — тип/код/контекст + param/requestId/status для разбора в Stripe Dashboard,
  // без err.message (там может быть email — PII-маск, аудит P2).
  logger.warn(`[stripe] ${type}${ctx ? ' (' + ctx + ')' : ''} code=${err.code || '-'} param=${err.param || '-'} requestId=${err.requestId || '-'} status=${err.statusCode || '-'} → ${code}`);
  return new HttpsError(code, message);
}
// ─── /Entry 95 ───

// =========================================================================
// ===== Stripe — Customer sync ============================================
// Ensures a Stripe Customer exists for a given tenant email. Idempotent.
// =========================================================================
exports.ensureStripeCustomer = onCall(
  {secrets: [STRIPE_SECRET_KEY], timeoutSeconds: 60, memory: '512MiB'},
  async (req) => {
    const {email: _rawEmail, name, unitId, buildingId} = req.data || {};
    await requireEditor(req.auth);
    if (!_rawEmail || !name) {
      throw new HttpsError('invalid-argument', 'email and name are required');
    }
    // Entry 95: нормализуем (пробелы/zero-width убраны, lowercase) и валидируем
    // адрес ДО Stripe; невалидный → failed-precondition с указанием на Tenant tab.
    const email = _assertTenantEmail(_rawEmail, 'connecting a Stripe customer');

    // Гард NEW- (прод-аудит 2026-08-16, п.7): не создаём и не перепривязываем
    // живого Stripe-customer под placeholder-юнит — оттуда NEW- тянется в
    // инвойсы. unitId здесь опционален: вызов без id не блокируем (fail safe).
    if (unitId && /^NEW-/.test(String(unitId).trim())) {
      throw new HttpsError('invalid-argument',
        `Unit "${unitId}" is an unsaved placeholder (NEW-…). Give the suite its real number in the editor before connecting a Stripe customer.`);
    }
    const stripe = getStripe();

    const emailLower = email.toLowerCase();
    const state = await readWorkspaceState();
    const existingId = state.stripeCustomers?.[emailLower]?.customerId;

    if (existingId) {
      try {
        const existing = await stripe.customers.retrieve(existingId);
        if (!existing.deleted) {
          return {customerId: existingId, email, name, reused: true};
        }
      } catch (err) {
        logger.warn(`[stripe] customer ${existingId} not found, re-creating`);
      }
    }

    // Stripe-side search by email. Does NOT require our workspaceId tag —
    // customers made outside our app (via Xero sync, manual Stripe Dashboard
    // entry, etc.) should still be found. We claim whichever one has a
    // non-deleted match and tag it with our metadata so future lookups are
    // instant.
    // SAFETY: sanitize email before substituting into Stripe's quoted
    // search syntax. An email containing a `"` could otherwise close
    // the string and inject extra clauses (e.g., to broaden the search
    // beyond this workspace). Same fix as the createStripeInvoice path.
    const safeEmail = String(emailLower).replace(/[\\"]/g, '');
    let search;
    try {
      search = await stripe.customers.search({
        query: `email:"${safeEmail}"`,
        limit: 5,
      });
    } catch (e) {
      throw _stripeErrToHttps(e, 'customer'); // Entry 95: 4xx Stripe → понятный HttpsError
    }
    // Prefer a customer that already has our workspace tag (cheapest).
    // SAFETY (#80): if the email matches but customer is tagged with
    // a DIFFERENT workspace, do NOT adopt it — adopting would let
    // workspace A re-tag workspace B's customer and route their next
    // invoice to A. Only adopt customers that are either untagged
    // (legitimate Xero / manual Stripe Dashboard entries) or already
    // tagged for THIS workspace. Conflicting tag → fall through to
    // create a fresh customer (Stripe allows duplicate emails).
    let customer =
      search.data.find(c => !c.deleted && c.metadata?.workspaceId === WORKSPACE_ID) ||
      search.data.find(c => !c.deleted && !c.metadata?.workspaceId) ||
      null;
    // Diagnostic: if there's a conflicting (other-workspace) match,
    // log it so admins notice cross-workspace email reuse.
    const conflictMatch = search.data.find(c => !c.deleted
      && c.metadata?.workspaceId
      && c.metadata.workspaceId !== WORKSPACE_ID);
    if (conflictMatch && !customer) {
      logger.warn(`[stripe] email ${_maskEmail(emailLower)} has Stripe customer ${conflictMatch.id} tagged for workspace "${conflictMatch.metadata.workspaceId}" — creating a NEW customer for ours instead of adopting`); // PII-маск (аудит P2)
    }

    if (customer) {
      // Adopt: if the customer isn't tagged yet, add our workspaceId + unit
      // pointer so future searches find it the fast way.
      const needsTag = customer.metadata?.workspaceId !== WORKSPACE_ID;
      if (needsTag) {
        try {
          await stripe.customers.update(customer.id, {
            metadata: {
              ...(customer.metadata || {}),
              workspaceId: WORKSPACE_ID,
              unitId: unitId || customer.metadata?.unitId || '',
              buildingId: buildingId || customer.metadata?.buildingId || '',
              source: customer.metadata?.source || 'suitesforall-adopted',
            },
          });
        } catch (err) {
          logger.warn(`[stripe] could not tag adopted customer ${customer.id}: ${err.message}`);
        }
      }
      logger.info(`[stripe] linked existing customer ${customer.id} for ${_maskEmail(emailLower)} (adopted=${needsTag})`); // PII-маск (аудит P2)
    } else {
      try {
        customer = await stripe.customers.create({
          email, name,
          metadata: {
            workspaceId: WORKSPACE_ID,
            unitId: unitId || '',
            buildingId: buildingId || '',
            source: 'suitesforall',
          },
        });
      } catch (e) {
        throw _stripeErrToHttps(e, 'customer'); // Entry 95
      }
      logger.info(`[stripe] created customer ${customer.id} for ${_maskEmail(emailLower)}`); // PII-маск (аудит P2)
    }

    await mutateWorkspaceState((s) => {
      s.stripeCustomers = s.stripeCustomers || {};
      s.stripeCustomers[emailLower] = {
        customerId: customer.id,
        name,
        updatedAt: new Date().toISOString(),
      };
    });

    return {customerId: customer.id, email, name, reused: false};
  }
);

// =========================================================================
// ===== Stripe — Create Invoice ===========================================
// Creates a one-off invoice for a specific unit + month. Uses auto_advance
// so Stripe finalizes and emails the tenant in a single call.
// =========================================================================
// Agent gateway (AGENT_API_PLAN Этап 1): тело вынесено в именованную функцию,
// чтобы та же реализация вызывалась in-process с синтетическим req
// ({auth, data}) агентского шлюза. onCall-обёртка ниже (после тела) и само
// тело не изменились.
// ─── Entry 107: депозитный ли это счёт ───
// Назначение (metadata.purpose) решает. Слово «deposit» в описании — только для
// СТАРЫХ счетов: до purpose:'deposit' депозит уходил как 'custom' + «Security
// deposit». Разовый счёт «Key card deposit» / «Pet deposit» (custom, создан после
// отсечки) и любой счёт с явным другим назначением (keys / damages / cleaning /
// late_fee / rent) — НЕ депозит: раньше дедуп блокировал такой счёт как «второй
// депозит», а вебхук invoice.paid затирал u.stripe.depositInvoice его суммой.
// ЗЕРКАЛО floor-map-editor.html (_invRowIsDeposit) — отсечка одна и та же.
const _DEPOSIT_BY_TEXT_CUTOFF_SEC = Date.UTC(2026, 10, 22) / 1000;   // 2026-11-22T00:00Z — день выката Entry 107
function _isDepositInvoiceCF(inv) {
  if (!inv) return false;
  const purpose = String((inv.metadata && inv.metadata.purpose) || '');
  if (purpose === 'deposit') return true;
  if (purpose && purpose !== 'custom') return false;
  // custom после отсечки — обычный разовый счёт. Счёт БЕЗ назначения узнаём по
  // тексту, как раньше (другого сигнала у него нет).
  if (purpose === 'custom' && (Number(inv.created) || 0) >= _DEPOSIT_BY_TEXT_CUTOFF_SEC) return false;
  return /\bdeposit\b/i.test(String(inv.description || ''));
}
// ─── /Entry 107 ───

async function _createStripeInvoiceImpl(req) {
    // Аудит 2026-07-16 (security): auth ДО rate-limit'а. Раньше счётчик
    // /rateLimits/ws_{hour} инкрементился до requireEditor — аноним мог
    // ~100 вызовами в час выжигать лимит и блокировать выставление счетов
    // всем легитимным операторам (DoS почти бесплатно). Метрим только
    // аутентифицированных редакторов.
    await requireEditor(req.auth);
    // RATE LIMIT — guard against runaway scripts / accidental loops in
    // operator UI. Two tiers:
    //   1. Per-(unit, ym) hard cap: at most N invoices per 24h. Stops
    //      a botched retry loop from inflating Stripe with duplicate
    //      drafts even before the dedupe check downstream catches it.
    //   2. Workspace-wide cap: at most M invoices per hour. Catches
    //      a wider runaway (loop hitting many units).
    // Implementation uses Firestore counters at /workspaces/{ws}/rateLimits/{key}.
    // Per-(unit, ym) is keyed on the day; workspace is keyed on the hour.
    const RL_PER_UNIT_PER_DAY = 5;
    const RL_PER_WORKSPACE_PER_HOUR = 100;
    {
      const d = new Date();
      const dayKey = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
      const hourKey = dayKey + String(d.getUTCHours()).padStart(2, '0');
      const wsCounterRef = db.doc(`workspaces/${WORKSPACE_ID}/rateLimits/ws_${hourKey}`);
      const wsCount = await db.runTransaction(async (tx) => {
        const snap = await tx.get(wsCounterRef);
        const cur = snap.exists ? (snap.data().count || 0) : 0;
        const next = cur + 1;
        if (next > RL_PER_WORKSPACE_PER_HOUR) return next;
        tx.set(wsCounterRef, { count: next, hourKey, _exp: Date.now() + 2 * 60 * 60 * 1000 });
        return next;
      });
      if (wsCount > RL_PER_WORKSPACE_PER_HOUR) {
        throw new HttpsError('resource-exhausted',
          `Workspace rate limit reached (${RL_PER_WORKSPACE_PER_HOUR}/hr). Wait until the next hour or contact support if this is unexpected.`);
      }
      // Per-unit-per-day check fires AFTER we know the unit. Defer below.
    }

    let {
      buildingId, floorId, unitId,
      ym,                                  // required only for rent invoices
      daysUntilDue,
      dueDateUnix,                         // FIXES_LOG Entry 60: опц. абсолютная due_date (Unix SECONDS), rent-only; клиент = leaseStart|1-е месяца + grace
      description: customDesc,             // visible to tenant (prefixed onto line item + header)
      privateNote,                         // hidden from tenant; stripe metadata only
      purpose,                             // 'rent' | 'late_fee' | 'keys' | 'damages' | 'cleaning' | 'custom'
      amountOverride,                      // dollars (optional — rent-purpose uses unit rent)
      // Optional client-provided tenant identity. When the client has
      // freshly-typed form values it hasn't pushed to Firestore yet, it
      // passes them here so we don't have to block on a pre-send push.
      // Firestore state still wins for security-sensitive fields (the
      // customer lookup always checks workspaceId metadata). These are
      // just a fallback for brand-new tenants that don't exist in state
      // yet.
      emailOverride,
      tenantNameOverride,
      // Idempotency key from the client (UUID generated at modal open).
      // Stripe dedupes by Idempotency-Key for 24h — duplicate sends
      // return the SAME invoice instead of creating a second one.
      idempotencyKey,
      // Optional operator-added one-off line items. Each entry:
      //   { description: string, amount: number (dollars), type?: 'one-time'|'late-fee' }
      // Combined alongside the rent + auto-bundled monthly subscriptions
      // into a SINGLE invoice. The new 3-column Invoice Generator UI
      // populates this from operator-added rows; legacy single-purpose
      // callers leave it undefined and the existing path runs unchanged.
      extraLineItems,
      // Phase 4 (roll-late-fee project): id standalone late-fee invoice'а
      // который backend должен (a) добавить как extra line на новый rent
      // invoice и (b) void'нуть после успешного finalize+send. ТОЛЬКО для
      // purpose='rent'. Validation ниже проверяет что это open late_fee
      // invoice того же customer + same unit + ym = effectiveYm − 1
      // календарно. Невалидный id → throw до создания нового invoice.
      rollInLateFeeInvoiceId,
      // System-initiated send flag — when the catch-up trigger
      // (_triggerAutoInvoiceNowIfNeeded) calls this, it passes auto:true
      // so buildCustomInvoiceNumber tags the result with the "RA-"
      // prefix (instead of plain "R-"). Operator can then read the
      // invoice number on Stripe Dashboard / our Invoices table and
      // tell at a glance whether a human or the system sent it.
      auto,
    } = req.data || {};
    // Re-audit 2026-07-16: requireEditor уже вызван в начале хендлера (до
    // rate-limit'а, security-фикс). Дублирующий вызов удалён — лишний
    // Firestore-read members-дока на каждый инвойс.

    const invPurpose = purpose || 'rent';
    // Validate idempotency key shape — Stripe accepts any string up to
    // 255 chars; we restrict to UUID-like / random tokens to prevent
    // pollution of Stripe's key namespace by malformed input.
    const safeIdempotencyKey = (typeof idempotencyKey === 'string'
      && /^[A-Za-z0-9_-]{8,128}$/.test(idempotencyKey))
      ? idempotencyKey
      : null;
    // Clamp and sanitize remaining inputs that flow into Stripe.
    // Stripe rejects out-of-range values with cryptic errors; better
    // to clamp early and surface the choice in logs.
    //
    // Late fees — это уже penalty за просроченную аренду, поэтому
    // дополнительный grace на сам fee-инвойс не нужен. Минимум и
    // дефолт обнуляются → счёт due IMMEDIATELY (Stripe принимает
    // days_until_due:0 как "due_date = now"). Для остальных purpose
    // поведение прежнее: минимум 1 день, дефолт 30 дней.
    const _isLateFee = invPurpose === 'late_fee';
    const _minDays   = _isLateFee ? 0 : 1;
    const _defDays   = _isLateFee ? 0 : 30;
    const safeDaysUntilDue = Math.max(_minDays, Math.min(365,
      Number.isFinite(+daysUntilDue) ? Math.floor(+daysUntilDue) : _defDays));
    // FIXES_LOG Entry 60 — абсолютная due_date для RENT. Клиент шлёт dueDateUnix
    // (anchor = leaseStart|1-е месяца + grace, Unix SECONDS):
    //   future anchor (> now+120с, < now+366д) → Stripe due_date (точная дата);
    //   past/now anchor (поздний выпуск) → days_until_due:0 = сразу due/past_due
    //     (решение оператора 2026-06-07);
    //   нет dueDateUnix / не rent → прежний days_until_due (safeDaysUntilDue).
    // Stripe принимает due_date ЛИБО days_until_due (не оба). collectionMethod
    // ещё не определён здесь — гейт send_invoice применяется на самом create.
    const _nowSecDue = Math.floor(Date.now() / 1000);
    const _dueAtNum  = Number.isFinite(+dueDateUnix) ? Math.floor(+dueDateUnix) : null;
    const _rentAbsDue = (invPurpose === 'rent' && _dueAtNum
        && _dueAtNum > _nowSecDue + 120 && _dueAtNum < _nowSecDue + 366 * 86400)
      ? _dueAtNum : null;
    const _rentDueNow = !!(invPurpose === 'rent' && _dueAtNum && !_rentAbsDue);
    const _dueFooter = _rentAbsDue
      ? `Payment due: ${new Date(_rentAbsDue * 1000).toISOString().slice(0, 10)}`
      : (_rentDueNow ? `Payment due: immediately (past due)` : `Payment due: within ${safeDaysUntilDue} days`);
    // Stripe invoice description has a 1500-char limit; we cap at 500
    // so the line item, custom_fields, and footer all stay readable.
    const safeCustomDesc = (typeof customDesc === 'string')
      ? customDesc.replace(/[\r\n]+/g, ' ').slice(0, 500)
      : undefined;
    const safePrivateNote = (typeof privateNote === 'string')
      ? privateNote.replace(/[\r\n]+/g, ' ').slice(0, 500)
      : undefined;

    if (!buildingId || !floorId || !unitId) {
      throw new HttpsError('invalid-argument',
        'buildingId, floorId, unitId are required');
    }
    // Гард NEW- (прод-аудит 2026-08-16, п.7): placeholder-id юнита (черновик
    // NEW-… из редактора) не должен попасть в customer-facing поля Stripe —
    // description, footer, custom field «Suite», invoice number.
    if (/^NEW-/.test(String(unitId).trim())) {
      throw new HttpsError('invalid-argument',
        `Unit "${unitId}" is an unsaved placeholder (NEW-…). Give the suite its real number in the editor first — placeholder ids must never reach a tenant-facing invoice.`);
    }

    // Only rent invoices REQUIRE a month — other types are one-off. For
    // non-rent invoices, ym is optional (we still stamp the current month
    // for metadata consistency if nothing supplied).
    if (invPurpose === 'rent' && !/^\d{4}-\d{2}$/.test(ym || '')) {
      throw new HttpsError('invalid-argument', 'For rent invoices, ym must be YYYY-MM');
    }
    const effectiveYm = ym && /^\d{4}-\d{2}$/.test(ym) ? ym : (() => {
      const d = new Date();
      return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
    })();

    // Per-(unit, ym, day) rate-limit check. Increments only on attempt;
    // a successful invoice + failure both count toward the cap so a
    // botched retry loop hitting the same unit can't keep trying.
    {
      const d = new Date();
      const dayKey = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
      const ymPart = (effectiveYm || '').replace(/[^0-9-]/g, '') || 'noym';
      const unitCounterRef = db.doc(`workspaces/${WORKSPACE_ID}/rateLimits/u_${unitId}_${ymPart}_${dayKey}`);
      const unitCount = await db.runTransaction(async (tx) => {
        const snap = await tx.get(unitCounterRef);
        const cur = snap.exists ? (snap.data().count || 0) : 0;
        const next = cur + 1;
        if (next > RL_PER_UNIT_PER_DAY) return next;
        tx.set(unitCounterRef, { count: next, unitId, ym: ymPart, dayKey, _exp: Date.now() + 48 * 60 * 60 * 1000 });
        return next;
      });
      if (unitCount > RL_PER_UNIT_PER_DAY) {
        throw new HttpsError('resource-exhausted',
          `Suite ${unitId} has reached the daily invoice limit (${RL_PER_UNIT_PER_DAY}/day for this billing month). If you genuinely need to send more, wait until tomorrow UTC or contact support.`);
      }
    }

    const stripe = getStripe();
    const state = await readWorkspaceState();
    const found = findUnit(state, {buildingId, floorId, unitId});
    if (!found) throw new HttpsError('not-found', 'Unit not found in workspace state');
    const {unit, building, floor} = found;

    // Email routing — emailOverride (when explicitly provided, non-empty)
    // WINS over unit.email. This lets the client route a specific invoice
    // to the unit's CC / second contact instead of the primary, without
    // permanently rewriting unit.email. Falls back to unit.email otherwise.
    //
    // Entry 95: выбранный адрес проходит _assertTenantEmail — нормализуется
    // (пробелы/zero-width убраны, lowercase) и валидируется ДО Stripe; пустой или
    // невалидный → failed-precondition, в тексте сам адрес и указание на Tenant tab
    // (инцидент 2026-10-29: "ZGLUCK@VIVOHC .COM" проходил гард /@/ → Stripe 400 → INTERNAL).
    //
    // Side effect: if emailOverride differs from unit.email, the
    // customer lookup below may create a SEPARATE Stripe customer for
    // that address (Stripe identifies customers by email). Acceptable
    // for the per-invoice routing use case; operator can consolidate
    // manually in Stripe Dashboard if needed.
    const email = _assertTenantEmail(
      (emailOverride != null && String(emailOverride).trim()) || unit.email || '',
      'invoicing');
    const tenantName = unit.tenant || unit.company
      || (tenantNameOverride ? String(tenantNameOverride).trim() : null)
      || 'Tenant';
    // Amount: rent invoices use the unit's configured rent; other purposes
    // must supply amountOverride (in $). Defense against $0 invoices for
    // rent (but non-rent can theoretically be any positive amount).
    let rentCents;
    if (invPurpose === 'rent') {
      // Pass ym so unitRentCents applies the waiver-credit (KNOWN_ISSUES #1).
      // Без ym старое поведение — full rent. amountOverride всё ещё имеет
      // приоритет если оператор явно указал сумму.
      rentCents = unitRentCents(unit, ym);
      if (amountOverride && Number(amountOverride) > 0) {
        rentCents = Math.round(Number(amountOverride) * 100);
      }
      if (rentCents <= 0) {
        throw new HttpsError('failed-precondition',
          'Unit has no rent amount set — add Current Rent before invoicing');
      }
    } else {
      if (!amountOverride || Number(amountOverride) <= 0) {
        throw new HttpsError('invalid-argument',
          'Non-rent invoices require amountOverride in dollars');
      }
      rentCents = Math.round(Number(amountOverride) * 100);
    }

    // Ensure Customer (inline so we don't double-RPC).
    const emailLower = email.toLowerCase();
    let customerId = state.stripeCustomers?.[emailLower]?.customerId;
    if (!customerId) {
      // SAFE: Stripe's search query syntax uses double-quoted strings.
      // Without escaping, an email containing `"` could close the
      // string and inject extra search clauses, e.g. an attacker-
      // controlled email of `x@x.com" OR metadata["workspaceId"]:"`
      // would broaden the search to other workspaces. We strip
      // backslashes and double-quotes (the only characters with
      // syntactic meaning in the query string) to guarantee the
      // email is treated as a single literal.
      const safeEmail = String(emailLower).replace(/[\\"]/g, '');
      try {
        const search = await stripe.customers.search({
          query: `email:"${safeEmail}" AND metadata["workspaceId"]:"${WORKSPACE_ID}"`,
          limit: 1,
        });
        if (search.data[0]) {
          customerId = search.data[0].id;
        } else {
          const created = await stripe.customers.create({
            email, name: tenantName,
            metadata: {workspaceId: WORKSPACE_ID, unitId, buildingId, source: 'suitesforall'},
          });
          customerId = created.id;
        }
      } catch (e) {
        throw _stripeErrToHttps(e, 'customer'); // Entry 95: 4xx Stripe → понятный HttpsError
      }
      await mutateWorkspaceState((s) => {
        s.stripeCustomers = s.stripeCustomers || {};
        s.stripeCustomers[emailLower] = {customerId, name: tenantName, updatedAt: new Date().toISOString()};
      });
    }

    // ---- Server-side duplicate guard ---------------------------------
    // Authoritative check against Stripe itself — protects against
    // double-billing even if the client's u.stripe state is stale or
    // a user races two send clicks across devices. Scope:
    //
    //   rent     → dedupe on (unit, ym)                 → one rent invoice per month
    //   deposit  → dedupe on (unit, purpose) + legacy   → one deposit per unit
    //   keys / damages / cleaning / late_fee / custom
    //            → dedupe on (unit, purpose, ym)        → one per month, per purpose
    //
    // Operators CAN still override via `allowDuplicate: true` from the
    // caller when they legitimately need a second charge of the same
    // purpose in one month (e.g. a second damage claim). We record
    // that override in metadata for audit.
    //
    // Void / uncollectible / deleted invoices are ignored — those are
    // the legitimate re-issue paths.
    const allowDup = req.data?.allowDuplicate === true;
    try {
      if (!allowDup) {
        // PRIMARY DEDUPE: targeted Stripe Search API by metadata.
        // Catches duplicates regardless of how many invoices the
        // customer has (the previous list({limit:50}) approach
        // missed dupes for high-volume tenants whose recent month
        // had > 50 invoices). Search is eventually-consistent
        // (~10s lag for new invoices), so we ALSO keep the list-50
        // fallback below for race-against-just-created cases.
        // Entry 107: депозит — только purpose 'deposit'. Новый custom-счёт со словом
        // «deposit» в описании («Key card deposit») — обычный разовый счёт и дедупится
        // как custom (unit, purpose, ym), а не как «второй депозит юнита».
        const isDepositIntent = invPurpose === 'deposit';
        let metadataDup = null;
        try {
          // Build a metadata-scoped search query. For rent: dedupe by
          // (unitId, ym, purpose). For deposit: dedupe by (unitId,
          // purpose) only (one deposit per unit, ever). For one-offs:
          // (unitId, purpose, ym).
          let q;
          if (invPurpose === 'rent') {
            q = `customer:"${customerId}" AND metadata["unitId"]:"${unitId}" AND metadata["purpose"]:"rent" AND metadata["ym"]:"${effectiveYm}"`;
          } else if (isDepositIntent) {
            q = `customer:"${customerId}" AND metadata["unitId"]:"${unitId}" AND metadata["purpose"]:"deposit"`;
          } else {
            q = `customer:"${customerId}" AND metadata["unitId"]:"${unitId}" AND metadata["purpose"]:"${invPurpose}" AND metadata["ym"]:"${effectiveYm}"`;
          }
          const searchRes = await stripe.invoices.search({ query: q, limit: 5 });
          metadataDup = (searchRes.data || []).find(inv =>
            !['void', 'uncollectible', 'deleted'].includes(inv.status));
        } catch (searchErr) {
          // Search API not available or threw — fall through to the
          // list-based dedupe. Don't fail the invoice over a
          // pre-flight check failure.
          logger.warn(`[createStripeInvoice] search-dedupe failed (continuing to list): ${searchErr.message}`);
        }
        if (metadataDup) {
          const labelFor = {
            rent: 'rent', deposit: 'deposit',
            keys: 'replacement keys', damages: 'damages',
            cleaning: 'cleaning fee', late_fee: 'late fee', custom: 'charge',
          };
          const kind = labelFor[invPurpose] || invPurpose;
          const errMonthLabel = new Date(`${effectiveYm}-01T00:00:00Z`)
            .toLocaleString('en-US', {month: 'long', year: 'numeric', timeZone: 'UTC'});
          const hint = invPurpose === 'deposit'
            ? `Suite ${unitId}`
            : `Suite ${unitId} · ${errMonthLabel}`;
          throw new HttpsError('already-exists',
            `A ${metadataDup.status} ${kind} invoice for ${hint} already exists (${metadataDup.id}). ` +
            `Void it on the Invoices tab if you need to re-issue, or use "Send reminder" to nudge the tenant. ` +
            `Pass allowDuplicate=true to override.`);
        }
        // FALLBACK: list-based scan catches invoices created in the
        // last ~10 seconds (before search index updated). Same logic
        // as before — this is now defense-in-depth, not the primary.
        const recent = await stripe.invoices.list({customer: customerId, limit: 50});
        // (isDepositIntent + customDescStr already declared in the
        // search block above — reuse them here.)
        const dup = (recent.data || []).find((inv) => {
          const m = inv.metadata || {};
          // Accept either 'suitesforall' (manual) or 'auto' (scheduler)
          // source so manual sends don't duplicate auto-generated ones.
          if (m.source !== 'suitesforall' && m.source !== 'auto') return false;
          if (String(m.unitId || '') !== String(unitId)) return false;
          if (['void', 'uncollectible', 'deleted'].includes(inv.status)) return false;
          if (invPurpose === 'rent') {
            return m.purpose === 'rent' && m.ym === effectiveYm;
          }
          if (isDepositIntent) {
            // Match any existing deposit invoice for this unit — accepts
            // both new (purpose='deposit') and legacy (purpose='custom'
            // + 'deposit' in desc, created before the Entry 107 cutoff).
            return _isDepositInvoiceCF(inv);
          }
          // For keys / damages / cleaning / late_fee / custom — same
          // (unit, purpose, ym) can only have one active invoice
          // unless operator explicitly opts in via allowDuplicate.
          return m.purpose === invPurpose && m.ym === effectiveYm;
        });
        if (dup) {
          const labelFor = {
            rent: 'rent', deposit: 'deposit',
            keys: 'replacement keys', damages: 'damages',
            cleaning: 'cleaning fee', late_fee: 'late fee', custom: 'charge',
          };
          const kind = labelFor[invPurpose] || invPurpose;
          const errMonthLabel = new Date(`${effectiveYm}-01T00:00:00Z`)
            .toLocaleString('en-US', {month: 'long', year: 'numeric', timeZone: 'UTC'});
          const hint = invPurpose === 'deposit'
            ? `Suite ${unitId}`
            : `Suite ${unitId} · ${errMonthLabel}`;
          throw new HttpsError('already-exists',
            `A ${dup.status} ${kind} invoice for ${hint} already exists (${dup.id}). ` +
            `Void it on the Invoices tab if you need to re-issue, or use "Send reminder" to nudge the tenant. ` +
            `Pass allowDuplicate=true to override.`);
        }
      }
    } catch (err) {
      // If it's our HttpsError, rethrow. Otherwise log and continue —
      // this dedupe check is defense-in-depth, not a hard requirement.
      if (err && err.httpErrorCode) throw err;
      logger.warn(`[createStripeInvoice] dup-check failed (continuing): ${err.message}`);
    }

    // ---- Phase 4 (roll-late-fee): валидация carryover candidate -------
    // Если клиент передал rollInLateFeeInvoiceId, проверяем что это open
    // late_fee invoice того же customer + same unit + correct prevYm.
    // Невалидные id → throw HttpsError (а не silent skip), чтобы оператор
    // сразу увидел проблему. ТОЛЬКО для purpose='rent'. После создания
    // нового invoice (ниже) добавится synthetic line item + сам standalone
    // void'нётся после finalize + send.
    let _rollInRecord = null;
    if (rollInLateFeeInvoiceId && invPurpose === 'rent') {
      if (typeof rollInLateFeeInvoiceId !== 'string' || !/^in_[A-Za-z0-9]+$/.test(rollInLateFeeInvoiceId)) {
        throw new HttpsError('invalid-argument',
          'rollInLateFeeInvoiceId must be a Stripe invoice id (in_…)');
      }
      // prevYm = effectiveYm − 1 календарно (UTC-safe).
      const _ey = +effectiveYm.slice(0, 4);
      const _em = +effectiveYm.slice(5, 7);
      const _pd = new Date(Date.UTC(_ey, _em - 2, 1));
      const _prevYm = `${_pd.getUTCFullYear()}-${String(_pd.getUTCMonth() + 1).padStart(2, '0')}`;
      let _rollInInv;
      try {
        _rollInInv = await stripe.invoices.retrieve(rollInLateFeeInvoiceId);
      } catch (e) {
        throw new HttpsError('not-found',
          `Roll-in late-fee invoice ${rollInLateFeeInvoiceId} not found in Stripe: ${e.message}`);
      }
      const _meta = _rollInInv.metadata || {};
      const _rollInCustomer = typeof _rollInInv.customer === 'string'
        ? _rollInInv.customer
        : (_rollInInv.customer && _rollInInv.customer.id);
      if (_rollInCustomer !== customerId) {
        throw new HttpsError('permission-denied',
          `Roll-in invoice ${_rollInInv.id} belongs to a different customer (${_rollInCustomer} vs ${customerId})`);
      }
      if (String(_meta.unitId || '') !== String(unitId)) {
        throw new HttpsError('failed-precondition',
          `Roll-in invoice ${_rollInInv.id} is for unit ${_meta.unitId || '(none)'}, not ${unitId}`);
      }
      if (_meta.purpose !== 'late_fee') {
        throw new HttpsError('failed-precondition',
          `Roll-in invoice ${_rollInInv.id} has purpose '${_meta.purpose || '(none)'}', expected 'late_fee'`);
      }
      if (_meta.ym !== _prevYm) {
        throw new HttpsError('failed-precondition',
          `Roll-in invoice ${_rollInInv.id} is for month '${_meta.ym || '(none)'}', expected '${_prevYm}' (anchor ${effectiveYm} − 1)`);
      }
      if (_rollInInv.status !== 'open') {
        throw new HttpsError('failed-precondition',
          `Roll-in invoice ${_rollInInv.id} has status '${_rollInInv.status}', expected 'open' (paid / void / uncollectible cannot be rolled in)`);
      }
      _rollInRecord = {
        id: _rollInInv.id,
        amountCents: _rollInInv.total || 0,
        prevYm: _prevYm,
      };
      logger.info(`[roll-late-fee] validated rollin ${_rollInInv.id} for unit=${unitId} prevYm=${_prevYm} amount=${_rollInInv.total} cents`);
    }

    // ---- Human-readable invoice copy ----------------------------------
    // Three separate fields on the Stripe invoice end up in different
    // spots on the tenant-facing PDF + email. Purpose (rent/late_fee/...)
    // decides the wording.
    const [year, month] = effectiveYm.split('-');
    const monthLabel = new Date(`${effectiveYm}-01T00:00:00Z`).toLocaleString('en-US', {month: 'long', timeZone: 'UTC'});
    const addressLine = building.address || building.name || '';
    const floorLabel = floor.name || `Floor ${floor.number || ''}`;
    const nowIso = new Date().toISOString().slice(0, 10);
    // Use the validated/clamped values computed earlier (safeDaysUntilDue,
    // safeCustomDesc, safePrivateNote). The `daysDue` and `customDesc`
    // / `privateNote` aliases below are kept so downstream string
    // interpolations and metadata writes continue to work unchanged.
    const daysDue = safeDaysUntilDue;
    customDesc = safeCustomDesc;
    privateNote = safePrivateNote;

    // Purpose-specific copy — keeps the invoice PDF self-explanatory.
    const PURPOSE_COPY = {
      rent:      {label: 'Monthly rent',     verb: 'Rent for' },
      late_fee:  {label: 'Late fee',         verb: 'Late fee for'},
      keys:      {label: 'Replacement keys', verb: 'Replacement keys for'},
      damages:   {label: 'Damages',          verb: 'Damages for'},
      cleaning:  {label: 'Cleaning fee',     verb: 'Cleaning fee for'},
      deposit:   {label: 'Security deposit', verb: 'Security deposit for'},
      custom:    {label: 'Service charge',   verb: 'Service charge for'},
    };
    // apt_-контракт: у жилого юнита клиент видит «Apt» и «Apartment Rent».
    // Только rent-purpose меняет label; verb «Rent for» нейтрален и общий.
    const unitNoun = _unitNoun(unit.type);
    const copy = (invPurpose === 'rent' && _isAptType(unit.type))
      ? {label: _rentLineLabel(unit.type), verb: PURPOSE_COPY.rent.verb}
      : (PURPOSE_COPY[invPurpose] || PURPOSE_COPY.custom);

    // Top-of-invoice header.
    // EVERY invoice — rent or not — now includes the human-readable
    // period in its title. For rent it's the billing month; for
    // one-off charges (keys, damages, cleaning, etc.) it's the month
    // the charge was issued, so the operator never has to guess
    // "which month was that key charge from?" when scanning Stripe.
    const topSummary = customDesc
      ? `${copy.label}: ${customDesc} — ${unitNoun} ${unitId} · ${monthLabel} ${year}`
      : (invPurpose === 'rent'
        ? `${copy.label} — ${unitNoun} ${unitId} · ${monthLabel} ${year}`
        : `${copy.label} — ${unitNoun} ${unitId} · ${monthLabel} ${year}`);

    // Line-item description in charges table. Always stamp the period
    // so the PDF line reads e.g. "Replacement keys for April 2026 —
    // Suite A4, 123 Main St" instead of a bare "Replacement keys".
    const lineDesc = invPurpose === 'rent'
      ? `${copy.verb} ${monthLabel} ${year} — ${unitNoun} ${unitId}${addressLine ? ', ' + addressLine : ''}`
      : (customDesc
          ? `${copy.label}: ${customDesc} — ${monthLabel} ${year} · ${unitNoun} ${unitId}${addressLine ? ', ' + addressLine : ''}`
          : `${copy.verb} ${monthLabel} ${year} — ${unitNoun} ${unitId}${addressLine ? ', ' + addressLine : ''}`);

    // Footer: bottom-of-PDF context. Extra line appended later if
    // auto-charge is active for this invoice (see collectionMethod
    // routing below) — tenant sees an explicit heads-up about what
    // will happen if they save their card.
    //
    // Landlord line is workspace-configurable — operator's personal
    // address (tony@al-en.com) was leaking onto every tenant invoice.
    // Reads from state.settings.invoiceLandlordEmail / invoiceLandlordName
    // with a sensible business default (finance@kiwi-rentals.com /
    // SuitesForAll) so existing deployments don't break and a fresh
    // workspace doesn't expose a personal address by accident.
    const _wsSettings = (state && state.settings) || {};
    const landlordEmail = String(_wsSettings.invoiceLandlordEmail || 'finance@kiwi-rentals.com').trim();
    const landlordName  = String(_wsSettings.invoiceLandlordName  || 'SuitesForAll').trim();
    const footerParts = [
      `Property: ${addressLine}${floorLabel ? ` · ${floorLabel}` : ''}`,
      `${unitNoun}: ${unitId}`,
      invPurpose === 'rent' ? `Billing period: ${monthLabel} ${year}` : `Charge type: ${copy.label}`,
      `Invoice issued: ${nowIso}`,
      _dueFooter,                          // Entry 60: точная дата для rent, иначе «within N days»
      `Landlord: ${landlordName}${landlordEmail ? ' · ' + landlordEmail : ''}`,
    ];

    // Pre-create the invoice item so it attaches to the invoice we make next.
    // Linking them upfront (not relying on the "pending items sweep") keeps
    // other concurrent invoice runs for the same customer from snatching
    // our line item.
    // Custom invoice number — encodes purpose / suite / month / issue date
    // so the operator can decode at a glance from Stripe Dashboard but a
    // tenant sees an opaque string. Must be set on a DRAFT invoice (Stripe
    // rejects number changes after finalization), so we create draft →
    // set number → finalize.
    // Auto flag forwards to buildCustomInvoiceNumber so system-initiated
    // sends get the "RA-" prefix (vs operator-initiated plain "R-").
    // Coerce to bool — clients sometimes send 'true' (string) or 1.
    const isAuto = (auto === true || auto === 'true' || auto === 1);
    const _invBldg = (state.buildings || []).find((x) => x && x.id === buildingId);
    const customNumber = buildCustomInvoiceNumber({purpose: invPurpose, unitId, ym: effectiveYm, auto: isAuto, code: buildingInvoiceCode(_invBldg)});

    // Auto-charge routing. Three inputs matter:
    //   1. Workspace-level auto-charge toggle (settings.autoInvoice.autoCharge)
    //   2. Per-unit override (unit.autoCharge: 'on' | 'off' | undefined)
    //   3. THIS invoice's autoPayConsent flag — the operator must tick a
    //      checkbox confirming the tenant agreed to auto-pay before we
    //      silently save their card. Without that consent, we fall back
    //      to plain send_invoice with NO save_default_payment_method.
    //
    // If (workspace auto-charge ON or per-unit ON) AND customer has a
    // saved default payment method → charge_automatically (no email,
    // Stripe debits card on due date).
    //
    // If (workspace auto-charge ON or per-unit ON) AND no saved PM AND
    // operator captured autoPayConsent → send_invoice + save_default_payment_method,
    // so the next invoice can auto-charge.
    //
    // Otherwise → plain send_invoice, no card saving.
    const autoPayConsent = req.data?.autoPayConsent === true;
    let collectionMethod = 'send_invoice';
    let paymentSettings = null;
    let autoChargeReason = 'none';
    try {
      const wsCfg = (state.settings && state.settings.autoInvoice) || {};
      const wsEnabled = wsCfg.autoCharge === true;
      const unitOverride = unit.autoCharge;   // 'on' | 'off' | undefined (inherit)
      const effectiveOn = unitOverride === 'on'
        || (unitOverride !== 'off' && wsEnabled);
      // Tenant-level persistent consent (captured on a prior invoice
      // or recorded in the rent roll) unlocks save-PM flow for future
      // invoices without re-asking the operator every time.
      const tenantPersistedConsent = !!(unit.autoPayConsent && unit.autoPayConsent.acceptedAt);
      const hasConsent = autoPayConsent || tenantPersistedConsent;
      if (effectiveOn) {
        // Check the customer's saved payment method
        const cust = await stripe.customers.retrieve(customerId);
        const dpm = cust && cust.invoice_settings && cust.invoice_settings.default_payment_method;
        if (dpm) {
          collectionMethod = 'charge_automatically';
          autoChargeReason = 'existing-pm';
          logger.info(`[auto-charge] ${unitId}/${effectiveYm}: using saved PM ${dpm}`);
        } else if (hasConsent) {
          // Customer hasn't paid yet — first invoice. Operator confirmed
          // the tenant authorized auto-pay, so save card after this payment.
          paymentSettings = { save_default_payment_method: 'on_confirmation' };
          autoChargeReason = 'consent-save-pm';
          logger.info(`[auto-charge] ${unitId}/${effectiveYm}: consent captured, will save on confirmation`);
        } else {
          autoChargeReason = 'consent-missing';
          logger.info(`[auto-charge] ${unitId}/${effectiveYm}: auto-charge enabled but no consent; sending plain invoice`);
        }
      }
    } catch (e) {
      logger.warn(`[auto-charge] ${unitId}: routing check failed, falling back to send_invoice — ${e.message}`);
    }

    // Append an explicit auto-debit notice to the footer so the tenant
    // sees on their invoice PDF / email what will happen + how to opt
    // out. We only add save-PM flow when consent was captured upstream
    // (operator-level checkbox or prior tenant-level consent stamp),
    // so if this text appears it means the tenant already agreed.
    let footerWithAutoCharge = footerParts.join(' · ');
    if (paymentSettings && paymentSettings.save_default_payment_method === 'on_confirmation') {
      footerWithAutoCharge += '\n\n⚡ AUTO-PAY AUTHORIZED: You authorized auto-pay for future monthly rent invoices. Paying this invoice will save your payment method; future rent invoices will be charged automatically on the due date. To revoke this authorization, reply to this email or contact your landlord.';
    } else if (collectionMethod === 'charge_automatically') {
      footerWithAutoCharge += '\n\n⚡ Your card on file will be automatically charged on the due date. To update your payment method or opt out, reply to this email or contact your landlord.';
    }
    const footerText = footerWithAutoCharge;

    // Stripe SDK accepts a per-call `idempotencyKey` option (second arg)
    // — distinct from request body. Stripe stores the key for 24h and
    // returns the same response on duplicate calls. This is the
    // industry-standard defence against double-charge bugs from network
    // retries, double-clicks, or client-side glitches.
    const stripeReqOpts = safeIdempotencyKey
      ? { idempotencyKey: safeIdempotencyKey }
      : undefined;

    let invoice;
    try {
      invoice = await stripe.invoices.create({
        customer: customerId,
        auto_advance: false,                // we control the finalize sequence
        collection_method: collectionMethod,
        // Entry 60: due_date (rent, future anchor) ЛИБО days_until_due. Никогда оба.
        ...(collectionMethod === 'send_invoice'
            ? (_rentAbsDue ? { due_date: _rentAbsDue }
               : (_rentDueNow ? { days_until_due: 0 } : { days_until_due: daysDue }))
            : {}),
        ...(paymentSettings ? { payment_settings: paymentSettings } : {}),
        description: topSummary,
        footer: footerText,
        pending_invoice_items_behavior: 'exclude',
        // Every invoice shows Suite + Billing month + Charge type — the
        // three facts the tenant (and operator auditing later) needs to
        // decode what they're paying for at a glance. Stripe caps
        // custom_fields at 4, so Property is only included when it fits.
        custom_fields: ([
          {name: unitNoun,         value: String(unitId)},
          {name: 'Charge type',    value: copy.label},
          {name: 'Billing month',  value: `${monthLabel} ${year}`},
          ...(addressLine ? [{name: 'Property', value: addressLine}] : []),
        ]).slice(0, 4),
        metadata: {
          source: 'suitesforall',
          workspaceId: WORKSPACE_ID,
          buildingId, floorId, unitId,
          ym: effectiveYm,
          purpose: invPurpose,
          suite: String(unitId),
          billingMonth: `${year}-${month}`,
          customNumber,
          ...(allowDup ? {duplicateOverride: 'true'} : {}),
          ...(req.data?.autoPayConsent === true ? {autoPayConsent: 'true'} : {}),
          // Private note is kept in metadata only — visible to the operator
          // in Stripe Dashboard, NEVER rendered on the tenant's PDF/email.
          ...(privateNote ? {privateNote: String(privateNote).slice(0, 500)} : {}),
          // Phase 4 (roll-late-fee): cross-reference на standalone invoice,
          // late-fee которого был перенесён сюда. Reporting (Phase 5) и
          // operator-debug используют этот линк.
          ...(_rollInRecord ? { rolledInLateFeeFrom: _rollInRecord.id } : {}),
        },
      }, stripeReqOpts);

      await stripe.invoiceItems.create({
        customer: customerId,
        invoice: invoice.id,
        amount: rentCents,
        currency: 'usd',
        description: lineDesc,
        metadata: {
          source: 'suitesforall',
          purpose: invPurpose,
          suite: String(unitId),
          billingMonth: `${year}-${month}`,
        },
      });
    } catch (e) {
      throw _stripeErrToHttps(e, 'invoice'); // Entry 95: 4xx Stripe → понятный HttpsError
    }

    // Additional monthly services (parking, cleaning, conference room,
    // etc.) — added as separate Stripe invoice line items so the
    // tenant sees the breakdown on their PDF / hosted page. Only fires
    // for rent invoices (other purposes are one-off charges and don't
    // bundle services). Only frequency='monthly' services are auto-
    // added; one-time / hourly / daily services need explicit billing.
    if (invPurpose === 'rent' && Array.isArray(unit.additionalServices)) {
      for (const svc of unit.additionalServices) {
        const freq = svc?.frequency || 'monthly';
        const amt  = +svc?.amount || 0;
        // Gate on the per-tenant flags. The master switch (`active`) means
        // the service is signed up for; `autoInvoice` opts it into the
        // automatic monthly billing flow. Both must be true; inactive or
        // manual-only services are billed by other paths.
        if (!svc?.active) continue;
        if (!svc?.autoInvoice) continue;
        if (freq !== 'monthly' || amt <= 0) continue;
        try {
          await stripe.invoiceItems.create({
            customer: customerId,
            invoice: invoice.id,
            amount: Math.round(amt * 100),
            currency: 'usd',
            description: String(svc.name || 'Additional service').slice(0, 250),
            metadata: {
              source: 'suitesforall',
              purpose: 'service',
              serviceId: String(svc.id || ''),
              suite: String(unitId),
              billingMonth: `${year}-${month}`,
            },
          });
        } catch (svcErr) {
          // Per-service failure shouldn't kill the entire invoice. Log
          // and continue — at worst the tenant gets the rent line only
          // and operator can retry the service line manually in
          // Stripe Dashboard.
          logger.warn(`[createStripeInvoice] service line "${svc.name}" failed: ${svcErr.message}`);
        }
      }
    }

    // Operator-added extra line items (from the new Invoice Generator
    // UI's "+ Add charge" rows). Each is added as a separate Stripe
    // invoice item attached to the same invoice.id, so the tenant
    // sees one combined PDF with: rent line + monthly subscriptions
    // (auto) + custom one-off charges (operator). Validates each entry
    // before sending — bad rows are skipped with a logger warning, never
    // halting the whole invoice. Caps the count at 30 so a runaway
    // client can't blow Stripe's per-invoice line limit.
    if (Array.isArray(extraLineItems) && extraLineItems.length > 0) {
      const items = extraLineItems.slice(0, 30);
      let added = 0;
      for (const item of items) {
        try {
          if (!item || typeof item !== 'object') continue;
          const desc = String(item.description || '').replace(/[\r\n]+/g, ' ').slice(0, 250).trim();
          const amt = +item.amount || 0;
          if (!desc) { logger.warn('[createStripeInvoice] extra line missing description, skipped'); continue; }
          if (amt <= 0 || !Number.isFinite(amt)) { logger.warn(`[createStripeInvoice] extra line "${desc}" has bad amount ${amt}, skipped`); continue; }
          const cents = Math.round(amt * 100);
          // type='advance' (FIXES_LOG Entry 30) — это дополнительный месяц
          // в multi-month advance prepayment. Для Stripe это просто extra
          // rent line; metadata.purpose='rent_advance' помечает её как
          // часть multi-month flow (полезно для аналитики и для cron
          // Stripe Search дедупа — см. ниже).
          const itemType = (item.type === 'late-fee' ? 'late_fee'
                           : item.type === 'advance' ? 'rent_advance'
                           : item.type === 'recurring' ? 'service'
                           : 'custom');
          await stripe.invoiceItems.create({
            customer: customerId,
            invoice: invoice.id,
            amount: cents,
            currency: 'usd',
            description: desc,
            metadata: {
              source: 'suitesforall',
              purpose: itemType,
              suite: String(unitId),
              billingMonth: `${year}-${month}`,
              extraLine: 'true',
            },
          });
          added++;
        } catch (lineErr) {
          logger.warn(`[createStripeInvoice] extra line "${item?.description}" failed: ${lineErr.message}`);
        }
      }
      if (added > 0) logger.info(`[createStripeInvoice] added ${added} extra line items to ${invoice.id}`);
    }

    // Phase 4 (roll-late-fee): synthetic late-fee line для carryover.
    // Creates ТОЛЬКО после успешной валидации (_rollInRecord set above).
    // Если invoiceItems.create fails — abort'аем весь invoice (delete draft)
    // и throw — operator ожидал carryover, неполный invoice = misleading
    // PDF. Original standalone остаётся untouched (мы НЕ void'нули его
    // ни на этой ветке, ни выше — void произойдёт ниже только после
    // успешного finalize+send).
    if (_rollInRecord) {
      try {
        const _prevLabel = new Date(`${_rollInRecord.prevYm}-01T00:00:00Z`)
          .toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
        await stripe.invoiceItems.create({
          customer: customerId,
          invoice: invoice.id,
          amount: _rollInRecord.amountCents,
          currency: 'usd',
          description: `Late fee carryover — ${_prevLabel}`.slice(0, 250),
          metadata: {
            source: 'suitesforall',
            purpose: 'late_fee',
            suite: String(unitId),
            billingMonth: _rollInRecord.prevYm,
            ym: _rollInRecord.prevYm,
            rolledInFromInvoiceId: _rollInRecord.id,
            extraLine: 'true',
          },
        });
        logger.info(`[roll-late-fee] added carryover line $${(_rollInRecord.amountCents / 100).toFixed(2)} from ${_rollInRecord.id} to draft ${invoice.id}`);
      } catch (rollErr) {
        logger.error(`[roll-late-fee] failed to add carryover line to ${invoice.id}: ${rollErr.message}`);
        try {
          await stripe.invoices.del(invoice.id);
          logger.info(`[roll-late-fee] deleted draft ${invoice.id} after carryover-line failure`);
        } catch (delErr) {
          logger.warn(`[roll-late-fee] post-rollback delete of ${invoice.id} also failed: ${delErr.message}`);
        }
        throw new HttpsError('internal',
          `Failed to add late-fee carryover line. New invoice voided. Original standalone ${_rollInRecord.id} untouched. Error: ${rollErr.message}`);
      }
    }

    // Set the custom number. If it collides (extremely unlikely because of
    // the 2-char random suffix), regenerate once with a fresh suffix.
    try {
      await stripe.invoices.update(invoice.id, {number: customNumber});
    } catch (err) {
      if (err.code === 'resource_already_exists' || /already.*exists/i.test(err.message || '')) {
        const retry = buildCustomInvoiceNumber({purpose: invPurpose, unitId, ym: effectiveYm, auto: isAuto, code: buildingInvoiceCode((state.buildings || []).find((x) => x && x.id === buildingId))});
        logger.warn(`[stripe] invoice number ${customNumber} collided; retrying with ${retry}`);
        await stripe.invoices.update(invoice.id, {number: retry});
      } else {
        // Custom number is nice-to-have, not blocking. Log and keep going
        // with Stripe's auto-generated number.
        logger.warn(`[stripe] could not set custom invoice number: ${err.message}`);
      }
    }

    let finalized;
    try {
      finalized = await stripe.invoices.finalizeInvoice(invoice.id);
    } catch (e) {
      throw _stripeErrToHttps(e, 'finalize'); // Entry 95
    }
    let sent = finalized;
    if (collectionMethod === 'charge_automatically') {
      // Stripe auto-charges the saved payment method on finalize.
      // No sendInvoice call needed (there's no hosted page for the
      // tenant to pay — the card is debited automatically). If the
      // charge fails, the invoice goes past_due and Stripe's built-in
      // Smart Retry kicks in (default 4 retries over 3 weeks).
      logger.info(`[stripe] ${finalized.id} finalized with charge_automatically — card will be charged by Stripe`);
    } else {
      try {
        sent = await stripe.invoices.sendInvoice(finalized.id);
      } catch (err) {
        logger.warn(`[stripe] sendInvoice for ${finalized.id} failed: ${err.message}`);
      }
    }

    // Phase 4 (roll-late-fee): после успешного finalize+send консолидатора
    // void'им исходный standalone late-fee инвойс — он теперь дубль.
    // Если void упадёт (редкий API outage), НЕ роняем всю операцию:
    // консолидатор уже разослан/снят, иначе оператор увидит late fee
    // дважды. _rollInVoidStatus прокидывается в return — клиент покажет
    // предупреждение если void не удался.
    let _rollInVoidStatus = null;
    if (_rollInRecord) {
      try {
        await stripe.invoices.voidInvoice(_rollInRecord.id);
        try {
          // Stripe metadata.update делает partial-merge — добавляем
          // cross-reference на консолидатор без затирания исходных
          // metadata (suite/ym/purpose/source).
          await stripe.invoices.update(_rollInRecord.id, {
            metadata: {
              rolledIntoInvoiceId: sent.id,
              rolledIntoYm: effectiveYm,
              rolledIntoAt: new Date().toISOString(),
            },
          });
        } catch (_metaErr) {
          logger.warn(`[roll-late-fee] void succeeded for ${_rollInRecord.id} but metadata stamp failed: ${_metaErr.message}`);
        }
        _rollInVoidStatus = {ok: true};
        logger.info(`[roll-late-fee] voided standalone ${_rollInRecord.id}, rolled into ${sent.id}`);
      } catch (voidErr) {
        _rollInVoidStatus = {ok: false, error: voidErr.message};
        logger.error(`[roll-late-fee] void FAILED for ${_rollInRecord.id} (consolidator ${sent.id} already sent): ${voidErr.message}`);
      }
    }

    // Mirror invoice ID into unit.stripe for quick lookups and UI badges.
    // Only the most recent RENT invoice sets lastInvoiceYm (that's what the
    // Payments matrix cares about). Non-rent charges are tracked separately
    // in u.stripe.extraInvoices so they don't skew month-to-month rent view.
    await mutateWorkspaceState((s) => {
      const f = findUnit(s, {buildingId, floorId, unitId});
      if (!f) return;
      f.unit.stripe = f.unit.stripe || {};
      f.unit.stripe.customerId = customerId;
      // Entry 107: пара lastInvoiceId + lastInvoiceYm описывает ОДИН rent-счёт.
      // Раньше lastInvoiceId писался для любого назначения, lastInvoiceYm — только
      // для rent: после оплаченного разового счёта (ключи, пеня, custom) канон
      // (_isMonthSettled) читал месяц последней ренты как stripe-paid при открытом
      // rent-счёте. Не-rent счета живут в extraInvoices и пару не трогают.
      if (invPurpose === 'rent') {
        f.unit.stripe.lastInvoiceId = sent.id;
        f.unit.stripe.lastInvoiceYm = effectiveYm;
      } else {
        f.unit.stripe.extraInvoices = f.unit.stripe.extraInvoices || [];
        f.unit.stripe.extraInvoices.unshift({
          id: sent.id,
          purpose: invPurpose,
          amount: rentCents / 100,
          created: Math.floor(Date.now() / 1000),
          description: customDesc || copy.label,
        });
        // Cap at 20 so the array doesn't grow unbounded over years
        if (f.unit.stripe.extraInvoices.length > 20) {
          f.unit.stripe.extraInvoices = f.unit.stripe.extraInvoices.slice(0, 20);
        }
      }
      // Persist auto-pay consent on the unit when operator captured it
      // for the first time — future invoices can auto-charge without
      // re-asking. Stamp sourced-by + timestamp for audit.
      if (autoPayConsent && !(f.unit.autoPayConsent && f.unit.autoPayConsent.acceptedAt)) {
        f.unit.autoPayConsent = {
          acceptedAt: new Date().toISOString(),
          acceptedBy: req.auth?.token?.email || req.auth?.uid || 'operator',
          source: 'send-invoice-modal',
          firstInvoiceId: sent.id,
        };
      }
    });

    return {
      invoiceId: sent.id,
      hostedUrl: sent.hosted_invoice_url,
      status: sent.status,
      amount: rentCents,
      customerId,
      // Phase 4 (roll-late-fee): возвращаем результат void'а исходного
      // standalone late-fee инвойса, чтобы клиент мог показать
      // «Late fee carryover applied · standalone N voided» или, если
      // void не удался, предупреждение «consolidator sent but standalone
      // N still open — review manually».
      ...(_rollInRecord ? {
        rolledInLateFee: {
          fromInvoiceId: _rollInRecord.id,
          amount: _rollInRecord.amountCents,
          voided: _rollInVoidStatus?.ok === true,
          voidError: _rollInVoidStatus?.error || null,
        },
      } : {}),
    };
}
exports.createStripeInvoice = onCall({secrets: [STRIPE_SECRET_KEY]}, _createStripeInvoiceImpl);

// =========================================================================
// ===== Stripe — Start Auto-Pay ===========================================
// Returns a Stripe Checkout Session URL for a monthly subscription. Tenant
// visits the URL, saves an ACH account or card, and Stripe activates the
// subscription. Stripe then charges on the 1st of every month and fires
// invoice.payment_succeeded → our webhook → Payments matrix updates.
// =========================================================================
exports.startAutoPay = onCall(
  {secrets: [STRIPE_SECRET_KEY]},
  async (req) => {
    const {buildingId, floorId, unitId, successUrl, cancelUrl} = req.data || {};
    await requireEditor(req.auth);

    if (!buildingId || !floorId || !unitId) {
      throw new HttpsError('invalid-argument',
        'buildingId, floorId, unitId are required');
    }

    const stripe = getStripe();
    const state = await readWorkspaceState();
    const found = findUnit(state, {buildingId, floorId, unitId});
    if (!found) throw new HttpsError('not-found', 'Unit not found');
    const {unit, building} = found;

    // Гард NEW- (прод-аудит 2026-08-16, п.7): черновой suite-id не должен
    // уехать в название подписки Checkout («Monthly rent — … · Suite NEW-…»).
    if (/^NEW-/.test(String(unitId).trim())) {
      throw new HttpsError('invalid-argument',
        `Unit "${unitId}" is an unsaved placeholder (NEW-…). Give the suite its real number in the editor before enabling autopay.`);
    }

    // Entry 96: тот же гейт, что в createStripeInvoice / ensureStripeCustomer (Entry 95) —
    // адрес нормализуется и проверяется ДО Stripe; иначе «ZGLUCK@VIVOHC .COM» долетал
    // бы до customers.create и возвращался оператору голым INTERNAL.
    const email = _assertTenantEmail(unit.email, 'starting AutoPay');
    const tenantName = unit.tenant || unit.company || 'Tenant';
    const rentCents = unitRentCents(unit);
    if (rentCents <= 0) throw new HttpsError('failed-precondition', 'Rent amount missing');

    // Ensure Stripe Customer — ключ state.stripeCustomers: нормализованный email
    // (lowercase, без пробелов у точки/@), тот же, что пишет ensureStripeCustomer.
    let customerId = state.stripeCustomers?.[email]?.customerId;
    if (!customerId) {
      let created;
      try {
        created = await stripe.customers.create({
          email, name: tenantName,
          metadata: {workspaceId: WORKSPACE_ID, unitId, buildingId, source: 'suitesforall'},
        });
      } catch (e) {
        throw _stripeErrToHttps(e, 'customer'); // Entry 96: 4xx Stripe → понятный HttpsError, не INTERNAL
      }
      customerId = created.id;
      await mutateWorkspaceState((s) => {
        s.stripeCustomers = s.stripeCustomers || {};
        s.stripeCustomers[email] = {customerId, name: tenantName, updatedAt: new Date().toISOString()};
      });
    }

    // Create a Checkout Session. mode='subscription' with inline price_data
    // avoids having to maintain a Stripe Price catalog per unit.
    // Entry 96: 4xx Stripe при создании Checkout (выключенный способ оплаты, кривой
    // customer…) — понятный HttpsError вместо голого INTERNAL (.catch ниже).
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer: customerId,
      payment_method_types: ['card', 'us_bank_account'],  // ACH (cheaper) + card fallback
      line_items: [{
        price_data: {
          currency: 'usd',
          product_data: {
            name: `${_rentLineLabel(unit.type)} — ${building.name || building.address || ''} · ${_unitNoun(unit.type)} ${unitId}`,
          },
          unit_amount: rentCents,
          recurring: {interval: 'month'},
        },
        quantity: 1,
      }],
      subscription_data: {
        metadata: {
          source: 'suitesforall',
          workspaceId: WORKSPACE_ID,
          buildingId, floorId, unitId,
        },
      },
      success_url: successUrl || 'https://suitesforall.web.app/?autopay=ok',
      cancel_url:  cancelUrl  || 'https://suitesforall.web.app/?autopay=cancel',
      metadata: {
        source: 'suitesforall',
        workspaceId: WORKSPACE_ID,
        buildingId, floorId, unitId,
      },
    }).catch((e) => { throw _stripeErrToHttps(e, 'checkout'); });

    return {checkoutUrl: session.url, customerId};
  }
);

// =========================================================================
// ===== Stripe — List invoices ===========================================
// Pages through Stripe invoices for this workspace and returns a compact
// shape the UI can render as a Stripe-Dashboard-style table. Filtering
// and status-bucketing happens client-side because Stripe's filter API
// doesn't support all our needs (e.g., metadata.source).
// =========================================================================
// Фильтр «наши» инвойсы + маппер Stripe-инвойса в компактную строку UI. Вынесены
// из listStripeInvoices (поведение 1-в-1), чтобы agent gateway строил тот же
// снимок инвойсов для канон-предиката money.js (isMonthSettled) без дублирования.
function _stripeInvoiceIsOurs(inv) {
  // Авто-счета (source:'auto') — тоже наши. Без 'auto' в фильтре список
  // и история юнита их не показывают (инцидент 2026-07: авто-счета невидимы).
  // ПЛЮС прячем пустые $0-артефакты backfill-бага (total===0 && 0 строк):
  // это не настоящие счета (Stripe их не даёт void/delete), они захламляют
  // список/историю и ложно красят месяц «paid».
  const src = inv.metadata && inv.metadata.source;
  if (!(!inv.metadata || !src || src === 'suitesforall' || src === 'auto')) return false;
  const total = Number(inv.total ?? inv.amount_due ?? 0);
  const lineCount = inv.lines?.total_count ?? (inv.lines?.data?.length ?? 0);
  if (total === 0 && lineCount === 0) return false;
  return true;
}
function _stripeInvoiceToRow(inv, now) {
  const customer = (typeof inv.customer === 'object') ? inv.customer : null;
  // Derive "past due" client-friendly bucket
  const isPastDue = inv.status === 'open' && inv.due_date && inv.due_date < now;
  return {
    id: inv.id,
    number: inv.number || inv.id,
    status: inv.status,
    bucket: isPastDue ? 'past_due' : inv.status,
    total: (inv.total || 0) / 100,
    amountRemaining: (inv.amount_remaining || 0) / 100,
    amountPaid: (inv.amount_paid || 0) / 100,
    currency: (inv.currency || 'usd').toUpperCase(),
    customerId: typeof inv.customer === 'string' ? inv.customer : customer?.id,
    customerName: customer?.name || inv.customer_name || '',
    customerEmail: customer?.email || inv.customer_email || '',
    description: inv.description || '',
    created: inv.created ? inv.created * 1000 : null,
    dueDate: inv.due_date ? inv.due_date * 1000 : null,
    hostedUrl: inv.hosted_invoice_url || null,
    pdfUrl: inv.invoice_pdf || null,
    metadata: inv.metadata || {},
  };
}
async function _listStripeInvoicesImpl(req) {
    await requireEditor(req.auth);
    const {limit, startingAfter, status, customer, lean} = req.data || {};
    const stripe = getStripe();
    const args = {
      limit: Math.min(Math.max(+limit || 50, 1), 100),
    };
    // expand:['data.customer'] дотягивает ПОЛНЫЙ объект клиента на КАЖДЫЙ инвойс —
    // это ~5с на 100 инвойсов (замер 2026-06-05: 7 страниц = 28с). Карте/бейджам
    // он НЕ нужен: имя/email/id клиента уже есть на самом инвойсе
    // (customer_name / customer_email / customer-string) — фоллбэки ниже их берут.
    // lean=true (префетч карты + per-unit бейджи) → пропускаем expand → ~1с/стр.
    // Без lean (если кому-то нужен актуальный клиент) поведение прежнее.
    if (!lean) args.expand = ['data.customer'];
    if (startingAfter) args.starting_after = startingAfter;
    if (status && ['draft','open','paid','uncollectible','void'].includes(status)) {
      args.status = status;
    }
    // Targeted fetch — when caller has a Stripe customer id, scope the
    // listing to that customer. This is essential for unit Finance tabs:
    // the workspace-wide "last 100 invoices" cache only covers a few days
    // on busy accounts, so older invoices for a given tenant fall off.
    // A customer-scoped call returns ALL invoices for that tenant up to
    // the limit, regardless of how many other invoices the workspace has
    // sent in between. Stripe customer ids look like "cus_…"; ignore
    // anything else to avoid passing junk through.
    if (typeof customer === 'string' && /^cus_[A-Za-z0-9]+$/.test(customer)) {
      // SCOPE CHECK — without this, an editor could pass any cus_ id
      // (e.g., obtained from another workspace's exposed Stripe data)
      // and our function would dutifully list invoices for that
      // customer, leaking unrelated billing info. Verify the customer
      // is one we actually know in this workspace's state.
      const state = await readWorkspaceState();
      let known = false;
      // Path 1: customer appears in any unit's stripe.customerId
      outer: for (const b of (state.buildings || [])) {
        for (const f of (b.floors || [])) {
          for (const u of (f.units || [])) {
            if (u?.stripe?.customerId === customer) { known = true; break outer; }
          }
        }
      }
      // Path 2: customer in the email→customerId mapping
      if (!known && state.stripeCustomers) {
        for (const k of Object.keys(state.stripeCustomers)) {
          if (state.stripeCustomers[k]?.customerId === customer) { known = true; break; }
        }
      }
      // Path 3: last resort — fetch the customer and check workspace
      // metadata. Costs a Stripe round-trip, so skip if not needed.
      if (!known) {
        try {
          const stripe = getStripe();
          const cust = await stripe.customers.retrieve(customer);
          if (cust && !cust.deleted && cust.metadata?.workspaceId === WORKSPACE_ID) {
            known = true;
          }
        } catch (e) {
          // Treat retrieval failure as "not known" — fail closed.
          logger.warn(`[listStripeInvoices] customer ${customer} retrieve failed: ${e.message}`);
        }
      }
      if (!known) {
        throw new HttpsError('permission-denied',
          `Customer ${customer} is not in this workspace`);
      }
      args.customer = customer;
    }
    const page = await stripe.invoices.list(args);
    const now = Math.floor(Date.now() / 1000);
    const rows = page.data
      .filter(_stripeInvoiceIsOurs)
      .map(inv => _stripeInvoiceToRow(inv, now));
    return {
      rows,
      hasMore: page.has_more,
      nextCursor: page.has_more ? page.data[page.data.length - 1].id : null,
    };
}
exports.listStripeInvoices = onCall({secrets: [STRIPE_SECRET_KEY]}, _listStripeInvoicesImpl);

// =========================================================================
// ===== Stripe — Resend invoice (manual reminder) ========================
// Triggers Stripe to send the invoice email again. Called from the A/R
// Aging "Send reminder" quick-action and the bulk reminder button.
// =========================================================================
async function _stripeResendInvoiceImpl(req) {
    await requireEditor(req.auth);
    const {invoiceId, customerId} = req.data || {};
    if (!invoiceId && !customerId) {
      throw new HttpsError('invalid-argument', 'Either invoiceId or customerId is required');
    }
    const stripe = getStripe();
    try {
      let targetInvoiceId = invoiceId;

      // Fallback path: no invoiceId → auto-discover the most recent OPEN
      // invoice for the customer. Handles the case where the client only
      // has u.stripe.customerId but no u.stripe.lastInvoiceId (e.g.
      // invoices created outside the app, imported via reconcile, etc.).
      if (!targetInvoiceId) {
        const openInvs = await stripe.invoices.list({
          customer: customerId,
          status: 'open',
          limit: 10,
        });
        if (!openInvs.data.length) {
          throw new HttpsError('failed-precondition',
            `No open invoices for this customer. Create an invoice first, or use Reconcile to link existing ones.`);
        }
        // Most recent first — Stripe sorts list() by created desc by default.
        targetInvoiceId = openInvs.data[0].id;
        logger.info(`[stripeResend] auto-discovered invoice ${targetInvoiceId} for customer ${customerId}`);
      }

      const inv = await stripe.invoices.retrieve(targetInvoiceId);
      if (inv.status !== 'open') {
        throw new HttpsError('failed-precondition', `Invoice is ${inv.status} — only "open" invoices can be re-sent`);
      }
      const sent = await stripe.invoices.sendInvoice(targetInvoiceId);
      logger.info(`[stripeResend] ${targetInvoiceId} → email re-sent`);
      return {
        invoiceId: targetInvoiceId,
        status: sent.status,
        hostedUrl: sent.hosted_invoice_url || null,
        autoDiscovered: !invoiceId,
      };
    } catch (err) {
      if (err.httpErrorCode) throw err;
      logger.error('[stripeResend] failed:', err.message, err.stack);
      throw new HttpsError('internal', `Resend failed: ${err.message || err}`);
    }
}
exports.stripeResendInvoice = onCall({secrets: [STRIPE_SECRET_KEY]}, _stripeResendInvoiceImpl);

// =========================================================================
// ===== Stripe — Void or delete an invoice ================================
// Client calls this with just invoiceId. We retrieve the invoice to see
// its current status and route to the right Stripe action:
//
//   draft              → stripe.invoices.del()         (invoice disappears)
//   open, past_due,    → stripe.invoices.voidInvoice() (marked void, kept)
//   uncollectible
//   paid               → refuse (requires refund flow, not delete)
//   void               → no-op, already void
//
// This keeps the API surface tiny (one callable) and protects callers
// from guessing Stripe's status rules. Returns { invoiceId, action,
// status } so the client knows what actually happened and can update
// its local cache accordingly.
// =========================================================================
async function _voidOrDeleteStripeInvoiceImpl(req) {
    await requireEditor(req.auth);
    const {invoiceId} = req.data || {};
    if (!invoiceId) {
      throw new HttpsError('invalid-argument', 'invoiceId is required');
    }
    // RATE LIMIT (аудит P2 2026-07-03) — void/delete уничтожает Stripe-счёт
    // (open→void, draft→delete); runaway при компрометации = массовое
    // обнуление выставленных счетов. unitId в req.data НЕТ (только после
    // retrieve из metadata) → ограничиваем ТОЛЬКО per-workspace ярусом,
    // 40/hr. До Stripe-вызова.
    await _rateLimitMoneyCallable('void', '', 40, 0);
    const stripe = getStripe();
    const actor = req.auth?.token?.email || req.auth?.uid || 'unknown';
    // Helper to log every void/delete to the workspace audit collection.
    // Best-effort — never block the underlying Stripe action on audit
    // write failure.
    const writeAudit = async (action, payload) => {
      try {
        await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
          ts: admin.firestore.FieldValue.serverTimestamp(),
          actor,
          actorUid: req.auth?.uid || null,
          action: 'invoice.' + action,
          source: 'voidOrDeleteStripeInvoice',
          invoiceId,
          ...payload,
        });
      } catch (e) {
        logger.warn('[voidOrDelete] audit write failed: ' + e.message);
      }
    };
    try {
      const inv = await stripe.invoices.retrieve(invoiceId);
      const status = inv.status;
      const meta = inv.metadata || {};
      const auditCtx = {
        unitId: meta.unitId || '',
        ym: meta.ym || '',
        amount: ((inv.total || 0) / 100),
        before: { status, amountPaid: ((inv.amount_paid || 0) / 100) },
      };

      if (status === 'paid') {
        throw new HttpsError('failed-precondition',
          'Paid invoices cannot be deleted — use the Refund flow instead.');
      }
      if (status === 'void') {
        // Idempotent: repeated calls after a void are fine, just tell caller.
        return {invoiceId, action: 'noop', status: 'void'};
      }
      if (status === 'draft') {
        const del = await stripe.invoices.del(invoiceId);
        logger.info(`[voidOrDelete] ${invoiceId} deleted (was draft)`);
        await writeAudit('deleted', {
          ...auditCtx,
          after: { status: 'deleted' },
          note: `Deleted draft invoice ${invoiceId} for Suite ${meta.unitId || '?'}` + (meta.ym ? ` · ${meta.ym}` : ''),
        });
        return {invoiceId, action: 'deleted', status: del.deleted ? 'deleted' : 'draft'};
      }
      // open / past_due / uncollectible → void
      const voided = await stripe.invoices.voidInvoice(invoiceId);
      logger.info(`[voidOrDelete] ${invoiceId} voided (was ${status})`);
      await writeAudit('voided', {
        ...auditCtx,
        after: { status: voided.status || 'void' },
        note: `Voided ${status} invoice ${invoiceId} for Suite ${meta.unitId || '?'}` + (meta.ym ? ` · ${meta.ym}` : ''),
      });
      return {invoiceId, action: 'voided', status: voided.status};
    } catch (err) {
      if (err.httpErrorCode) throw err;
      logger.error('[voidOrDelete] failed:', err.message, err.stack);
      // Audit the failure too — operator clicked Void, we couldn't, that
      // matters for forensic investigation.
      await writeAudit('void-failed', { note: 'Failure: ' + err.message });
      throw new HttpsError('internal', `Void/Delete failed: ${err.message || err}`);
    }
}
exports.voidOrDeleteStripeInvoice = onCall({secrets: [STRIPE_SECRET_KEY]}, _voidOrDeleteStripeInvoiceImpl);

// =========================================================================
// ===== Stripe — Mark invoice paid out of band ===========================
// Когда оператор отметил оплату нестрайповым методом (чек / cash / wire /
// ACH вне Stripe) через Manual Payment Modal, и для этого месяца ЕСТЬ
// open Stripe-инвойс — нужно сказать Stripe «этот invoice оплачен другим
// способом, статус paid, но money через Stripe не пришли».
//
// Без этого вызова получаем drift: local ledger (u.payments[ym].paid=true)
// и Stripe ledger (invoice.status='open') расходятся, что ломает Invoice
// report KPIs, collection rate, и payment receipts клиенту.
//
// Stripe API: stripe.invoices.pay(id, {paid_out_of_band: true})
// Поведение: invoice статус → paid, Stripe рассылает receipt-email, no
// money movement through Stripe, no fee charged. Это industry-standard
// способ (Yardi / AppFolio / QuickBooks / Xero все делают так же).
//
// Idempotent: если invoice уже paid — возвращает {action:'noop'} без
// повторного API-вызова. Если void/uncollectible — fails-loud (нельзя
// «оплатить» voided invoice — оператор должен resend новый).
//
// Audit: пишет в /workspaces/{id}/audit с action='invoice.mark-paid-oob'.
// =========================================================================
async function _markInvoicePaidOutOfBandImpl(req) {
    await requireEditor(req.auth);
    const {invoiceId, suiteId, ym, paymentMethod, paidAt, note} = req.data || {};
    if (!invoiceId) {
      throw new HttpsError('invalid-argument', 'invoiceId is required');
    }
    // RATE LIMIT (аудит P2 2026-07-03) — OOB-mark-paid переводит счёт в
    // paid без движения денег через Stripe (пишет леджер + Stripe-статус);
    // runaway = массовое ложное «оплачено». Капы как у скидки: 40/hr на
    // workspace, 5/сутки на юнит (suiteId — best-effort, может быть пустым
    // для legacy-вызовов → тогда только per-workspace ярус). До Stripe.
    await _rateLimitMoneyCallable('oob', suiteId, 40, 5);
    const stripe = getStripe();
    const actor = req.auth?.token?.email || req.auth?.uid || 'unknown';

    const writeAudit = async (action, payload) => {
      try {
        await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
          ts: admin.firestore.FieldValue.serverTimestamp(),
          actor,
          actorUid: req.auth?.uid || null,
          action: 'invoice.' + action,
          source: 'markInvoicePaidOutOfBand',
          invoiceId,
          ...payload,
        });
      } catch (e) {
        logger.warn('[markPaidOOB] audit write failed: ' + e.message);
      }
    };

    try {
      const inv = await stripe.invoices.retrieve(invoiceId);
      const status = inv.status;
      const meta = inv.metadata || {};
      const auditCtx = {
        unitId: meta.unitId || suiteId || '',
        ym: meta.ym || ym || '',
        amount: ((inv.total || 0) / 100),
        paymentMethod: paymentMethod || 'unknown',
        before: { status, amountPaid: ((inv.amount_paid || 0) / 100) },
      };

      // Idempotent — already paid, just confirm.
      if (status === 'paid') {
        await writeAudit('mark-paid-oob-noop', {
          ...auditCtx,
          note: `Invoice already paid (idempotent noop)` + (note ? ` · ${note}` : ''),
        });
        return {invoiceId, action: 'noop', status: 'paid', alreadyPaid: true};
      }

      // Cannot mark paid: voided invoices are dead, uncollectible is
      // semantically already-written-off (mark-paid would un-resolve it).
      if (status === 'void') {
        throw new HttpsError('failed-precondition',
          'Voided invoice cannot be marked paid — issue a new invoice instead.');
      }
      if (status === 'uncollectible') {
        throw new HttpsError('failed-precondition',
          'Uncollectible invoice cannot be marked paid — restore it first or issue a new one.');
      }

      // Draft: finalize first so it has a number + becomes a real invoice.
      // Then pay. (Stripe rejects pay() on draft.)
      let payTarget = inv;
      if (status === 'draft') {
        logger.info(`[markPaidOOB] ${invoiceId} was draft — finalizing first`);
        payTarget = await stripe.invoices.finalizeInvoice(invoiceId);
      }

      // Mark paid out of band: invoice → status='paid', no Stripe fee, no
      // money movement through Stripe. The receipt-email behaviour is
      // controlled by the customer's email_settings on the invoice (Stripe
      // sends receipt automatically when paid event fires).
      const paid = await stripe.invoices.pay(invoiceId, {
        paid_out_of_band: true,
      });

      logger.info(`[markPaidOOB] ${invoiceId} marked paid (was ${status}, method=${paymentMethod || 'unknown'})`);
      await writeAudit('mark-paid-oob', {
        ...auditCtx,
        after: { status: paid.status || 'paid', amountPaid: ((paid.amount_paid || 0) / 100) },
        note: `Marked paid OOB · Suite ${meta.unitId || suiteId || '?'}` +
          (meta.ym || ym ? ` · ${meta.ym || ym}` : '') +
          (paymentMethod ? ` · via ${paymentMethod}` : '') +
          (paidAt ? ` · paidAt=${paidAt}` : '') +
          (note ? ` · ${note}` : ''),
      });

      return {
        invoiceId,
        action: 'marked-paid-oob',
        status: paid.status,
        wasStatus: status,
        amount: ((paid.total || 0) / 100),
        amountPaid: ((paid.amount_paid || 0) / 100),
      };
    } catch (err) {
      if (err.httpErrorCode) throw err;
      logger.error('[markPaidOOB] failed:', err.message, err.stack);
      await writeAudit('mark-paid-oob-failed', { note: 'Failure: ' + err.message });
      throw new HttpsError('internal', `Mark paid OOB failed: ${err.message || err}`);
    }
}
exports.markInvoicePaidOutOfBand = onCall({secrets: [STRIPE_SECRET_KEY]}, _markInvoicePaidOutOfBandImpl);

// =========================================================================
// ===== Stripe — Discount an open invoice (credit note) ==================
// Сценарий «сломался лифт» (docs/invoice-discount-design-2026-07-03.md §1/§4):
// скидка на УЖЕ выставленный ОТКРЫТЫЙ счёт БЕЗ void + перевыставления.
// Механика — Stripe credit note: уменьшает amount_due, номер счёта и
// hosted-ссылка арендатора живут дальше, штампы lastInvoiceId/lastInvoiceYm
// не трогаются вовсе (инвариант Entry 71 даже не задействуется).
//
// v1-границы (утверждены Tony 2026-07-03):
//   - только status='open' (paid → отказ: post-payment кредит = реальный
//     возврат денег, отдельный флоу с отдельным одобрением);
//   - строго < 100% (счёт с amount_due=0 переходит в paid через
//     НЕслушаемый invoice.paid — леджер завис бы open навсегда;
//     полный comp месяца = существующий waiver-флоу «free month»);
//   - только одномесячные rent-счета: metadata.ym есть, advance-маркеров
//     нет (кредит на advance-якорь ломает экономику всех покрытых месяцев).
//
// Идемпотентность: перед create — creditNotes.list по инвойсу; своя
// не-void кредит-нота (metadata-отпечаток source+unitId+ym) уже есть →
// возвращаем её и дописываем леджер, если запись скидки потерялась.
// Повторный клик / сетевой ретрай клиента безопасен.
//
// Запись в леджер — СИНХРОННО здесь же, не через вебхук (credit_note.created
// не слушается — и не должен, событие уходит в default→ignored). Строго
// strip-aware: mutateWorkspaceState + _writePaymentV2-зеркало под
// _stateIfSyncV2-гейтом (Entry 70: запись в u.payments внутри mutate БЕЗ
// зеркала под strip = тихий no-op). Плюс audit-док + u.outreach[].
// =========================================================================
exports.stripeDiscountInvoice = onCall(
  {secrets: [STRIPE_SECRET_KEY], timeoutSeconds: 60},
  async (req) => {
    const authInfo = await requireEditor(req.auth);
    const {invoiceId, unitId, ym, mode, value, reason, emailTenant = true} = req.data || {};

    // ── Валидация параметров (до любого Stripe-вызова) ──────────────────
    if (!invoiceId || !unitId || !ym) {
      throw new HttpsError('invalid-argument', 'invoiceId, unitId and ym are required');
    }
    if (!/^\d{4}-\d{2}$/.test(String(ym))) {
      throw new HttpsError('invalid-argument', 'ym must be YYYY-MM');
    }
    if (mode !== 'percent' && mode !== 'fixed') {
      throw new HttpsError('invalid-argument', "mode must be 'percent' or 'fixed'");
    }
    const numValue = +value;
    if (!Number.isFinite(numValue) || numValue <= 0) {
      throw new HttpsError('invalid-argument', 'value must be a positive number');
    }
    if (mode === 'percent' && numValue >= 100) {
      // 100%-запрет (v1): полный comp месяца — через waiver-флоу.
      throw new HttpsError('invalid-argument',
        '100% discount is not allowed — use the Waive (free month) flow instead');
    }
    const reasonText = String(reason || '').trim();
    if (!reasonText) {
      throw new HttpsError('invalid-argument', 'reason is required (non-empty)');
    }

    // RATE LIMIT (аудит P2 2026-07-03) — credit note = вывод денег со счёта;
    // runaway при скомпрометированной сессии = бесконтрольные скидки. Капы
    // чуть НИЖЕ invoice-капа (createStripeInvoice: 100/hr, 5/unit/day),
    // потому что скидка — редкая ручная операция «сломался лифт», а не
    // массовая рассылка: 40/hr на workspace, 5/сутки на юнит. Инкремент
    // ДО Stripe-вызова (ловим ретрай-луп до создания кредит-нот).
    // NB: лимит стоит ПЕРЕД идемпотентной проверкой (:2456), поэтому
    // повторный вызов по уже-заскидированному инвойсу ТОЖЕ расходует
    // токен (вернёт 'noop-existing', денег не двигает — безопасно; при
    // ретрай-цикле упрётся в 5/сутки и отдаст resource-exhausted).
    await _rateLimitMoneyCallable('disc', unitId, 40, 5);

    const stripe = getStripe();
    const actor = authInfo.email || req.auth?.uid || 'unknown';

    // Audit-хелпер — best-effort, как в voidOrDeleteStripeInvoice: сбой
    // записи аудита никогда не блокирует сам флоу.
    const writeAudit = async (action, payload) => {
      try {
        await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
          ts: admin.firestore.FieldValue.serverTimestamp(),
          actor,
          actorUid: req.auth?.uid || null,
          actorRole: authInfo.role || null,
          action: 'invoice.' + action,
          source: 'stripeDiscountInvoice',
          invoiceId,
          unitId: String(unitId),
          ym: String(ym),
          ...payload,
        });
      } catch (e) {
        logger.warn('[discount] audit write failed: ' + e.message);
      }
    };

    try {
      // ── Инвойс наш? Одномесячный rent? ─────────────────────────────────
      const inv = await stripe.invoices.retrieve(invoiceId);
      const meta = inv.metadata || {};
      if (meta.source !== 'suitesforall' && meta.source !== 'auto') {
        throw new HttpsError('failed-precondition',
          `Invoice ${invoiceId} is not a SuitesForAll invoice (source="${meta.source || ''}")`);
      }
      if (String(meta.unitId || '') !== String(unitId)) {
        throw new HttpsError('failed-precondition',
          `Invoice ${invoiceId} belongs to unit "${meta.unitId || '?'}", not "${unitId}"`);
      }
      if (String(meta.ym || '') !== String(ym)) {
        // metadata.ym обязан присутствовать и совпадать — иначе это не
        // одномесячный rent-счёт за запрошенный месяц.
        throw new HttpsError('failed-precondition',
          `Invoice ${invoiceId} is not a single-month rent invoice for ${ym} (metadata.ym="${meta.ym || ''}")`);
      }
      if ((meta.purpose || '') !== 'rent') {
        throw new HttpsError('failed-precondition',
          `Only rent invoices can be discounted in v1 (purpose="${meta.purpose || ''}")`);
      }
      const buildingId = meta.buildingId || '';
      const floorId = meta.floorId || '';
      if (!buildingId || !floorId) {
        throw new HttpsError('failed-precondition',
          `Invoice ${invoiceId} metadata missing buildingId/floorId — cannot route the ledger write`);
      }
      // ВАЖНО: status-гейт стоит НИЖЕ idempotency-проверки (после блока
      // prior) — иначе replay/backfill после crash-after-CN недостижим для
      // уже оплаченного счёта (adversarial-ревью, finding 4b).

      // ── Advance-маркеры (Entry 30): строки rent_advance → отказ ────────
      // Строки инвойса пейджируем полностью (у advance-пакетов их > 10).
      {
        let after = null;
        for (let page = 0; page < 10; page++) {
          const res = await stripe.invoices.listLineItems(invoiceId,
            {limit: 100, ...(after ? {starting_after: after} : {})});
          for (const ln of (res.data || [])) {
            if (ln?.metadata?.purpose === 'rent_advance') {
              throw new HttpsError('failed-precondition',
                `Invoice ${invoiceId} is a multi-month advance invoice — discounting advance anchors is not supported in v1`);
            }
          }
          const last = res.data && res.data[res.data.length - 1];
          after = (res.has_more && last?.id) ? last.id : null;
          if (!after) break;
        }
      }

      // ── State: юнит существует + advance-штампы (paidVia='stripe-advance')
      // на любом месяце, указывающие на ЭТОТ инвойс → тоже advance-якорь.
      const state = await readWorkspaceState();
      const found = findUnit(state, {buildingId, floorId, unitId});
      if (!found) {
        throw new HttpsError('not-found',
          `Unit ${unitId} (${buildingId}/${floorId}) not found in workspace state`);
      }
      for (const sy of Object.keys(found.unit.payments || {})) {
        const sp = found.unit.payments[sy];
        if (sp && sp.paidVia === 'stripe-advance'
            && (sp.stripeInvoiceId === invoiceId || sp.stripe?.invoiceId === invoiceId)) {
          throw new HttpsError('failed-precondition',
            `Invoice ${invoiceId} anchors a multi-month advance prepayment (${sy}) — not supported in v1`);
        }
      }

      // ── Запись в леджер (общая для create-пути и idempotent-backfill) ──
      // Синхронно, strip-aware. u.payments[ym] НЕ пересобирается — discount-
      // поля spread'ятся ПОВЕРХ существующего rec (все прежние поля живут).
      const applyLedger = async (creditNote, ctx) => {
        let unitFoundInMutate = false;
        let recForMirror = null; // rec, захваченный ВНУТРИ mutate (паттерн reconcile appliedRows)
        await mutateWorkspaceState((s) => {
          unitFoundInMutate = false; // сброс на transaction-retry мутатора
          recForMirror = null;
          const f = findUnit(s, {buildingId, floorId, unitId});
          if (!f) return;
          unitFoundInMutate = true;
          const u = f.unit;
          u.payments = u.payments || {};
          const rec = (u.payments[ym] && typeof u.payments[ym] === 'object') ? u.payments[ym] : {};
          u.payments[ym] = {
            ...rec,
            wasDiscounted: true,
            discountAmount: ctx.discountAmount,
            discountPct: ctx.discountPct,
            originalAmount: ctx.originalAmount,
            discountReason: reasonText,
            discountBy: actor,
            discountAt: ctx.atIso,
            discountCreditNoteId: creditNote.id,
            discountInvoiceId: invoiceId,
          };
          recForMirror = u.payments[ym];
          // Activity-trail — как у webhook'а: idempotency через scan по
          // creditNoteId (повторный вызов / backfill не дублирует запись).
          u.outreach = u.outreach || [];
          const hasPriorOutreach = u.outreach.some(
            (e) => e && e.kind === 'discount' && e.creditNoteId === creditNote.id
          );
          if (!hasPriorOutreach) {
            u.outreach.push({
              ts: ctx.atIso,
              kind: 'discount',
              note: `Discount $${ctx.discountAmount.toLocaleString()}` +
                (ctx.discountPct != null ? ` (${ctx.discountPct}%)` : '') +
                ` applied to ${ym} — ${reasonText} — by ${actor}`,
              by: actor,
              byEmail: actor,
              ym,
              amount: ctx.discountAmount,
              invoiceId,
              creditNoteId: creditNote.id,
            });
            while (u.outreach.length > 100) u.outreach.shift();
          }
        });
        if (!unitFoundInMutate) {
          // Кредит-нота уже в Stripe, а юнит исчез между проверкой и txn —
          // теоретический случай; фиксируем в audit, не глотаем молча.
          await writeAudit('discount-ledger-miss', {
            creditNoteId: creditNote.id,
            note: `Credit note ${creditNote.id} created but unit ${unitId} not found for ledger write — backfill via repeat call`,
          });
          return false;
        }
        // Entry 70: зеркало per-payment дока ОБЯЗАТЕЛЬНО — под strip монолит
        // ре-стрипится и building-зеркало выкидывает u.payments, поэтому
        // зеркалим rec, ЗАХВАЧЕННЫЙ внутри mutate (свежее re-read его уже
        // не увидит — тот же silent-no-op класс, что Entry 70). Паттерн
        // reconcileStripeInvoices appliedRows[].rec.
        try {
          const syncState = await _stateIfSyncV2();
          if (syncState && recForMirror) {
            await _writePaymentV2(buildingId, floorId, unitId, ym, recForMirror);
          }
        } catch (e) {
          logger.warn(`[discount] mirror-v2 failed for ${unitId}/${ym}: ${e.message}`);
        }
        return true;
      };

      // ── Идемпотентность: наша кредит-нота уже существует? ──────────────
      const existing = await stripe.creditNotes.list({invoice: invoiceId, limit: 100});
      const prior = (existing.data || []).find((cn) => cn && cn.status !== 'void'
        && cn.metadata && cn.metadata.source === 'suitesforall'
        && String(cn.metadata.unitId || '') === String(unitId)
        && String(cn.metadata.ym || '') === String(ym));
      if (prior) {
        const priorAmount = (prior.total || 0) / 100;
        const priorPct = prior.metadata.discountPct !== undefined && prior.metadata.discountPct !== ''
          ? +prior.metadata.discountPct : null;
        // Backfill state, если запись скидки в леджере потерялась/не дописалась.
        const curRec = found.unit.payments?.[ym];
        let ledgerBackfilled = false;
        if (!curRec || curRec.discountCreditNoteId !== prior.id) {
          // originalAmount восстанавливаем из текущего инвойса: open →
          // remaining+credit; paid → amount_paid+credit (что было бы к оплате).
          const backOriginal = inv.status === 'open'
            ? ((inv.amount_remaining || 0) + (prior.total || 0)) / 100
            : ((inv.amount_paid != null ? inv.amount_paid : 0) + (prior.total || 0)) / 100;
          ledgerBackfilled = await applyLedger(prior, {
            discountAmount: priorAmount,
            discountPct: Number.isFinite(priorPct) ? priorPct : null,
            originalAmount: backOriginal,
            atIso: prior.created ? new Date(prior.created * 1000).toISOString() : new Date().toISOString(),
          });
          if (ledgerBackfilled) {
            await writeAudit('discounted', {
              creditNoteId: prior.id,
              amount: priorAmount,
              reason: reasonText,
              note: `Idempotent replay: existing credit note ${prior.id} returned, ledger backfilled`,
            });
          }
        }
        logger.info(`[discount] ${invoiceId}: existing credit note ${prior.id} returned (idempotent), backfilled=${ledgerBackfilled}`);
        return {
          invoiceId,
          creditNoteId: prior.id,
          action: 'noop-existing',
          alreadyDiscounted: true,
          discountAmount: priorAmount,
          discountPct: Number.isFinite(priorPct) ? priorPct : null,
          ledgerBackfilled,
        };
      }

      // ── Status-гейт (после idempotency: replay на paid-счёте легален) ──
      if (inv.status !== 'open') {
        throw new HttpsError('failed-precondition',
          `Only open invoices can be discounted (status="${inv.status}")` +
          (inv.status === 'paid' ? ' — post-payment credit is a refund flow, not supported in v1' : ''));
      }

      // ── Повторное чтение статуса ПРЯМО перед create (гонка с autoPay) ──
      const fresh = await stripe.invoices.retrieve(invoiceId);
      if (fresh.status !== 'open') {
        throw new HttpsError('failed-precondition',
          `Invoice ${invoiceId} is no longer open (status="${fresh.status}") — likely just paid; discount aborted`);
      }
      const remainingCents = fresh.amount_remaining != null ? +fresh.amount_remaining : 0;
      const computedCents = mode === 'percent'
        ? Math.round(remainingCents * numValue / 100)
        : Math.round(numValue * 100);
      if (!(computedCents > 0)) {
        throw new HttpsError('invalid-argument',
          `Computed discount is $0 (value=${numValue}, mode=${mode})`);
      }
      if (computedCents >= remainingCents) {
        // Покрывает и fixed=полная сумма, и percent→округление до 100%.
        throw new HttpsError('invalid-argument',
          `Discount ($${(computedCents / 100).toFixed(2)}) must be strictly below the amount remaining ` +
          `($${(remainingCents / 100).toFixed(2)}) — full comp goes through the Waive (free month) flow`);
      }
      const discountPct = mode === 'percent' ? numValue : null;
      const discountAmount = computedCents / 100;
      const originalAmount = remainingCents / 100;
      const atIso = new Date().toISOString();

      // ── Кредит-нота. reason у Stripe — закрытый enum (duplicate/fraudulent/
      // order_change/product_unsatisfactory); свободный текст — memo+metadata.
      const cn = await stripe.creditNotes.create({
        invoice: invoiceId,
        lines: [{
          type: 'custom_line_item',
          description: `Discount — ${reasonText}`.slice(0, 250),
          quantity: 1,
          unit_amount: computedCents,
        }],
        memo: reasonText.slice(0, 500),
        reason: 'order_change',
        // email_type: 'credit_note' → Stripe сам шлёт арендатору PDF с memo.
        email_type: emailTenant === false ? 'none' : 'credit_note',
        metadata: {
          source: 'suitesforall',
          workspaceId: WORKSPACE_ID,
          unitId: String(unitId),
          ym: String(ym),
          discountPct: discountPct == null ? '' : String(discountPct),
          discountAmount: String(discountAmount),
          by: actor,
        },
      }, {
        // Конкурентный double-click: Stripe-side дедуп (паттерн :1314) —
        // два overlapping-вызова не создадут две кредит-ноты. Sequential
        // повтор ловится fingerprint-проверкой выше.
        idempotencyKey: `sfa-discount-${invoiceId}-${unitId}-${ym}`,
      });
      logger.info(`[discount] ${invoiceId}: credit note ${cn.id} created ` +
        `($${discountAmount}${discountPct != null ? ` = ${discountPct}%` : ''} of $${originalAmount}) by ${actor}`);

      // ── Леджер + зеркало + audit + outreach — синхронно ────────────────
      const ledgerApplied = await applyLedger(cn, {discountAmount, discountPct, originalAmount, atIso});
      if (ledgerApplied) {
        await writeAudit('discounted', {
          creditNoteId: cn.id,
          amount: discountAmount,
          reason: reasonText,
          before: {amountDue: originalAmount},
          after: {amountDue: (remainingCents - computedCents) / 100},
          note: `Discount $${discountAmount}` +
            (discountPct != null ? ` (${discountPct}%)` : '') +
            ` on ${invoiceId} (${ym}) — ${reasonText}`,
        });
      }

      return {
        invoiceId,
        creditNoteId: cn.id,
        action: 'discounted',
        discountAmount,
        discountPct,
        originalAmount,
        newAmountDue: (remainingCents - computedCents) / 100,
        emailSent: emailTenant !== false,
        ledgerApplied,
      };
    } catch (err) {
      if (err.httpErrorCode) throw err;
      logger.error('[discount] failed:', err.message, err.stack);
      await writeAudit('discount-failed', {note: 'Failure: ' + err.message});
      throw new HttpsError('internal', `Discount failed: ${err.message || err}`);
    }
  }
);

// =========================================================================
// ===== Stripe — Bulk auto-connect customers =============================
// Walks every occupied unit that has an email, tries to find a matching
// Stripe Customer by email, and links it. One button in the UI adopts all
// the Xero-synced / manually-created customers across the whole portfolio.
//
// Two-pass:
//   1. Page through Stripe customers once, index by email (cheap)
//   2. For each occupied unit with email, match against index
// This avoids N separate search calls — one Stripe RPC per ~100 customers.
// =========================================================================
exports.bulkConnectStripeCustomers = onCall(
  {secrets: [STRIPE_SECRET_KEY], timeoutSeconds: 300, memory: '1GiB'},
  async (req) => { try {
    try {
      await requireEditor(req.auth);
    } catch (err) {
      logger.error('[bulkConnect] auth failed:', err.message);
      throw err;
    }
    const stripe = getStripe();
    let state;
    try {
      state = await readWorkspaceState();
      logger.info(`[bulkConnect] state loaded — ${(state.buildings || []).length} buildings`);
    } catch (err) {
      logger.error('[bulkConnect] state read failed:', err.message);
      throw new HttpsError('internal', `Failed to read workspace state: ${err.message}`);
    }

    // 1) Index all Stripe customers by lowercase email. FULL pagination
    // (no 30-page cap that previously truncated workspaces with > 3,000
    // customers — those tenants would silently appear as "noMatch" even
    // though their Stripe customers DID exist further in the list).
    // Soft cap at 100,000 to prevent a runaway against a corrupt
    // pagination response (defense-in-depth).
    const byEmail = new Map();   // email -> customer
    let cursor = null, pulled = 0;
    const HARD_CAP = 100000;
    const startTime = Date.now();
    const TIME_BUDGET_MS = 270 * 1000;   // leave 30s headroom in 300s timeout
    try {
      while (true) {
        const args = {limit: 100};
        if (cursor) args.starting_after = cursor;
        const res = await stripe.customers.list(args);
        for (const c of res.data) {
          pulled++;
          if (c.deleted || !c.email) continue;
          const k = c.email.toLowerCase();
          const existing = byEmail.get(k);
          if (!existing || c.metadata?.workspaceId === WORKSPACE_ID) byEmail.set(k, c);
        }
        if (!res.has_more) break;
        cursor = res.data[res.data.length - 1]?.id;
        if (!cursor) break;
        if (pulled >= HARD_CAP) {
          logger.warn(`[bulkConnect] reached HARD_CAP of ${HARD_CAP} customers — bailing`);
          break;
        }
        if (Date.now() - startTime > TIME_BUDGET_MS) {
          logger.warn(`[bulkConnect] time budget exceeded after ${pulled} customers — bailing (rerun to continue)`);
          break;
        }
      }
      logger.info(`[bulkConnect] pulled ${pulled} Stripe customers, ${byEmail.size} unique emails`);
    } catch (err) {
      logger.error('[bulkConnect] Stripe customers.list failed:', err.message);
      throw new HttpsError('internal', `Stripe list failed: ${err.message}`);
    }

    // 2) Walk occupied units with email, match them
    const newlyLinked = []; // {unitId, customerId, email, adopted}
    const alreadyLinked = [];
    const missingEmail = [];
    const noMatch = [];

    const toTag = []; // customers we need to update with workspace tag
    const stateMirrorUpdates = {};   // emailLower -> {customerId, name}

    for (const b of state.buildings || []) {
      for (const f of b.floors || []) {
        for (const u of f.units || []) {
          if (u.deletedAt) continue; // soft-deleted (archived) unit
          // Only skip units that are explicitly non-rentable OR are clearly
          // shared infrastructure (stairs, elevators, restrooms, mechanical).
          // We used to require type === 'office' which incorrectly skipped
          // legitimate tenants like salons/retail marked with a custom type.
          if (u.rentable === false) continue;
          const NON_RENTABLE_TYPES = new Set(['stairs','elevator','toilet','mechanical','atrium']);

          // apt_* (жилой контракт 2026-08) в denylist НЕ входят — квартиры
          // rentable и проходят дальше наравне с office/custom. НЕ сужать до
          // _isRentableType: этот гейт НАМЕРЕННО шире предиката (салоны/retail
          // с кастомным типом — легитимные арендаторы, см. коммент выше).
          if (u.type && NON_RENTABLE_TYPES.has(u.type)) continue;
          if (u.status !== 'occupied') continue;
          const email = u.email ? u.email.toLowerCase() : '';
          const name = u.tenant || u.company || 'Tenant';
          if (!email) { missingEmail.push({unitId: u.id}); continue; }
          if (u.stripe?.customerId) {
            alreadyLinked.push({unitId: u.id, customerId: u.stripe.customerId});
            // Still mirror into state.stripeCustomers for consistency
            stateMirrorUpdates[email] = {customerId: u.stripe.customerId, name};
            continue;
          }
          const match = byEmail.get(email);
          if (!match) { noMatch.push({unitId: u.id, email, name}); continue; }
          newlyLinked.push({
            unitId: u.id, buildingId: b.id, floorId: f.id,
            customerId: match.id, email, name,
            adopted: match.metadata?.workspaceId !== WORKSPACE_ID,
          });
          if (match.metadata?.workspaceId !== WORKSPACE_ID) {
            toTag.push({id: match.id, unitId: u.id, buildingId: b.id, existingMeta: match.metadata || {}});
          }
          stateMirrorUpdates[email] = {customerId: match.id, name};
        }
      }
    }

    // 3) Tag adopted customers so future searches are O(1).  Cap concurrency
    //    to 5 so we don't hammer the Stripe rate limiter. Errors are
    //    swallowed per-customer — tagging is best-effort.
    let tagged = 0, tagFailed = 0;
    for (let i = 0; i < toTag.length; i += 5) {
      const batch = toTag.slice(i, i + 5);
      await Promise.all(batch.map(async (t) => {
        try {
          await stripe.customers.update(t.id, {
            metadata: {
              ...t.existingMeta,
              workspaceId: WORKSPACE_ID,
              unitId: t.unitId || t.existingMeta.unitId || '',
              buildingId: t.buildingId || t.existingMeta.buildingId || '',
              source: t.existingMeta.source || 'suitesforall-adopted',
            },
          });
          tagged++;
        } catch (err) {
          tagFailed++;
          logger.warn(`[bulkConnect] tag failed for ${t.id}: ${err.message}`);
        }
      }));
    }
    logger.info(`[bulkConnect] tagged ${tagged}/${toTag.length} adopted customers (${tagFailed} failed)`);

    // 4) Mirror all the links back into our state — the mapping +
    //    u.stripe.customerId per unit — in one transaction.
    try {
      if (newlyLinked.length || Object.keys(stateMirrorUpdates).length) {
        await mutateWorkspaceState((s) => {
          s.stripeCustomers = s.stripeCustomers || {};
          for (const [email, info] of Object.entries(stateMirrorUpdates)) {
            s.stripeCustomers[email] = {
              customerId: info.customerId,
              name: info.name,
              updatedAt: new Date().toISOString(),
            };
          }
          for (const link of newlyLinked) {
            const f = findUnit(s, {buildingId: link.buildingId, floorId: link.floorId, unitId: link.unitId});
            if (!f) continue;
            f.unit.stripe = f.unit.stripe || {};
            f.unit.stripe.customerId = link.customerId;
          }
        });
      }
    } catch (err) {
      logger.error('[bulkConnect] state write failed:', err.message, err.stack);
      throw new HttpsError('internal', `Failed to persist links: ${err.message}`);
    }

    logger.info(`[bulkConnect] done — newly=${newlyLinked.length} already=${alreadyLinked.length} noMatch=${noMatch.length} missingEmail=${missingEmail.length}`);
    return {
      stripeCustomersPulled: pulled,
      newlyLinked: newlyLinked.length,
      alreadyLinked: alreadyLinked.length,
      missingEmail: missingEmail.length,
      noMatch: noMatch.length,
      newlyLinkedRows: newlyLinked,
      noMatchRows: noMatch,
      missingEmailRows: missingEmail,
    };
  } catch (err) {
    // Catch-all: anything unhandled (e.g. a typo, unexpected shape) gets
    // surfaced with its real message instead of the generic "INTERNAL".
    if (err.httpErrorCode) throw err;  // Already an HttpsError — preserve code
    logger.error('[bulkConnect] uncaught error:', err.message, err.stack);
    throw new HttpsError('internal', `Bulk connect failed: ${err.message || err}`);
  } }
);

// =========================================================================
// ===== Stripe — Reconcile existing invoices with units ==================
// Walks all Stripe invoices in the last N days and tries to match each
// one to a unit in state. Match order (strongest signal first):
//   1. invoice.metadata.unitId + buildingId + floorId (our own)
//   2. invoice.metadata.suite  + customer email → find unit by id+email
//   3. customer.email match in state.stripeCustomers[email]
//   4. customer.email + suite# regex in description
// For each paid invoice that matched and isn't already paid in our state,
// set u.payments[ym] = paid with Stripe reference. Returns a report.
// =========================================================================
exports.reconcileStripeInvoices = onCall(
  {secrets: [STRIPE_SECRET_KEY], timeoutSeconds: 300, memory: '1GiB'},
  async (req) => { try {
    try {
      await requireEditor(req.auth);
    } catch (err) {
      logger.error('[reconcile] auth failed:', err.message);
      throw err;
    }
    const {sinceDays, apply, onlyInvoiceIds, healStamps} = req.data || {};
    // Whitelist-режим (Этап 3 плана RECONCILE_PLAN_2026-07-02): apply пишет
    // ТОЛЬКО явно перечисленные invoice-id — оператор поимённо подтвердил
    // каждую строку по Stripe-чеку. Без whitelist apply = только hard-гейты.
    const whitelist = (Array.isArray(onlyInvoiceIds) && onlyInvoiceIds.length)
      ? new Set(onlyInvoiceIds.map(String)) : null;
    const stripe = getStripe();
    let state;
    try {
      state = await readWorkspaceState();
      logger.info(`[reconcile] state loaded — ${(state.buildings || []).length} buildings, sinceDays=${sinceDays||180}, apply=${!!apply}`);
    } catch (err) {
      logger.error('[reconcile] state read failed:', err.message);
      throw new HttpsError('internal', `Failed to read workspace state: ${err.message}`);
    }

    // Index our units by several keys so we can look them up quickly.
    const byEmailLower = new Map();   // emailLower -> [{b,f,u}]
    const bySuiteId    = new Map();   // suiteId uppercase -> [{b,f,u}]
    for (const b of state.buildings || []) {
      for (const f of b.floors || []) {
        for (const u of f.units || []) {
          if (u.rentable === false) continue;
          if (u.deletedAt) continue;
          const record = {b, f, u};
          if (u.email) {
            const k = String(u.email).toLowerCase();
            (byEmailLower.get(k) || byEmailLower.set(k, []).get(k)).push(record);
          }
          if (u.id) {
            const k = String(u.id).toUpperCase();
            (bySuiteId.get(k) || bySuiteId.set(k, []).get(k)).push(record);
          }
        }
      }
    }

    const cutoffSec = Math.floor((Date.now() - (Number(sinceDays) || 180) * 86400000) / 1000);
    const matched  = [];   // {invoiceId, unitId, buildingId, floorId, ym, status, via}
    const unmatched = [];  // {invoiceId, customer, description, total}
    let cursor = null, processed = 0;
    const startTimeMs = Date.now();
    const TIME_BUDGET_MS = 270 * 1000;   // leave 30s headroom in 300s timeout
    const HARD_CAP_INVOICES = 50000;

    // FULL pagination using Stripe's `created[gte]` server-side filter
    // — invoices older than the cutoff are NEVER fetched, so we don't
    // burn pages on irrelevant history. Replaces the previous 10-page
    // (1000 invoice) cap that could miss legitimate matches when an
    // older invoice slipped past in created order.
    try {
    while (true) {
      const args = {
        limit: 100,
        expand: ['data.customer'],
        created: { gte: cutoffSec },
      };
      if (cursor) args.starting_after = cursor;
      const res = await stripe.invoices.list(args);
      for (const inv of res.data) {
        processed++;

        // Attempt match — most specific signal first.
        const md = inv.metadata || {};
        let match = null, via = null;

        if (md.unitId && md.buildingId && md.floorId) {
          const f = findUnit(state, {buildingId: md.buildingId, floorId: md.floorId, unitId: md.unitId});
          // findUnit → {building, floor, unit}; нормализуем в {b,f,u}, как во
          // всех остальных match-ветках (иначе match.b/f/u.id ниже = undefined
          // → краш «reading 'id'» на auto-счетах с полной metadata).
          if (f) { match = { b: f.building, f: f.floor, u: f.unit }; via = 'metadata'; }
        }
        const cust = (typeof inv.customer === 'object') ? inv.customer : null;
        const custEmail = cust?.email || inv.customer_email || '';
        const emailLower = custEmail ? custEmail.toLowerCase() : '';

        if (!match && md.suite) {
          const candidates = bySuiteId.get(String(md.suite).toUpperCase()) || [];
          if (candidates.length === 1)            { match = candidates[0]; via = 'metadata-suite'; }
          else if (candidates.length > 1 && emailLower) {
            match = candidates.find(x => String(x.u.email||'').toLowerCase() === emailLower);
            if (match) via = 'metadata-suite+email';
          }
        }

        if (!match && emailLower) {
          const candidates = byEmailLower.get(emailLower) || [];
          if (candidates.length === 1) { match = candidates[0]; via = 'email'; }
          else if (candidates.length > 1) {
            // Ambiguous — try to break tie by parsing "Suite X" out of desc
            const desc = (inv.description || '') + ' ' + (inv.lines?.data?.[0]?.description || '');
            const suiteMatch = /suite\s*([a-z0-9]+)/i.exec(desc);
            if (suiteMatch) {
              const sUp = suiteMatch[1].toUpperCase();
              match = candidates.find(x => String(x.u.id).toUpperCase() === sUp);
              if (match) via = 'email+desc';
            }
          }
        }

        if (!match) {
          // Parse "Suite X" out of description alone as last resort
          const desc = (inv.description || '') + ' ' + (inv.lines?.data?.[0]?.description || '');
          const suiteMatch = /suite\s*([a-z0-9]+)/i.exec(desc);
          if (suiteMatch) {
            const cands = bySuiteId.get(suiteMatch[1].toUpperCase()) || [];
            if (cands.length === 1) { match = cands[0]; via = 'desc-regex'; }
          }
        }

        if (!match) {
          unmatched.push({
            invoiceId: inv.id,
            customer: cust?.name || custEmail || 'Unknown',
            customerEmail: custEmail,
            description: inv.description || '',
            status: inv.status,
            total: (inv.total || 0) / 100,
            created: inv.created * 1000,
          });
          continue;
        }

        // Derive the target month (ym). Prefer metadata, then invoice period,
        // then invoice creation month. ymSource фиксируем: created-fallback
        // мис-датирует депозиты/штрафы на «месяц создания» — такие строки
        // apply НЕ пишет автоматически (гейт ym-not-explicit ниже).
        let ym = md.billingMonth || md.ym;
        let ymSource = ym ? 'metadata' : null;
        if (!ym && inv.period_start) {
          const d = new Date(inv.period_start * 1000);
          ym = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
          ymSource = 'period';
        }
        if (!ym) {
          const d = new Date(inv.created * 1000);
          ym = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
          ymSource = 'created';
        }

        // ── Hardened-гейты (RECONCILE_PLAN_2026-07-02 Этап 2, adversarial-ревью) ──
        // Сумма РЕНТЫ = сумма rent-line-item'ов, НЕ amount_paid целиком:
        // на одном инвойсе рента может ехать вместе с late-fee/service/advance.
        const _rentLineCents = (inv.lines?.data || [])
          .filter((ln) => ln?.metadata?.purpose === 'rent')
          .reduce((s, ln) => s + (+ln.amount || 0), 0);
        const _cur = match.u.payments?.[ym];
        // «Месяц уже закрыт»: free/waived ИЛИ paid с РЕАЛЬНОЙ суммой.
        // paid+$0 (артефакт $0-бага) — НЕ закрыт, иначе настоящий -v2 не запишется.
        const _monthSettled = !!(_cur && (_cur.status === 'free' || _cur.status === 'waived'
          || (_cur.status === 'paid' && (+_cur.amount || 0) > 0)));
        // Advance-якорь: какой-то месяц юнита застампован этим же инвойсом как
        // stripe-advance → писать нельзя (нужен sibling-sweep, путь webhook-replay).
        let _advanceAnchor = false;
        for (const _sy of Object.keys(match.u.payments || {})) {
          const _sp = match.u.payments[_sy];
          if (_sp && _sp.paidVia === 'stripe-advance'
              && (_sp.stripeInvoiceId === inv.id || _sp.stripe?.invoiceId === inv.id)) { _advanceAnchor = true; break; }
        }
        const _groupMember = !!(match.u.groupId && match.u.groupRole !== 'primary');
        const _lsYm = String(match.u.leaseStart || '').slice(0, 7);
        const _beforeLease = !!(/^\d{4}-\d{2}$/.test(_lsYm) && ym < _lsYm);
        const _purpose = md.purpose || null;
        const _amountPaidUsd = (inv.amount_paid || 0) / 100;
        const _alreadyTracked = !!(_cur?.status === 'paid' && _cur?.stripe?.invoiceId === inv.id);
        // skipReason: hard-гейты блокируют ВСЕГДА; soft-гейты ('purpose-unknown',
        // 'ym-not-explicit') может переопределить ТОЛЬКО whitelist (= оператор
        // поимённо подтвердил строку по чеку).
        let _skip = null;
        if (inv.status !== 'paid') _skip = 'not-paid';
        else if (_alreadyTracked) _skip = 'already-tracked';
        else if (!(_amountPaidUsd > 0)) _skip = '$0-artifact';
        else if (_purpose && _purpose !== 'rent') _skip = 'non-rent';
        else if (_monthSettled) _skip = 'month-already-settled';
        else if (_groupMember) _skip = 'group-member';
        else if (_advanceAnchor) _skip = 'advance-anchor';
        else if (_beforeLease) _skip = 'before-lease-start';
        else if (!_purpose) _skip = 'purpose-unknown';
        else if (ymSource !== 'metadata') _skip = 'ym-not-explicit';

        matched.push({
          invoiceId: inv.id,
          invoiceNumber: inv.number || inv.id,
          buildingId: match.b.id, floorId: match.f.id, unitId: match.u.id,
          tenantName: match.u.tenant || match.u.company || '',
          ym,
          ymSource,
          purpose: _purpose,
          status: inv.status,
          total: (inv.total || 0) / 100,
          amountPaid: _amountPaidUsd,
          rentLineAmount: _rentLineCents / 100,
          monthSettled: _monthSettled,
          groupMember: _groupMember,
          advanceAnchor: _advanceAnchor,
          paidAt: inv.status_transitions?.paid_at ? inv.status_transitions.paid_at * 1000 : null,
          created: inv.created ? inv.created * 1000 : 0,   // tie-break для healStamps
          chargeId: inv.charge || null,
          hostedUrl: inv.hosted_invoice_url || null,
          via,
          alreadyTracked: _alreadyTracked,
          wouldApply: !_skip,
          skipReason: _skip,
        });
      }
      // Safe pagination + budget guards. With the server-side
      // `created[gte]` filter we no longer need the per-row cutoff
      // check — Stripe never returns older invoices.
      const lastInv = res.data[res.data.length - 1];
      cursor = (res.has_more && lastInv?.id) ? lastInv.id : null;
      if (!cursor) break;
      if (processed >= HARD_CAP_INVOICES) {
        logger.warn(`[reconcile] reached HARD_CAP of ${HARD_CAP_INVOICES} — bailing`);
        break;
      }
      if (Date.now() - startTimeMs > TIME_BUDGET_MS) {
        logger.warn(`[reconcile] time budget exceeded after ${processed} invoices — bailing (rerun for remainder)`);
        break;
      }
    }
    } catch (err) {
      logger.error('[reconcile] Stripe list failed:', err.message, err.stack);
      throw new HttpsError('internal', `Stripe list failed: ${err.message}`);
    }
    logger.info(`[reconcile] scanned ${processed} invoices, matched=${matched.length}, unmatched=${unmatched.length}`);

    // ── healStamps-режим (регрессия lastInvoiceYm, spec wf_63898b05) ──────
    // ТОЛЬКО штампы, ноль записей в u.payments. Кандидат на юнит = последний
    // по metadata-ym (tie-break created) НАСТОЯЩИЙ rent-инвойс: $0-двойники
    // ОТСЕКАЮТСЯ (у них status='paid'!), депозиты/void/draft/группы — мимо.
    // Без apply — report-only (healPlan), запись только при apply:true.
    if (healStamps) {
      // Кэп: кандидат не дальше ТЕКУЩЕГО месяца. Будущий (advance) счёт
      // (кейс 337: июль+август оба open) не должен захватить штамп —
      // иначе текущий месяц «исчезает» из дисплея (та же болезнь 412).
      const _healNow = new Date();
      const _healCapYm = `${_healNow.getUTCFullYear()}-${String(_healNow.getUTCMonth() + 1).padStart(2, '0')}`;
      const healCand = {};   // "buildingId|floorId|unitId" → лучшая строка
      for (const m of matched) {
        if (m.ymSource !== 'metadata') continue;
        if (!/^\d{4}-\d{2}$/.test(m.ym)) continue;
        if (m.ym > _healCapYm) continue;                            // future-cap
        if (whitelist && !whitelist.has(String(m.invoiceId))) continue;  // поимённый apply
        if (m.purpose !== 'rent') continue;
        if (['void', 'draft', 'uncollectible'].includes(m.status)) continue;
        if (!((m.rentLineAmount > 0) || (m.total > 0))) continue;   // $0-shell
        if (m.groupMember) continue;
        if (!String(m.via).startsWith('metadata')) continue;
        const k = `${m.buildingId}|${m.floorId}|${m.unitId}`;
        const cur = healCand[k];
        if (!cur || m.ym > cur.ym || (m.ym === cur.ym && (m.created || 0) > (cur.created || 0))) healCand[k] = m;
      }
      let healedRows = [];
      const healPlan = [];
      // dry-план: сравниваем с ТЕКУЩИМ штампом (из state list-pass'а)
      for (const k of Object.keys(healCand)) {
        const m = healCand[k];
        const f0 = findUnit(state, {buildingId: m.buildingId, floorId: m.floorId, unitId: m.unitId});
        const curYm = String(f0?.unit?.stripe?.lastInvoiceYm || '');
        if (!/^\d{4}-\d{2}$/.test(curYm) || m.ym > curYm) {   // строго '>': не понижаем, равные не трогаем
          healPlan.push({unitId: m.unitId, buildingId: m.buildingId, from: curYm || null, to: m.ym,
            invoiceId: m.invoiceId, invoiceNumber: m.invoiceNumber, invStatus: m.status});
        }
      }
      if (apply && healPlan.length) {
        await mutateWorkspaceState((s) => {
          healedRows = [];   // сброс на входе — транзакция ретраится
          for (const k of Object.keys(healCand)) {
            const m = healCand[k];
            const f = findUnit(s, {buildingId: m.buildingId, floorId: m.floorId, unitId: m.unitId});
            if (!f) continue;
            f.unit.stripe = f.unit.stripe || {};
            const curYm = String(f.unit.stripe.lastInvoiceYm || '');
            if (!/^\d{4}-\d{2}$/.test(curYm) || m.ym > curYm) {
              healedRows.push({unitId: m.unitId, from: curYm || null, to: m.ym, invoiceId: m.invoiceId});
              f.unit.stripe.lastInvoiceId = m.invoiceId;
              f.unit.stripe.lastInvoiceYm = m.ym;
              logger.info(`[reconcile:heal] ${m.unitId}: lastInvoiceYm ${curYm || '(none)'} → ${m.ym} (${m.invoiceId})`);
            }
          }
        });
      }
      return {
        processed, matched: matched.length, unmatched: unmatched.length,
        healMode: true, healPlan, healedCount: healedRows.length, healedRows,
        appliedCount: 0,
      };
    }

    // Apply mode — HARDENED (RECONCILE_PLAN_2026-07-02 Этап 2). Пишем только
    // строки, прошедшие гейты (wouldApply); soft-гейты ('purpose-unknown',
    // 'ym-not-explicit') переопределяет ТОЛЬКО whitelist. Hard-гейты
    // ($0 / non-rent / settled / group / advance / before-lease) — никогда.
    let applied = 0;
    let appliedRows = [];
    const SOFT_SKIPS = ['purpose-unknown', 'ym-not-explicit'];
    if (apply) {
      const toApply = matched.filter((m) => {
        if (whitelist && !whitelist.has(String(m.invoiceId))) return false;
        if (m.wouldApply) return true;
        // whitelist = оператор поимённо подтвердил строку по Stripe-чеку →
        // разрешаем только soft-причины; hard-гейты не переопределяются.
        return !!(whitelist && SOFT_SKIPS.includes(m.skipReason));
      });
      // Whitelist-ID, которые ни во что не превратились — отдаём явно (не тихо).
      const whitelistUnresolved = whitelist
        ? [...whitelist].filter((id) => !toApply.some((m) => String(m.invoiceId) === id))
        : [];
      if (toApply.length) {
        try {
          await mutateWorkspaceState((s) => {
            // Сброс на входе: транзакция может ретраиться — иначе двойной счёт.
            applied = 0;
            appliedRows = [];
            for (const m of toApply) {
              const f = findUnit(s, {buildingId: m.buildingId, floorId: m.floorId, unitId: m.unitId});
              if (!f) { logger.warn(`[reconcile] apply: unit ${m.unitId} (${m.buildingId}/${m.floorId}) not found — skipped`); continue; }
              f.unit.payments = f.unit.payments || {};
              // Сумма = rent-line-item'ы; amount_paid — только если line-меток
              // нет (dashboard-инвойс, подтверждён whitelist'ом).
              const _amt = (m.rentLineAmount > 0) ? m.rentLineAmount : m.amountPaid;
              // Прежнюю НЕ-settled запись ($0-shell / open / late) сохраняем в history.
              const prior = f.unit.payments[m.ym];
              const priorHistory = Array.isArray(prior?.history) ? prior.history.slice() : [];
              if (prior && prior.status) {
                priorHistory.push({
                  ts: new Date().toISOString(),
                  status: prior.status, amount: prior.amount || 0,
                  paidVia: prior.paidVia || null,
                  invoiceId: prior.stripe?.invoiceId || prior.stripeInvoiceId || null,
                  replacedBy: m.invoiceId, replacedReason: 'reconcile-apply',
                });
                while (priorHistory.length > 10) priorHistory.shift();
              }
              f.unit.payments[m.ym] = {
                status: 'paid',
                amount: _amt,
                date: m.paidAt ? new Date(m.paidAt).toISOString().slice(0, 10) : null,
                // Discount-метаданные (stripeDiscountInvoice) обязаны пережить
                // пересборку rec — иначе оплата скидочного месяца стирает след.
                ..._discountFieldsOf(prior),
                ...(priorHistory.length ? { history: priorHistory } : {}),
                stripe: {
                  invoiceId: m.invoiceId,
                  chargeId: m.chargeId,
                  hostedInvoiceUrl: m.hostedUrl,
                  paidAt: m.paidAt,
                  linkedVia: 'reconcile:' + m.via,
                },
              };
              f.unit.stripe = f.unit.stripe || {};
              // Штамп только ВПЕРЁД (регрессия 412): запись СТАРОГО месяца
              // (июньский backfill при живом июльском счёте) не откатывает
              // lastInvoiceYm. '>=': same-month — перештамповать можно.
              {
                const _curStampYm = String(f.unit.stripe.lastInvoiceYm || '');
                if (/^\d{4}-\d{2}$/.test(m.ym) && (!/^\d{4}-\d{2}$/.test(_curStampYm) || m.ym >= _curStampYm)) {
                  f.unit.stripe.lastInvoiceId = m.invoiceId;
                  f.unit.stripe.lastInvoiceYm = m.ym;
                }
              }
              applied++;
              appliedRows.push({ buildingId: m.buildingId, floorId: m.floorId, unitId: m.unitId, ym: m.ym, amount: _amt, invoiceId: m.invoiceId, rec: f.unit.payments[m.ym] });
              logger.info(`[reconcile] APPLIED ${m.unitId}/${m.ym} $${_amt} invoice=${m.invoiceId}`);
            }
          });
        } catch (err) {
          logger.error('[reconcile] apply write failed:', err.message, err.stack);
          throw new HttpsError('internal', `Failed to persist links: ${err.message}`);
        }
        // ── КРИТИЧНО (BLOCKER 1 adversarial-ревью): под buildings-strip монолит
        // ре-стрипится и building-зеркало выкидывает u.payments → единственная
        // живучая запись = payments-коллекция. Зеркалим каждый применённый месяц
        // через _writePaymentV2, как handleInvoicePaid (~:3306-3318).
        try {
          const syncState = await _stateIfSyncV2();
          if (syncState) {
            for (const a of appliedRows) {
              await _writePaymentV2(a.buildingId, a.floorId, a.unitId, a.ym, a.rec);
            }
            logger.info(`[reconcile] mirror-v2: ${appliedRows.length} payment doc(s) written`);
          }
        } catch (e) {
          logger.error(`[reconcile] mirror-v2 FAILED (payments collection NOT updated — writes may not persist under strip!): ${e.message}`);
        }
      }
      if (whitelistUnresolved.length) {
        logger.warn(`[reconcile] whitelist ids not applied: ${whitelistUnresolved.join(', ')}`);
      }
    }

    // Сводка skip-причин — чтобы dry-run сразу показывал, что и почему не пишется.
    const skippedSummary = {};
    for (const m of matched) {
      if (m.skipReason) skippedSummary[m.skipReason] = (skippedSummary[m.skipReason] || 0) + 1;
    }

    return {
      processed,
      matched: matched.length,
      unmatched: unmatched.length,
      appliedCount: applied,
      appliedRows: appliedRows.map(({rec, ...a}) => a),
      wouldApplyCount: matched.filter((m) => m.wouldApply).length,
      skippedSummary,
      matchedRows: matched,
      unmatchedRows: unmatched,
    };
  } catch (err) {
    if (err.httpErrorCode) throw err;
    logger.error('[reconcile] uncaught error:', err.message, err.stack);
    throw new HttpsError('internal', `Reconcile failed: ${err.message || err}`);
  } }
);

// =========================================================================
// ===== Stripe — Cancel subscription ======================================
// Fires when a unit is archived (soft-deleted). Cancels the monthly auto-pay
// subscription so Stripe doesn't keep charging a tenant that moved out.
// Safe to call if no subscription exists — returns {canceled: false}.
// =========================================================================
exports.cancelStripeSubscription = onCall(
  {secrets: [STRIPE_SECRET_KEY]},
  async (req) => {
    const {buildingId, floorId, unitId} = req.data || {};
    await requireEditor(req.auth);

    if (!buildingId || !floorId || !unitId) {
      throw new HttpsError('invalid-argument',
        'buildingId, floorId, unitId are required');
    }

    const state = await readWorkspaceState();
    const found = findUnit(state, {buildingId, floorId, unitId});
    if (!found) throw new HttpsError('not-found', 'Unit not found');

    const subscriptionId = found.unit.stripe?.subscriptionId;
    if (!subscriptionId) return {canceled: false, reason: 'no-subscription'};

    const stripe = getStripe();
    let canceled = null;
    try {
      canceled = await stripe.subscriptions.cancel(subscriptionId);
    } catch (err) {
      if (err.code === 'resource_missing') {
        logger.info(`[stripe] subscription ${subscriptionId} already gone`);
      } else {
        throw new HttpsError('internal', `Stripe cancel failed: ${err.message}`);
      }
    }

    await mutateWorkspaceState((s) => {
      const f = findUnit(s, {buildingId, floorId, unitId});
      if (!f) return;
      f.unit.stripe = f.unit.stripe || {};
      f.unit.stripe.subscriptionStatus = 'canceled';
      f.unit.stripe.autoPayEnabled = false;
    });

    return {canceled: true, subscriptionId, status: canceled?.status || 'canceled'};
  }
);

// =========================================================================
// ===== Stripe — Webhook handler ==========================================
// Every Stripe event the destination subscribes to lands here. Signature
// is verified against STRIPE_WEBHOOK_SECRET before we trust the payload.
//
// We only mutate state on three outcomes:
//   - invoice.payment_succeeded  → mark u.payments[ym] = 'paid'
//   - invoice.payment_failed     → mark u.payments[ym] = 'late'
//   - customer.subscription.*    → sync u.stripe.subscriptionId / status
// =========================================================================
exports.stripeWebhook = onRequest(
  {secrets: [STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET]},
  async (req, res) => {
    const stripe = getStripe();
    const sig = req.headers['stripe-signature'];
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.rawBody, sig, getStripeWebhookSecret());
    } catch (err) {
      logger.error('[stripe] webhook signature verify failed:', err.message);
      res.status(400).send(`Webhook Error: ${err.message}`);
      return;
    }

    // EVENT-LEVEL IDEMPOTENCY GUARD. Stripe's Smart Retries can deliver
    // the same event up to 3+ times during transient errors. Even though
    // our handlers are mostly idempotent, EACH retry incurs a Firestore
    // transaction + audit write — and webhook handlers that mutate
    // _invoiceBus would race-thrash the broadcast field on duplicate
    // delivery. Track seen event ids in a small TTL collection.
    //
    // Implementation: best-effort write with `failurePolicy=continue`
    // semantics — if the dedupe write itself fails (e.g., transient
    // Firestore unavailable), we still proceed with the handler rather
    // than skip the event entirely. False-positive duplicate is far
    // worse than processing twice.
    const seenEventRef = db.doc(`workspaces/${WORKSPACE_ID}/webhookEvents/${event.id}`);
    try {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(seenEventRef);
        const prev = snap.exists ? (snap.data() || {}) : null;
        // H3 (Этап 4): дубликатом считаем ТОЛЬКО успешно обработанное событие.
        // Раньше маркер писался ДО обработки: упавший handler → 500 → Stripe
        // retry → skip как «duplicate» → платёж терялся навсегда (retry был
        // бесполезен). Статусы: 'processing' (до обработки, retry разрешён) /
        // 'done' / 'permanent-failure' (оба финальные — skip).
        if (prev && (prev.status === 'done' || prev.status === 'permanent-failure')) {
          throw new Error('[duplicate-event]');
        }
        // Cap на retry: системная persistent-ошибка (Firestore NOT_FOUND,
        // TypeError в verify, Stripe 401) иначе 500-ит вечно → Stripe в
        // live-режиме может авто-отключить endpoint (хуже Entry 70).
        if (prev && ((prev.attempts || 0) >= 6)) {
          tx.set(seenEventRef, {
            status: 'permanent-failure',
            doneAt: admin.firestore.FieldValue.serverTimestamp(),
          }, {merge: true});
          throw new Error('[retries-exhausted]');
        }
        tx.set(seenEventRef, {
          eventType: event.type,
          status: 'processing',
          attempts: ((prev && prev.attempts) || 0) + 1,
          firstSeenAt: (prev && prev.firstSeenAt) || admin.firestore.FieldValue.serverTimestamp(),
          // Auto-cleanup hint — Firestore TTL field. Configure TTL on
          // `webhookEvents._ttl` in Firebase console for free pruning.
          _ttl: admin.firestore.Timestamp.fromMillis(Date.now() + 7 * 24 * 60 * 60 * 1000),
        });
      });
    } catch (dupErr) {
      if (/\[retries-exhausted\]/.test(dupErr.message || '')) {
        await _webhookDeadLetter(event.id, {
          eventId: event.id, eventType: event.type, invoiceId: null,
          unitId: null, ym: null, customerId: null, reason: 'retries-exhausted',
        });
        res.status(200).json({received: true, retriesExhausted: true});
        return;
      }
      if (/duplicate-event/.test(dupErr.message)) {
        logger.info(`[stripe] event ${event.id} (${event.type}) already processed — skipping`);
        res.json({received: true, duplicate: true});
        return;
      }
      // Other transaction errors — log and proceed (continue-on-error).
      logger.warn(`[stripe] event-dedupe write failed for ${event.id}: ${dupErr.message} — proceeding`);
    }

    try {
      switch (event.type) {
        case 'invoice.payment_succeeded':
        // invoice.paid (аудит P1 2026-07-03): mark-paid из Stripe Dashboard /
        // out-of-band оплата шлёт invoice.paid БЕЗ payment_succeeded — без
        // этого case платёж не доходил до леджера. Двойная доставка обоих
        // событий безвредна: у них разные event.id (event-dedupe их не
        // склеивает), но handleInvoicePaid идемпотентен по
        // prior.status==='paid' && prior.stripe.invoiceId===invoice.id —
        // второй проход лишь ре-зеркалит тот же rec (Smart-Retry re-heal).
        case 'invoice.paid':
          await handleInvoicePaid(event.data.object, event.id);
          break;
        case 'invoice.payment_failed':
          await handleInvoiceFailed(event.data.object);
          break;
        case 'invoice.voided':
        case 'invoice.marked_uncollectible':
          // An invoice that was voided in Stripe Dashboard (or via our
          // own voidOrDeleteStripeInvoice CF) needs to flip the matrix
          // off "open" for that month. Otherwise the operator UI keeps
          // showing it as outstanding and nags reminders forever.
          await handleInvoiceVoided(event.data.object, event.type);
          break;
        case 'charge.refunded':
          await handleChargeRefunded(event.data.object);
          break;
        case 'charge.dispute.created':
          await handleChargeDisputed(event.data.object);
          break;
        case 'charge.dispute.closed':
          // Проигранный chargeback (аудит P1 2026-07-03): деньги ушли обратно
          // банку — месяц не должен оставаться «paid» в леджере.
          await handleChargeDisputeClosed(event.data.object, event.id);
          break;
        case 'customer.subscription.created':
        case 'customer.subscription.updated':
          await handleSubscriptionUpdate(event.data.object);
          break;
        case 'customer.subscription.deleted':
          await handleSubscriptionDelete(event.data.object);
          break;
        case 'customer.deleted':
          await handleCustomerDeleted(event.data.object);
          break;
        default:
          logger.info(`[stripe] ignored event type ${event.type}`);
      }
      // H3: маркер «обработано» пишем ПОСЛЕ успешной обработки — только
      // теперь retry этого event.id можно скипать как duplicate.
      try {
        await seenEventRef.set({
          status: 'done', eventType: event.type,
          doneAt: admin.firestore.FieldValue.serverTimestamp(),
          _ttl: admin.firestore.Timestamp.fromMillis(Date.now() + 7 * 24 * 60 * 60 * 1000),
        }, {merge: true});
      } catch (e) {
        logger.warn(`[stripe] done-stamp write failed for ${event.id}: ${e.message}`);
      }
      res.json({received: true});
    } catch (err) {
      logger.error(`[stripe] ${event.type} handler failed:`, err);
      // Distinguish PERMANENT errors from TRANSIENT ones to avoid the
      // 72-hour Stripe retry storm on bugs that will never succeed
      // (e.g., findUnit returns null because the workspace was wiped).
      // Permanent indicators: HttpsError 'not-found' / 'invalid-argument'
      // / 'failed-precondition' / 'permission-denied' or our own thrown
      // errors with a "[permanent]" tag. Returning 200 tells Stripe the
      // event was received and shouldn't be retried — it's then up to
      // operators to investigate via the audit/log entry below.
      const permanentCodes = ['not-found', 'invalid-argument', 'failed-precondition', 'permission-denied'];
      const isPermanent = err && (
        permanentCodes.includes(err.code) ||
        permanentCodes.includes(err.details?.code) ||
        /\[permanent\]/.test(err.message || '')
      );
      if (isPermanent) {
        // Log loud + audit so the failure is visible without Stripe
        // hammering us for 3 days.
        logger.error(`[stripe] PERMANENT failure on ${event.type} ${event.id} — returning 200 to suppress retries: ${err.message}`);
        try {
          await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
            ts: admin.firestore.FieldValue.serverTimestamp(),
            actor: 'stripe-webhook',
            action: 'webhook.permanent-failure',
            source: 'stripeWebhook',
            note: `${event.type} ${event.id}: ${err.message}`.slice(0, 500),
          });
        } catch {}
        try {
          await seenEventRef.set({
            status: 'permanent-failure', eventType: event.type,
            doneAt: admin.firestore.FieldValue.serverTimestamp(),
            _ttl: admin.firestore.Timestamp.fromMillis(Date.now() + 7 * 24 * 60 * 60 * 1000),
          }, {merge: true});
        } catch {}
        res.status(200).json({received: true, permanentFailure: true});
        return;
      }
      // Transient: 500 triggers Stripe retry (Smart Retries: 4 attempts
      // over 3 weeks). Our handlers are idempotent, so retry is safe.
      res.status(500).send(`Handler error: ${err.message}`);
    }
  }
);

// Handle invoice.voided + invoice.marked_uncollectible. Flip any
// payment row that referenced this invoice to a non-paid state, clear
// the deposit/move-in stamp if it pointed at this invoice, and
// broadcast _invoiceBus so clients refresh the row immediately.
async function handleInvoiceVoided(invoice, eventType) {
  const meta = invoice.metadata || {};
  if (meta.source !== 'suitesforall' && meta.source !== 'auto') {
    logger.info(`[stripe] ${eventType} ${invoice.id} not ours; ignored`);
    return;
  }
  const {buildingId, floorId, unitId, ym, purpose} = meta;
  if (!buildingId || !floorId || !unitId) {
    logger.warn(`[stripe] ${eventType} ${invoice.id} missing metadata`);
    // Аудит P1 2026-07-03 (правило №5): денежное событие не умирает молча.
    await _webhookDeadLetter(`${invoice.id}-voided-missing-metadata`, {
      invoiceId: invoice.id, unitId: unitId || null, ym: ym || null,
      customerId: (typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id) || null,
      eventId: null, reason: 'missing-metadata', handler: eventType,
    });
    return;
  }
  const newStatus = eventType === 'invoice.marked_uncollectible' ? 'uncollectible' : 'void';
  // Entry 70 / audit P0 2026-07-03: rec для v2-зеркала захватываем ВНУТРИ
  // mutate — post-mutate re-read (_stateIfSyncV2) под strip рехидрируется из
  // ЕЩЁ НЕ обновлённой коллекции и не видит свежую мутацию (silent no-op).
  let voidedRecForMirror = null;
  let voidedUnitFound = false; // аудит P1: unit-not-found → dead-letter, не молчание
  await mutateWorkspaceState((s) => {
    voidedRecForMirror = null; // сброс на transaction-retry мутатора
    voidedUnitFound = false;   // сброс на transaction-retry мутатора
    const f = findUnit(s, {buildingId, floorId, unitId});
    if (!f) return;
    voidedUnitFound = true;
    const u = f.unit;
    u.stripe = u.stripe || {};
    // Clear deposit stamp if this invoice was the deposit.
    if (u.stripe.depositInvoice?.invoiceId === invoice.id) {
      u.stripe.depositInvoice.status = newStatus;
    }
    if (u.stripe.moveInRent?.invoiceId === invoice.id) {
      u.stripe.moveInRent.status = newStatus;
    }
    // CRITICAL: clear the "last invoice for this cycle" stamps if they
    // pointed at THIS now-voided invoice. Without this, both the
    // catch-up trigger (_triggerAutoInvoiceNowIfNeeded on the client)
    // and the daily cron (runAutoInvoices) will skip the unit forever
    // — they short-circuit on `lastInvoiceYm === ym` regardless of
    // whether that invoice is still alive. Operator's mental model:
    // "I voided May rent and turned AUTO on, system should re-issue
    // May." This block makes that work.
    if (u.stripe.lastInvoiceId === invoice.id) {
      delete u.stripe.lastInvoiceId;
      delete u.stripe.lastInvoiceYm;
    }
    if (u.stripe.autoSentYm && ym && u.stripe.autoSentYm === ym) {
      // The cron stamp also gates against re-fire for the same cycle.
      // Clear when the voided invoice is the one that earned the stamp.
      // No invoice-id field on autoSentYm so we conservatively check
      // against the invoice's own ym from metadata.
      delete u.stripe.autoSentYm;
    }
    // For rent invoices: if the matrix had this exact invoice as paid,
    // it's no longer paid. Revert to a neutral 'pending' (NOT 'late' —
    // lateness is a function of due date and grace, recomputed by
    // _computeUnitMoney). Preserves any prior history[] so the
    // forensic trail is intact.
    if (purpose === 'rent' && ym) {
      u.payments = u.payments || {};
      const cur = u.payments[ym];
      if (cur && cur.stripe?.invoiceId === invoice.id) {
        const history = Array.isArray(cur.history) ? cur.history.slice() : [];
        history.push({
          ts: new Date().toISOString(),
          status: cur.status,
          amount: cur.amount || 0,
          invoiceId: invoice.id,
          replacedReason: 'invoice-' + newStatus,
        });
        while (history.length > 10) history.shift();
        u.payments[ym] = {
          status: 'pending',
          amount: 0,
          ...(cur.paidVia ? { paidVia: cur.paidVia, paidBy: cur.paidBy, memo: cur.memo } : {}),
          history,
        };
        // Entry 70: захват свежезаписанного rec для зеркала после commit'а.
        voidedRecForMirror = u.payments[ym];
      }
    }
    s._invoiceBus = {
      invoiceId: invoice.id,
      status: newStatus,
      ym: ym || null,
      purpose: purpose || 'custom',
      unitId, buildingId, floorId,
      at: Date.now(),
    };
  }, { rethrowMirrorFailure: true }); // правило №5: провал зеркала → 500 → Smart Retry
  // Аудит P1 2026-07-03: unit не найден — void НЕ применён; dead-letter вместо молчания.
  if (!voidedUnitFound) {
    await _webhookDeadLetter(`${invoice.id}-voided-unit-not-found`, {
      invoiceId: invoice.id, unitId, ym: ym || null,
      customerId: (typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id) || null,
      eventId: null, reason: 'unit-not-found', handler: eventType,
    });
    return;
  }
  // Phase 1 dual-write — зеркалим обновлённый u.payments[ym] в v2-коллекцию.
  // Только rent-purpose (deposit/move-in лежат в u.stripe.*, не в payments).
  // Entry 70 / audit P0 2026-07-03: НЕ re-read'им state (под strip рехидрация
  // из ещё-не-обновлённой коллекции теряла свежий rec) — берём захваченный
  // внутри mutate rec; _stateIfSyncV2 остаётся только как gate.
  if (purpose === 'rent' && ym && voidedRecForMirror) {
    try {
      const syncState = await _stateIfSyncV2();
      if (syncState) {
        await _writePaymentV2(buildingId, floorId, unitId, ym, voidedRecForMirror);
      }
    } catch (e) {
      logger.error(`[mirror-v2:invoice-voided] ${invoice.id}: ${e.message}`);
      throw e; // аудит 2026-07-16 — retry-протокол вебхука
    }
  }
  logger.info(`[stripe] invoice ${invoice.id} marked ${newStatus} for ${unitId}/${ym || '-'}`);
}

// Handle charge.refunded. Refunds are a separate event from invoice
// status changes — Stripe doesn't void the invoice, just records the
// refund. We add a history entry so the operator can see "this paid
// invoice was later refunded" without digging through Stripe Dashboard.
async function handleChargeRefunded(charge) {
  const invoiceId = charge.invoice;
  if (!invoiceId) return;
  const stripe = getStripe();
  let inv;
  try { inv = await stripe.invoices.retrieve(invoiceId); }
  catch (e) {
    // H1: invoice доказуемо не существует → 200; transient сбой Stripe API →
    // пробрасываем, внешний catch вернёт 500 → Smart Retry (иначе refund
    // молча не отражался бы в ledger).
    if (e && (e.code === 'resource_missing' || e.statusCode === 404)) {
      logger.warn(`[stripe] charge.refunded: invoice ${invoiceId} does not exist: ${e.message}`);
      return;
    }
    throw e;
  }
  const meta = inv.metadata || {};
  if (meta.source !== 'suitesforall' && meta.source !== 'auto') {
    logger.info(`[stripe] charge.refunded ${charge.id}: invoice ${invoiceId} not ours; ignored`);
    return;
  }
  const {buildingId, floorId, unitId, ym, purpose} = meta;
  if (!buildingId || !floorId || !unitId) {
    // Аудит P1 2026-07-03 (правило №5): раньше — полностью молчаливый return.
    logger.warn(`[stripe] charge.refunded ${charge.id}: invoice ${invoiceId} missing metadata`);
    await _webhookDeadLetter(`${charge.id}-refund-missing-metadata`, {
      invoiceId, unitId: unitId || null, ym: ym || null,
      customerId: (typeof charge.customer === 'string' ? charge.customer : charge.customer?.id) || null,
      eventId: null, reason: 'missing-metadata', handler: 'charge.refunded',
    });
    return;
  }
  const refundedAmt = (charge.amount_refunded || 0) / 100;
  const totalAmt = (charge.amount || 0) / 100;
  const fullyRefunded = refundedAmt >= totalAmt - 0.01;
  // Entry 70 / audit P0 2026-07-03: rec для v2-зеркала захватываем ВНУТРИ
  // mutate — post-mutate re-read под strip не видит свежую мутацию.
  let refundRecForMirror = null;
  let refundUnitFound = false; // аудит P1: unit-not-found → dead-letter, не молчание
  await mutateWorkspaceState((s) => {
    refundRecForMirror = null; // сброс на transaction-retry мутатора
    refundUnitFound = false;   // сброс на transaction-retry мутатора
    const f = findUnit(s, {buildingId, floorId, unitId});
    if (!f) return;
    refundUnitFound = true;
    const u = f.unit;
    u.payments = u.payments || {};
    if (purpose === 'rent' && ym && u.payments[ym]) {
      const cur = u.payments[ym];
      const history = Array.isArray(cur.history) ? cur.history.slice() : [];
      history.push({
        ts: new Date().toISOString(),
        status: cur.status,
        amount: cur.amount || 0,
        invoiceId,
        chargeId: charge.id,
        refundedAmount: refundedAmt,
        replacedReason: fullyRefunded ? 'charge-refunded-full' : 'charge-refunded-partial',
      });
      while (history.length > 10) history.shift();
      u.payments[ym] = fullyRefunded
        // сохраняем discount-метаданные при полном рефанде (инвариант _discountFieldsOf — как в handleInvoicePaid/reconcile)
        ? { ..._discountFieldsOf(cur), status: 'refunded', amount: 0, history, refundedAt: new Date().toISOString() }
        : { ...cur, status: 'partial', amount: Math.max(0, (cur.amount || 0) - refundedAmt), history };
      // Entry 70: захват свежезаписанного rec для зеркала после commit'а.
      refundRecForMirror = u.payments[ym];
    }
    s._invoiceBus = {
      invoiceId, status: fullyRefunded ? 'refunded' : 'partial-refund',
      ym: ym || null, purpose: purpose || 'custom',
      unitId, buildingId, floorId,
      amountPaid: Math.max(0, totalAmt - refundedAmt),
      at: Date.now(),
    };
  }, { rethrowMirrorFailure: true }); // правило №5: провал зеркала → 500 → Smart Retry
  // Аудит P1 2026-07-03: unit не найден — рефанд НЕ отражён; dead-letter вместо молчания.
  if (!refundUnitFound) {
    await _webhookDeadLetter(`${charge.id}-refund-unit-not-found`, {
      invoiceId, unitId, ym: ym || null,
      customerId: (typeof charge.customer === 'string' ? charge.customer : charge.customer?.id) || null,
      eventId: null, reason: 'unit-not-found', handler: 'charge.refunded',
    });
    return;
  }
  // Phase 1 dual-write — зеркалим refunded/partial-record в v2-коллекцию.
  // Entry 70 / audit P0 2026-07-03: rec захвачен внутри mutate, re-read убран
  // (под strip он терял свежую мутацию); _stateIfSyncV2 остаётся только gate.
  if (purpose === 'rent' && ym && refundRecForMirror) {
    try {
      const syncState = await _stateIfSyncV2();
      if (syncState) {
        await _writePaymentV2(buildingId, floorId, unitId, ym, refundRecForMirror);
      }
    } catch (e) {
      logger.error(`[mirror-v2:charge-refunded] ${charge.id}: ${e.message}`);
      throw e; // аудит 2026-07-16 — retry-протокол вебхука
    }
  }
  logger.info(`[stripe] charge ${charge.id} refunded $${refundedAmt} for invoice ${invoiceId}`);
}

// Handle charge.dispute.created. Disputes are a HOT operator alert —
// money may be clawed back. We don't change payment status (Stripe
// will fire follow-up events when the dispute resolves), but we log
// a high-priority audit entry so the operator sees it immediately
// in the audit feed.
async function handleChargeDisputed(charge) {
  const invoiceId = charge.invoice;
  let unitMeta = null;
  if (invoiceId) {
    try {
      const stripe = getStripe();
      const inv = await stripe.invoices.retrieve(invoiceId);
      unitMeta = inv.metadata || {};
    } catch (e) {
      logger.warn(`[stripe] dispute: cannot fetch invoice ${invoiceId}: ${e.message}`);
    }
  }
  try {
    await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
      ts: admin.firestore.FieldValue.serverTimestamp(),
      actor: 'stripe-webhook',
      action: 'charge.disputed',
      source: 'stripeWebhook',
      invoiceId: invoiceId || '',
      unitId: unitMeta?.unitId || '',
      ym: unitMeta?.ym || '',
      amount: ((charge.amount || 0) / 100),
      note: `DISPUTE OPENED: charge ${charge.id} — reason: ${charge.dispute?.reason || 'unknown'}. Funds may be reversed. Respond in Stripe Dashboard within 7 days.`,
    });
  } catch {}
  logger.error(`[stripe] DISPUTE OPENED: charge ${charge.id}, invoice ${invoiceId}, reason ${charge.dispute?.reason || 'unknown'}`);
}

// Handle charge.dispute.closed (аудит P1 2026-07-03). ВАЖНО: data.object у
// charge.dispute.* — объект Dispute (dp_…), НЕ Charge: invoice достаём через
// dispute.charge → charges.retrieve → charge.invoice. Проигранный спор
// (status='lost') = деньги ушли обратно банку: покрывающая строка леджера
// НЕ может оставаться 'paid' — флипаем в 'bounced' с history-записью
// (append-only trail, FINANCIAL_INVARIANTS §I), спрэдом discount-полей
// (Entry 72) и захватом rec ВНУТРИ mutate для v2-зеркала (Entry 74).
// won / warning_closed — только audit-запись, state не трогаем.
async function handleChargeDisputeClosed(dispute, eventId) {
  const disputeStatus = dispute && dispute.status;
  const chargeId = typeof dispute?.charge === 'string' ? dispute.charge : dispute?.charge?.id;
  const _dlKey = eventId || (dispute && dispute.id) || `dispute-${chargeId || 'unknown'}`;
  if (disputeStatus !== 'lost') {
    // Спор закрыт в нашу пользу — деньги остаются, леджер верен. Audit-след.
    logger.info(`[stripe] dispute ${dispute?.id || '-'} closed as '${disputeStatus}' (charge ${chargeId || '-'}) — no ledger change`);
    try {
      await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
        ts: admin.firestore.FieldValue.serverTimestamp(),
        actor: 'stripe-webhook',
        action: 'charge.dispute.closed',
        source: 'stripeWebhook',
        disputeId: dispute?.id || '',
        chargeId: chargeId || '',
        amount: ((dispute?.amount || 0) / 100),
        note: `Dispute closed: ${disputeStatus || 'unknown'} — funds retained, no ledger change.`,
      });
    } catch {}
    return;
  }
  if (!chargeId) {
    logger.warn(`[stripe] dispute ${dispute?.id || '-'} LOST but has no charge id`);
    await _webhookDeadLetter(_dlKey, {
      invoiceId: null, unitId: null, ym: null, customerId: null,
      eventId: eventId || null, reason: 'dispute-no-charge', handler: 'charge.dispute.closed',
    });
    return;
  }
  const stripe = getStripe();
  let charge;
  try { charge = await stripe.charges.retrieve(chargeId); }
  catch (e) {
    // Charge доказуемо не существует → dead-letter; transient → 500 → Smart Retry.
    if (e && (e.code === 'resource_missing' || e.statusCode === 404)) {
      logger.warn(`[stripe] dispute.closed: charge ${chargeId} does not exist: ${e.message}`);
      await _webhookDeadLetter(_dlKey, {
        invoiceId: null, unitId: null, ym: null, customerId: null,
        eventId: eventId || null, reason: 'charge-not-found', handler: 'charge.dispute.closed',
      });
      return;
    }
    throw e;
  }
  const invoiceId = typeof charge.invoice === 'string' ? charge.invoice : charge.invoice?.id;
  if (!invoiceId) {
    // Charge без инвойса (payment link / ручной charge) — маршрутизировать некуда.
    logger.warn(`[stripe] dispute.closed LOST: charge ${chargeId} has no invoice — cannot route to ledger`);
    await _webhookDeadLetter(_dlKey, {
      invoiceId: null, unitId: null, ym: null,
      customerId: (typeof charge.customer === 'string' ? charge.customer : charge.customer?.id) || null,
      eventId: eventId || null, reason: 'no-invoice-on-charge', handler: 'charge.dispute.closed',
    });
    return;
  }
  let inv;
  try { inv = await stripe.invoices.retrieve(invoiceId); }
  catch (e) {
    if (e && (e.code === 'resource_missing' || e.statusCode === 404)) {
      logger.warn(`[stripe] dispute.closed: invoice ${invoiceId} does not exist: ${e.message}`);
      await _webhookDeadLetter(_dlKey, {
        invoiceId, unitId: null, ym: null, customerId: null,
        eventId: eventId || null, reason: 'invoice-not-found', handler: 'charge.dispute.closed',
      });
      return;
    }
    throw e;
  }
  const meta = inv.metadata || {};
  if (meta.source !== 'suitesforall' && meta.source !== 'auto') {
    logger.info(`[stripe] dispute.closed LOST: invoice ${invoiceId} not ours; ignored`);
    await _webhookDeadLetter(_dlKey, {
      invoiceId, unitId: meta.unitId || null, ym: meta.ym || null,
      customerId: (typeof charge.customer === 'string' ? charge.customer : charge.customer?.id) || null,
      eventId: eventId || null, reason: 'not-ours-source', handler: 'charge.dispute.closed',
    });
    return;
  }
  const {buildingId, floorId, unitId, ym, purpose} = meta;
  if (!buildingId || !floorId || !unitId) {
    logger.warn(`[stripe] dispute.closed LOST: invoice ${invoiceId} missing metadata`);
    await _webhookDeadLetter(_dlKey, {
      invoiceId, unitId: unitId || null, ym: ym || null,
      customerId: (typeof charge.customer === 'string' ? charge.customer : charge.customer?.id) || null,
      eventId: eventId || null, reason: 'missing-metadata', handler: 'charge.dispute.closed',
    });
    return;
  }
  const disputedAmt = (dispute.amount || charge.amount || 0) / 100;
  // Entry 74: rec для v2-зеркала захватываем ВНУТРИ mutate (post-mutate
  // re-read под strip рехидрируется из ещё-не-обновлённой коллекции).
  let bouncedRecForMirror = null;
  let disputeUnitFound = false;
  let recWasFlipped = false;
  await mutateWorkspaceState((s) => {
    bouncedRecForMirror = null; // сброс на transaction-retry мутатора
    disputeUnitFound = false;
    recWasFlipped = false;
    const f = findUnit(s, {buildingId, floorId, unitId});
    if (!f) return;
    disputeUnitFound = true;
    const u = f.unit;
    u.payments = u.payments || {};
    if (purpose === 'rent' && ym && u.payments[ym]) {
      const cur = u.payments[ym];
      // Покрывающая строка — та, что ссылается на этот invoice/charge.
      const covers = (cur.stripe?.invoiceId === invoiceId)
        || (cur.stripe?.chargeId && cur.stripe.chargeId === chargeId)
        || (cur.stripeInvoiceId === invoiceId);
      // Идемпотентность Smart-Retry: уже bounced этим же спором — только re-mirror.
      if (cur.status === 'bounced' && cur.disputeId === dispute.id) {
        bouncedRecForMirror = cur;
        return;
      }
      if (covers) {
        const history = Array.isArray(cur.history) ? cur.history.slice() : [];
        history.push({
          ts: new Date().toISOString(),
          status: cur.status,
          amount: cur.amount || 0,
          invoiceId,
          chargeId,
          disputeId: dispute.id || null,
          disputedAmount: disputedAmt,
          replacedReason: 'dispute-lost',
        });
        while (history.length > 10) history.shift();
        u.payments[ym] = {
          // Спрэд discount-полей (Entry 72) — пересборка rec не стирает след скидки.
          ..._discountFieldsOf(cur),
          status: 'bounced',
          amount: 0,
          history,
          disputeId: dispute.id || null,
          disputeLostAt: new Date().toISOString(),
          stripe: {
            invoiceId,
            chargeId,
            disputeId: dispute.id || null,
            hostedInvoiceUrl: inv.hosted_invoice_url || null,
          },
        };
        // Entry 74: захват свежезаписанного rec для зеркала после commit'а.
        bouncedRecForMirror = u.payments[ym];
        recWasFlipped = true;
      }
    }
    s._invoiceBus = {
      invoiceId, status: 'dispute-lost',
      ym: ym || null, purpose: purpose || 'custom',
      unitId, buildingId, floorId,
      amountPaid: 0,
      at: Date.now(),
    };
  }, { rethrowMirrorFailure: true }); // правило №5: провал зеркала → 500 → Smart Retry
  if (!disputeUnitFound) {
    await _webhookDeadLetter(_dlKey, {
      invoiceId, unitId, ym: ym || null,
      customerId: (typeof charge.customer === 'string' ? charge.customer : charge.customer?.id) || null,
      eventId: eventId || null, reason: 'unit-not-found', handler: 'charge.dispute.closed',
    });
    return;
  }
  // Rent-строка не найдена / не покрыта этим инвойсом — не молчим (правило №5):
  // оператор должен вручную атрибутировать проигранный спор (деньги уже ушли).
  if (purpose === 'rent' && ym && !bouncedRecForMirror) {
    await _webhookDeadLetter(_dlKey, {
      invoiceId, unitId, ym,
      customerId: (typeof charge.customer === 'string' ? charge.customer : charge.customer?.id) || null,
      eventId: eventId || null, reason: 'no-covering-rec', handler: 'charge.dispute.closed',
    });
  }
  // Non-rent (deposit/late_fee/custom): леджер-строки per-month нет — только
  // audit ниже; ручная атрибуция оператором (депозитный штамп не трогаем).
  // Entry 74: зеркалим захваченный rec (только rent-purpose).
  if (purpose === 'rent' && ym && bouncedRecForMirror) {
    try {
      const syncState = await _stateIfSyncV2();
      if (syncState) {
        await _writePaymentV2(buildingId, floorId, unitId, ym, bouncedRecForMirror);
      }
    } catch (e) {
      logger.error(`[mirror-v2:dispute-lost] ${dispute.id || chargeId}: ${e.message}`);
      throw e; // аудит 2026-07-16 — retry-протокол вебхука
    }
  }
  // Audit — проигранный chargeback это громкое денежное событие.
  try {
    await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
      ts: admin.firestore.FieldValue.serverTimestamp(),
      actor: 'stripe-webhook',
      action: 'charge.dispute.lost',
      source: 'stripeWebhook',
      buildingId, floorId, unitId,
      ym: ym || '',
      invoiceId,
      chargeId,
      disputeId: dispute.id || '',
      amount: disputedAmt,
      before: recWasFlipped ? { status: 'paid', amount: disputedAmt } : null,
      after: recWasFlipped ? { status: 'bounced', amount: 0 } : null,
      note: `DISPUTE LOST: charge ${chargeId} ($${disputedAmt}) — funds reversed by bank. ` +
        (recWasFlipped
          ? `Ledger ${unitId}/${ym} flipped to 'bounced'.`
          : `No covering ledger row flipped (purpose=${purpose || 'rent'}) — manual attribution needed.`),
    });
  } catch (e) {
    logger.warn(`[stripe] dispute-lost audit write failed: ${e.message}`);
  }
  logger.error(`[stripe] DISPUTE LOST: charge ${chargeId} ($${disputedAmt}), invoice ${invoiceId}, unit ${unitId}/${ym || '-'} — ledger ${recWasFlipped ? "flipped to 'bounced'" : 'NOT flipped (manual attribution needed)'}`);
}

// ---- Webhook handlers ---------------------------------------------------

// H2 (Этап 4): dead-letter для webhook-платежей. Каждый молчаливый
// early-return в handleInvoicePaid обязан оставить след — иначе платёж
// исчезает без диагностики (Entry 70: 42 потерянных платежа, $25,674).
// try/catch внутри: сбой записи DL никогда не ломает сам webhook.
async function _webhookDeadLetter(docKey, payload) {
  try {
    await db.doc(`workspaces/${WORKSPACE_ID}/webhookDeadLetter/${docKey}`).set({
      ...payload,
      at: admin.firestore.FieldValue.serverTimestamp(),
      _ttl: admin.firestore.Timestamp.fromMillis(Date.now() + 90 * 24 * 60 * 60 * 1000),
    }, {merge: true});
  } catch (e) {
    logger.warn(`[stripe] dead-letter write failed for ${docKey}: ${e.message}`);
  }
}

async function handleInvoicePaid(invoice, eventId) {
  const meta = invoice.metadata || {};
  // Нормализованный customer id — нужен и для dead-letter до verify-блока.
  const _dlCustomerId = typeof invoice.customer === 'string'
    ? invoice.customer
    : (invoice.customer && invoice.customer.id) || null;
  const _dlKey = eventId || invoice.id;
  if (meta.source !== 'suitesforall' && meta.source !== 'auto') {
    logger.info(`[stripe] invoice ${invoice.id} not ours (source="${meta.source}"); ignored`);
    await _webhookDeadLetter(_dlKey, {
      invoiceId: invoice.id, unitId: meta.unitId || null, ym: meta.ym || null,
      customerId: _dlCustomerId, eventId: eventId || null, reason: 'not-ours-source',
    });
    return;
  }
  const {buildingId, floorId, unitId, ym, purpose} = meta;
  if (!buildingId || !floorId || !unitId) {
    logger.warn(`[stripe] invoice ${invoice.id} missing metadata; cannot route`);
    await _webhookDeadLetter(_dlKey, {
      invoiceId: invoice.id, unitId: unitId || null, ym: ym || null,
      customerId: _dlCustomerId, eventId: eventId || null, reason: 'missing-metadata',
    });
    return;
  }
  // CUSTOMER VERIFICATION — defense against payment hijack via crafted
  // metadata. Anyone with Stripe Dashboard access (or a leaked API key)
  // could create an invoice tagged source='suitesforall' + unitId='426'
  // and pay it from any random customer to mark our Suite 426 paid.
  // Verify the invoice's customer is one we actually know — either
  // tagged with this workspace's metadata, or already linked to the
  // unit's stripe.customerId in state.
  try {
    const customerId = typeof invoice.customer === 'string'
      ? invoice.customer
      : invoice.customer?.id;
    if (!customerId) {
      logger.warn(`[stripe] invoice ${invoice.id} has no customer; refusing to route`);
      await _webhookDeadLetter(_dlKey, {
        invoiceId: invoice.id, unitId, ym: ym || null,
        customerId: null, eventId: eventId || null, reason: 'no-customer',
      });
      return;
    }
    const state = await readWorkspaceState();
    const found = findUnit(state, {buildingId, floorId, unitId});
    const unitCustomerId = found?.unit?.stripe?.customerId || null;
    let trusted = false;
    if (unitCustomerId && unitCustomerId === customerId) {
      // Customer already linked to THIS unit — trusted.
      trusted = true;
    } else if (state.stripeCustomers) {
      // Customer appears in our workspace mapping — trusted.
      for (const k of Object.keys(state.stripeCustomers)) {
        if (state.stripeCustomers[k]?.customerId === customerId) {
          trusted = true;
          break;
        }
      }
    }
    if (!trusted) {
      // Last chance: fetch the customer and check workspace metadata.
      try {
        const stripe = getStripe();
        const cust = await stripe.customers.retrieve(customerId);
        if (cust && !cust.deleted && cust.metadata?.workspaceId === WORKSPACE_ID) {
          trusted = true;
        }
      } catch (custErr) {
        // H1: различаем «customer доказуемо не существует» (positive reject —
        // trusted остаётся false, идём в REJECTED-ветку) и transient-сбой
        // Stripe API (сеть/5xx/rate-limit) — его НЕЛЬЗЯ глотать: раньше он
        // маскировался под hijack-reject и платёж молча терялся. Пробрасываем
        // → внешний catch → 500 → Stripe Smart Retry.
        if (custErr && (custErr.code === 'resource_missing' || custErr.statusCode === 404)) {
          logger.warn(`[stripe] customer ${customerId} does not exist in Stripe: ${custErr.message}`);
        } else {
          throw custErr;
        }
      }
    }
    if (!trusted) {
      logger.error(`[stripe] REJECTED invoice ${invoice.id} for ${unitId}/${ym}: customer ${customerId} not in workspace state or tagged metadata. Possible payment hijack attempt — investigate Stripe Dashboard for unauthorized invoice creation.`);
      // Positive reject (hijack-защита) — сознательно 200 (retry бессмыслен),
      // но dead-letter обязателен: отказ должен быть виден оператору.
      await _webhookDeadLetter(_dlKey, {
        invoiceId: invoice.id, unitId, ym: ym || null,
        customerId, eventId: eventId || null, reason: 'customer-rejected',
      });
      return;
    }
  } catch (verifyErr) {
    // H1 — КОРЕНЬ Entry 70. Раньше: молчаливый return → 200 → платёж терялся.
    // Сюда попадают сбои verify-инфраструктуры (readWorkspaceState, Firestore
    // unavailable, проброшенный transient custErr). ВАЖНО: strip-сбои сюда НЕ
    // доходят — _rehydrateStateForStripCF, mutate-peek и _mirrorBuildingV2CF
    // глотают внутри себя; при strip=ON сбой зеркала по-прежнему теряет
    // платёж с 200+done (см. residual risk в Entry 72). Positive reject
    // выходит через return выше. Пробрасываем → 500 → Stripe Smart Retry.
    logger.error(`[stripe] customer verification failed for invoice ${invoice.id} — rethrowing for Stripe retry: ${verifyErr.message}`);
    throw verifyErr;
  }

  // Non-rent invoices — for deposit, flip the stamp status + release
  // any stale send-lock so the Move-in card shows ✓ Paid instead of
  // ✉ Sent. For other custom charges (late fees, keys) we still just
  // log, since there's no per-month matrix to update.
  if (purpose && purpose !== 'rent') {
    let shouldAuditNonRent = false;
    let depositFlipped = false;
    let nonRentUnitFound = false; // H2: 8-й молчаливый return (депозитный путь)
    const nonRentAmount = (invoice.amount_paid || invoice.total || 0) / 100;
    await mutateWorkspaceState((s) => {
      nonRentUnitFound = false; // сброс на transaction-retry мутатора
      const f = findUnit(s, {buildingId, floorId, unitId});
      if (!f) return;
      nonRentUnitFound = true;
      const u = f.unit;
      u.stripe = u.stripe || {};
      // Депозит — по штампу юнита (invoice id) ИЛИ по назначению счёта
      // (Entry 107: metadata.purpose === 'deposit'; слово «deposit» в описании —
      // только legacy custom-счета до отсечки). Раньше хватало слова в описании
      // у счёта ЛЮБОГО назначения: «Key card deposit» $25 или счёт за ущерб
      // «…not covered by deposit» перезаписывали штамп настоящего депозита.
      const isDepositByStamp = u.stripe.depositInvoice?.invoiceId === invoice.id;
      const isDepositByPurpose = _isDepositInvoiceCF(invoice);
      if (isDepositByStamp || isDepositByPurpose) {
        const priorDepStatus = u.stripe.depositInvoice?.status || null;
        u.stripe.depositInvoice = {
          ...(u.stripe.depositInvoice || {}),
          invoiceId: invoice.id,
          amount: nonRentAmount,
          status: 'paid',
          paidAt: (invoice.status_transitions?.paid_at || Math.floor(Date.now() / 1000)) * 1000,
        };
        delete u.stripe._sendingDepositAt;
        depositFlipped = priorDepStatus !== 'paid';
        // Activity-trail (Tony 2026-05-28) — webhook flipped deposit
        // status='paid' раньше молча. Пушим в u.outreach[] чтобы Unit
        // Activity tab показал событие. Idempotency через scan по
        // invoiceId — защита от Stripe Smart Retry.
        u.outreach = u.outreach || [];
        const hasPriorOutreach = u.outreach.some(
          e => e && e.kind === 'payment' && e.invoiceId === invoice.id
        );
        if (!hasPriorOutreach && depositFlipped) {
          u.outreach.push({
            ts: new Date().toISOString(),
            kind: 'payment',
            note: `Stripe payment received · deposit · $${nonRentAmount.toLocaleString()} (invoice ${invoice.number || invoice.id})`,
            by: 'stripe-webhook',
            byEmail: null,
            ym: 'deposit',
            amount: nonRentAmount,
            invoiceId: invoice.id,
            invoiceNumber: invoice.number || null,
            paidVia: 'stripe',
          });
          while (u.outreach.length > 100) u.outreach.shift();
          shouldAuditNonRent = true;
        }
      }
      // Broadcast signal for non-rent invoices too, so the Invoices page
      // and right-panel history flip the row to "paid" without a refresh.
      s._invoiceBus = {
        invoiceId: invoice.id,
        status: 'paid',
        ym: ym || null,
        purpose: purpose || 'custom',
        unitId, buildingId, floorId,
        amountPaid: nonRentAmount,
        amountRemaining: 0,
        at: Date.now(),
      };
    }, { rethrowMirrorFailure: true }); // правило №5: провал зеркала → 500 → Smart Retry
    // H2: unit не найден — non-rent платёж НЕ применён; dead-letter + выход.
    if (!nonRentUnitFound) {
      await _webhookDeadLetter(_dlKey, {
        invoiceId: invoice.id, unitId, ym: 'deposit',
        customerId: _dlCustomerId, eventId: eventId || null, reason: 'unit-not-found',
      });
      return;
    }
    // Audit write — same pattern as rent path, fires только после commit.
    if (shouldAuditNonRent) {
      try {
        await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
          ts: admin.firestore.FieldValue.serverTimestamp(),
          actor: 'stripe-webhook',
          action: 'payment.mark-paid',
          source: 'stripeWebhook',
          unitId,
          buildingId,
          floorId,
          ym: 'deposit',
          amount: nonRentAmount,
          before: { status: null, amount: 0 },
          after: { status: 'paid', amount: nonRentAmount },
          invoiceId: invoice.id,
          invoiceNumber: invoice.number || null,
          paidVia: 'stripe',
          note: `Stripe ${purpose} invoice paid: ${invoice.number || invoice.id} ($${nonRentAmount})`,
        });
      } catch (e) {
        logger.warn(`[stripe] non-rent audit-write failed for invoice ${invoice.id}: ${e.message}`);
      }
    }
    logger.info(`[stripe] non-rent invoice ${invoice.id} paid (purpose=${purpose}); stamp updated for ${unitId}`);
    return;
  }
  if (!ym) {
    logger.warn(`[stripe] rent invoice ${invoice.id} missing ym; cannot apply to matrix`);
    await _webhookDeadLetter(_dlKey, {
      invoiceId: invoice.id, unitId, ym: null,
      customerId: _dlCustomerId, eventId: eventId || null, reason: 'missing-ym',
    });
    return;
  }
  // Paid amount in cents → dollars. Use amount_paid not total because of discounts.
  // Явный null-check вместо falsy-fallback: amount_paid=0 (легитимный ноль,
  // напр. полностью закрытый кредит-нотой счёт) НЕ должен фолбэчить на
  // ПОЛНЫЙ total — иначе леджер записал бы несобранные деньги как собранные.
  const amount = (invoice.amount_paid != null ? invoice.amount_paid : (invoice.total || 0)) / 100;
  const chargeId = invoice.charge || null;
  const paidAt = (invoice.status_transitions?.paid_at || Math.floor(Date.now() / 1000)) * 1000;
  const paymentMethod = await inferPaymentMethod(invoice);

  // Activity-trail closure flags (Tony 2026-05-28). Webhook раньше молча
  // флипал u.payments[ym].status='paid' — Unit Activity tab не показывал
  // событие. Теперь фиксируем приход платежа В u.outreach[] (атомарно
  // с payments-flip'ом, внутри txn) и в workspaces/default/audit (после
  // успешного commit'а txn). Idempotency: outreach push защищён ранним
  // return'ом по `prior.status='paid'+invoiceId`, audit write защищён
  // флагом `shouldAuditPayment`.
  let shouldAuditPayment = false;
  let priorStatusForAudit = null;
  let unitFoundInMutate = false; // H2: false после mutate = unit-not-found → dead-letter
  // Entry 70 / audit P0 2026-07-03: rec'и для v2-зеркала захватываем ВНУТРИ
  // mutate — post-mutate re-read (_stateIfSyncV2) под strip рехидрируется из
  // ЕЩЁ НЕ обновлённой коллекции → свежая мутация отсутствует и зеркало
  // молча писало СТАРЫЙ rec (или ничего) — та же механика, что Entry 70.
  let paidRecForMirror = null;             // anchor u.payments[ym]
  let paidSiblingsForMirror = [];          // advance-prepay siblings: {ym, rec}

  await mutateWorkspaceState((s) => {
    unitFoundInMutate = false; // сброс на каждый transaction-retry мутатора
    paidRecForMirror = null;           // сброс захвата на transaction-retry
    paidSiblingsForMirror = [];        // (иначе retry утёк бы stale-захват)
    const f = findUnit(s, {buildingId, floorId, unitId});
    if (!f) {
      logger.warn(`[stripe] invoice ${invoice.id}: unit ${unitId} not found`);
      return;
    }
    unitFoundInMutate = true;
    f.unit.payments = f.unit.payments || {};
    const prior = f.unit.payments[ym] || {};
    if (prior.status === 'paid' && prior.stripe?.invoiceId === invoice.id) {
      logger.info(`[stripe] invoice ${invoice.id} already applied to ${unitId}/${ym}`);
      // Идемпотентный retry вебхука: rec уже в монолите — захватываем его,
      // чтобы retry чинил зеркало, если первый mirror-write не прошёл
      // (прежнее поведение re-read'а, но из txn-снапшота, не из рехидрации).
      paidRecForMirror = f.unit.payments[ym];
      // Паритет со старым post-mutate rescan'ом: siblings advance-prepay,
      // уже flip'нутые прошлой доставкой (paidVia='stripe-advance' +
      // stripe.invoiceId === invoice.id), тоже re-mirror'им на retry —
      // иначе crash между anchor- и sibling-mirror оставил бы v2-доки
      // siblings навсегда stale (audit 2026-07-03 Finding A).
      for (const sibYm of Object.keys(f.unit.payments)) {
        if (sibYm === ym || sibYm === 'deposit') continue;
        const sib = f.unit.payments[sibYm];
        if (sib && typeof sib === 'object' && sib.paidVia === 'stripe-advance' &&
            sib.stripe && sib.stripe.invoiceId === invoice.id) {
          paidSiblingsForMirror.push({ ym: sibYm, rec: sib });
        }
      }
      return;
    }
    // PRESERVE PRIOR PAYMENT — if a prior record exists (manual payment,
    // earlier invoice for the same month, waiver), don't blow it away.
    // Stash it into a per-month history array so the operator can see
    // the full sequence later, and keep the original paidVia/paidBy/
    // receiptUrl/memo intact at the top level when we already had a
    // manual entry. Without this, a webhook for a NEW invoice in the
    // same month silently overwrote prior manual records — operators
    // lost paper trails for cash/check payments they'd recorded.
    const priorHistory = Array.isArray(prior.history) ? prior.history.slice() : [];
    if (prior.status && (prior.amount > 0 || prior.paidVia || prior.stripe?.invoiceId)) {
      priorHistory.push({
        ts: new Date().toISOString(),
        status: prior.status,
        amount: prior.amount || 0,
        paidVia: prior.paidVia || prior.paidMethod || null,
        paidBy: prior.paidBy || null,
        invoiceId: prior.stripe?.invoiceId || null,
        receiptUrl: prior.receiptUrl || null,
        memo: prior.memo || null,
        replacedBy: invoice.id,
        replacedReason: 'webhook-paid-replaces-prior',
      });
    }
    // Cap history at 10 — any single month with > 10 payment events is
    // an operator workflow problem, not data we need to keep.
    while (priorHistory.length > 10) priorHistory.shift();

    f.unit.payments[ym] = {
      status: 'paid',
      amount,
      date: new Date(paidAt).toISOString().slice(0, 10),
      // Carry forward operator-set fields when the prior was a real
      // payment, so the manual paper trail is not lost on the rendered
      // ledger. The webhook's machine fields go into `stripe` below.
      ...(prior.paidVia ? { paidVia: prior.paidVia } : {}),
      ...(prior.paidBy ? { paidBy: prior.paidBy } : {}),
      ...(prior.memo ? { memo: prior.memo } : {}),
      ...(prior.receiptUrl ? { receiptUrl: prior.receiptUrl, receiptPath: prior.receiptPath } : {}),
      // Discount-метаданные (stripeDiscountInvoice) обязаны пережить
      // пересборку rec — иначе оплата скидочного счёта стирает запись скидки.
      ..._discountFieldsOf(prior),
      ...(priorHistory.length ? { history: priorHistory } : {}),
      stripe: {
        invoiceId: invoice.id,
        chargeId,
        paymentMethod,
        hostedInvoiceUrl: invoice.hosted_invoice_url || null,
        paidAt,
      },
    };
    // Entry 70: захват свежезаписанного anchor-rec для зеркала после commit'а.
    paidRecForMirror = f.unit.payments[ym];
    // Multi-month advance prepayment (FIXES_LOG Entry 30) — frontend
    // застампил несколько месяцев с одним и тем же stripeInvoiceId +
    // paidVia='stripe-advance'. Сейчас, когда tenant заплатил по invoice,
    // ВСЕ покрытые месяцы должны flip'нуться в paid одновременно.
    //
    // Сканируем все u.payments[*] вместо чтения coversInvoiceMonths с
    // anchor-месяца — защита от случая, когда frontend stamp на anchor
    // был перезаписан (мы это только что сделали выше). Sibling-месяцы
    // всё ещё держат ссылку через stripeInvoiceId.
    try {
      let coveredCount = 0;
      const pmap = f.unit.payments || {};
      for (const sibYm of Object.keys(pmap)) {
        if (sibYm === ym) continue;  // anchor уже выставлен выше
        const sib = pmap[sibYm];
        if (!sib || typeof sib !== 'object') continue;
        if (sib.paidVia !== 'stripe-advance') continue;
        if (sib.stripeInvoiceId !== invoice.id) continue;
        // Sibling помечен как покрытый этим advance invoice — flip в paid.
        const sibPriorHistory = Array.isArray(sib.history) ? sib.history.slice() : [];
        if (sib.status) {
          sibPriorHistory.push({
            ts: new Date().toISOString(),
            status: sib.status,
            amount: sib.amount || 0,
            paidVia: sib.paidVia,
            invoiceId: invoice.id,
            replacedBy: invoice.id,
            replacedReason: 'webhook-advance-paid',
          });
          while (sibPriorHistory.length > 10) sibPriorHistory.shift();
        }
        pmap[sibYm] = {
          status: 'paid',
          amount: sib.amount || 0,
          date: new Date(paidAt).toISOString().slice(0, 10),
          paidVia: 'stripe-advance',
          paidAtIso: new Date(paidAt).toISOString(),
          memo: sib.memo || `Prepaid as part of advance invoice ${invoice.id}`,
          ...(sib.sentBy ? { sentBy: sib.sentBy } : {}),
          ...(sib.coversInvoiceMonths ? { coversInvoiceMonths: sib.coversInvoiceMonths } : {}),
          ...(sibPriorHistory.length ? { history: sibPriorHistory } : {}),
          stripe: {
            invoiceId: invoice.id,
            chargeId,
            paymentMethod,
            hostedInvoiceUrl: invoice.hosted_invoice_url || null,
            paidAt,
            advance: true,
          },
        };
        // Entry 70: захват sibling-rec для зеркала ('deposit' в v2 не зеркалим —
        // паритет с прежним post-mutate фильтром sibYm !== 'deposit').
        if (sibYm !== 'deposit') {
          paidSiblingsForMirror.push({ ym: sibYm, rec: pmap[sibYm] });
        }
        coveredCount++;
      }
      if (coveredCount > 0) {
        logger.info(`[stripe] ✓ advance-paid: ${unitId} also flipped ${coveredCount} sibling month(s) via invoice ${invoice.id}`);
      }
    } catch (e) {
      logger.warn(`[stripe] advance-paid sweep failed: ${e.message}`);
    }
    f.unit.stripe = f.unit.stripe || {};
    f.unit.stripe.customerId = invoice.customer || f.unit.stripe.customerId;
    // Штамп только ВПЕРЁД (регрессия 412, 2026-07-02): оплата СТАРОГО открытого
    // инвойса (напр. июньского при уже отправленном июльском) не должна
    // откатывать lastInvoiceYm — иначе статус-пилл/карта теряют текущий месяц.
    // '>=': same-month перештамповка на реально закрывший месяц инвойс — ок.
    {
      const _curStampYm = String(f.unit.stripe.lastInvoiceYm || '');
      if (/^\d{4}-\d{2}$/.test(ym) && (!/^\d{4}-\d{2}$/.test(_curStampYm) || ym >= _curStampYm)) {
        f.unit.stripe.lastInvoiceId = invoice.id;
        f.unit.stripe.lastInvoiceYm = ym;
      }
    }
    // Clear any dead send-lock — the invoice is paid, the send clearly
    // finished. Prevents the ⏳ spinner from lingering on paid rows.
    delete f.unit.stripe._sendingRentAt;
    // Clear auto-charge failure flag — this unit just successfully paid,
    // so whatever failed previously has been resolved (card replaced,
    // Smart Retry succeeded, or tenant paid manually).
    delete f.unit.stripe.lastChargeFailure;
    // If this rent invoice is the tracked move-in rent, mark it paid.
    if (f.unit.stripe.moveInRent?.invoiceId === invoice.id) {
      f.unit.stripe.moveInRent.status = 'paid';
    }
    // Activity-trail (Tony 2026-05-28). Push в u.outreach[] чтобы Unit
    // Activity tab показал «Stripe payment received» c suммой, ym,
    // invoice id. Защищаемся от дублей при retries вебхука — Stripe
    // делает Smart Retry 4 раза за 3 недели; ранний return выше уже
    // блокирует второй проход когда prior.status='paid'+stripe.invoiceId
    // совпадает, но дополнительная проверка outreach по invoiceId
    // покрывает edge-кейс когда state был восстановлен из backup'а.
    f.unit.outreach = f.unit.outreach || [];
    const hasPriorOutreach = f.unit.outreach.some(
      e => e && e.kind === 'payment' && e.invoiceId === invoice.id
    );
    if (!hasPriorOutreach) {
      const methodLbl = paymentMethod
        ? ({card:'Card', ach:'Bank transfer', us_bank_account:'Bank transfer', wire:'Wire', cash:'Cash'})[paymentMethod] || paymentMethod
        : 'Stripe';
      f.unit.outreach.push({
        ts: new Date().toISOString(),
        kind: 'payment',
        note: `Stripe payment received · ${ym} rent · $${amount.toLocaleString()} · ${methodLbl} (invoice ${invoice.number || invoice.id})`,
        by: 'stripe-webhook',
        byEmail: null,
        ym,
        amount,
        invoiceId: invoice.id,
        invoiceNumber: invoice.number || null,
        paidVia: paymentMethod || 'stripe',
        chargeId: chargeId || null,
      });
      while (f.unit.outreach.length > 100) f.unit.outreach.shift();
      shouldAuditPayment = true;
      priorStatusForAudit = prior.status || null;
    }
    // Broadcast a slim signal so the client's onSnapshot handler can
    // patch the matching row in _invoicesCache in real time (without
    // re-fetching the whole Stripe list). Lives on state root — not
    // copied into fbApplyRemote's key set, but readable from doc.state.
    s._invoiceBus = {
      invoiceId: invoice.id,
      status: 'paid',
      ym: ym || null,
      purpose: purpose || 'rent',
      unitId, buildingId, floorId,
      amountPaid: amount,
      amountRemaining: 0,
      at: Date.now(),
    };
  }, { rethrowMirrorFailure: true }); // правило №5: провал зеркала → 500 → Smart Retry
  // H2: unit не найден — платёж НЕ применён (txn закоммитился без изменений).
  // Dead-letter + выход: audit/mirror-v2 без unit'а не имеют смысла.
  if (!unitFoundInMutate) {
    await _webhookDeadLetter(_dlKey, {
      invoiceId: invoice.id, unitId, ym,
      customerId: _dlCustomerId, eventId: eventId || null, reason: 'unit-not-found',
    });
    return;
  }
  // Audit write — fires только после успешного commit'а txn и только
  // если outreach push был выполнен (shouldAuditPayment=true). Pattern
  // зеркалит client'ский recordAuditClient('payment.mark-paid', …)
  // из submitManualPayment, чтобы Settings → Audit log показывал все
  // mark-paid события из обоих источников одинаково.
  if (shouldAuditPayment) {
    try {
      await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
        ts: admin.firestore.FieldValue.serverTimestamp(),
        actor: 'stripe-webhook',
        action: 'payment.mark-paid',
        source: 'stripeWebhook',
        unitId,
        buildingId,
        floorId,
        ym,
        amount,
        before: { status: priorStatusForAudit, amount: 0 },
        after: { status: 'paid', amount },
        invoiceId: invoice.id,
        invoiceNumber: invoice.number || null,
        chargeId: chargeId || null,
        paidVia: paymentMethod || 'stripe',
        note: `Stripe rent invoice paid: ${invoice.number || invoice.id} ($${amount} for ${ym})`,
      });
    } catch (e) {
      logger.warn(`[stripe] audit-write failed for invoice ${invoice.id}: ${e.message}`);
    }
  }
  // Phase 1 dual-write — зеркалим anchor + advance-prepay siblings в v2.
  // Entry 70 / audit P0 2026-07-03: rec'и захвачены ВНУТРИ mutate в момент
  // записи (paidRecForMirror / paidSiblingsForMirror) — post-mutate re-read
  // убран, под strip он рехидрировался из ещё-не-обновлённой коллекции и
  // зеркалил старый rec (silent loss). _stateIfSyncV2 остаётся только gate.
  // Sibling-deposit по-прежнему исключён на захвате — он лежит в
  // u.stripe.depositInvoice, не в payments (v2 зеркало только per-month rent).
  try {
    const syncState = await _stateIfSyncV2();
    if (syncState) {
      if (paidRecForMirror) {
        await _writePaymentV2(buildingId, floorId, unitId, ym, paidRecForMirror);
      }
      for (const sib of paidSiblingsForMirror) {
        await _writePaymentV2(buildingId, floorId, unitId, sib.ym, sib.rec);
      }
    }
  } catch (e) {
    // Аудит 2026-07-16: пробрасываем — вебхук 500-ит, Stripe ретраит (протокол 'processing'/attempts), персистентный сбой уходит в dead-letter вместо тихой потери оплаты.
    logger.error(`[mirror-v2:invoice-paid] ${invoice.id}: ${e.message}`);
    throw e;
  }
  logger.info(`[stripe] ✓ paid: ${unitId}/${ym} via invoice ${invoice.id} ($${amount})`);
}

async function handleInvoiceFailed(invoice) {
  const meta = invoice.metadata || {};
  if (meta.source !== 'suitesforall' && meta.source !== 'auto') return;
  const {buildingId, floorId, unitId, ym} = meta;
  if (!buildingId || !floorId || !unitId || !ym) {
    // Аудит P1 2026-07-03 (правило №5): раньше — полностью молчаливый return.
    logger.warn(`[stripe] invoice.payment_failed ${invoice.id} missing metadata`);
    await _webhookDeadLetter(`${invoice.id}-failed-missing-metadata`, {
      invoiceId: invoice.id, unitId: unitId || null, ym: ym || null,
      customerId: (typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id) || null,
      eventId: null, reason: 'missing-metadata', handler: 'invoice.payment_failed',
    });
    return;
  }

  let failedUnitFound = false; // аудит P1: unit-not-found → dead-letter, не молчание
  await mutateWorkspaceState((s) => {
    failedUnitFound = false;   // сброс на transaction-retry мутатора
    const f = findUnit(s, {buildingId, floorId, unitId});
    if (!f) return;
    failedUnitFound = true;
    f.unit.payments = f.unit.payments || {};
    if (f.unit.payments[ym]?.status === 'paid') return;
    f.unit.payments[ym] = {
      status: 'late',
      amount: (invoice.amount_due || 0) / 100,
      // Discount-метаданные обязаны пережить и failed-пересборку rec
      // (autoPay-счёт со скидкой может зафейлиться — след скидки не стираем).
      ..._discountFieldsOf(f.unit.payments[ym]),
      stripe: {
        invoiceId: invoice.id,
        hostedInvoiceUrl: invoice.hosted_invoice_url || null,
        attemptCount: invoice.attempt_count || 1,
        failureCode: invoice.last_finalization_error?.code
          || invoice.last_finalization_error?.type
          || 'charge_failed',
        failureMessage: invoice.last_finalization_error?.message || null,
      },
    };
    // Multi-month advance — если этот failed invoice покрывал несколько
    // месяцев, sibling-месяцы тоже flip'аем обратно из 'open' в 'late'.
    // Иначе они застряли бы в 'open' (cron их skip'ает) пока tenant
    // не оплатит — но он не может, потому что invoice failed. И оператор
    // ничего нового не выставит, потому что rent grid думает «всё OK».
    try {
      let siblingCount = 0;
      const pmap = f.unit.payments || {};
      for (const sibYm of Object.keys(pmap)) {
        if (sibYm === ym) continue;
        const sib = pmap[sibYm];
        if (!sib || typeof sib !== 'object') continue;
        if (sib.paidVia !== 'stripe-advance') continue;
        if (sib.stripeInvoiceId !== invoice.id) continue;
        if (sib.status === 'paid') continue;  // уже paid — не трогаем
        const sibHist = Array.isArray(sib.history) ? sib.history.slice() : [];
        sibHist.push({
          ts: new Date().toISOString(),
          status: sib.status,
          invoiceId: invoice.id,
          replacedReason: 'webhook-advance-failed',
        });
        while (sibHist.length > 10) sibHist.shift();
        pmap[sibYm] = {
          status: 'late',
          amount: sib.amount || 0,
          paidVia: 'stripe-advance',
          memo: sib.memo || `Advance invoice ${invoice.id} failed — see anchor month ${ym}`,
          ...(sib.coversInvoiceMonths ? { coversInvoiceMonths: sib.coversInvoiceMonths } : {}),
          ...(sib.sentBy ? { sentBy: sib.sentBy } : {}),
          history: sibHist,
          stripe: {
            invoiceId: invoice.id,
            hostedInvoiceUrl: invoice.hosted_invoice_url || null,
            attemptCount: invoice.attempt_count || 1,
            failedSibling: true,
          },
        };
        siblingCount++;
      }
      if (siblingCount > 0) {
        logger.warn(`[stripe] ✗ advance-failed: ${unitId} also flipped ${siblingCount} sibling month(s) to late via invoice ${invoice.id}`);
      }
    } catch (e) {
      logger.warn(`[stripe] advance-failed sweep failed: ${e.message}`);
    }
    // Surface a persistent "auto-charge failed" stamp on the unit itself
    // so the floor map + rent roll can render a red ! badge and
    // dashboards can count failures. Cleared when a subsequent invoice
    // for the same unit is paid (see handleInvoicePaid).
    f.unit.stripe = f.unit.stripe || {};
    f.unit.stripe.lastChargeFailure = {
      invoiceId: invoice.id,
      ym,
      hostedInvoiceUrl: invoice.hosted_invoice_url || null,
      attemptCount: invoice.attempt_count || 1,
      failedAt: new Date().toISOString(),
      amount: (invoice.amount_due || 0) / 100,
      code: invoice.last_finalization_error?.code || 'charge_failed',
    };
    // Broadcast signal so the Invoices page flips row to past_due/failed
    // visual state in real time.
    s._invoiceBus = {
      invoiceId: invoice.id,
      status: 'failed',
      ym: ym || null,
      purpose: meta.purpose || 'rent',
      unitId, buildingId, floorId,
      amountPaid: 0,
      amountRemaining: (invoice.amount_due || 0) / 100,
      attemptCount: invoice.attempt_count || 1,
      code: invoice.last_finalization_error?.code || 'charge_failed',
      at: Date.now(),
    };
  }, { rethrowMirrorFailure: true }); // правило №5: провал зеркала → 500 → Smart Retry
  // Аудит P1 2026-07-03: unit не найден — fail-статус НЕ записан; dead-letter.
  if (!failedUnitFound) {
    await _webhookDeadLetter(`${invoice.id}-failed-unit-not-found`, {
      invoiceId: invoice.id, unitId, ym,
      customerId: (typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id) || null,
      eventId: null, reason: 'unit-not-found', handler: 'invoice.payment_failed',
    });
    return;
  }
  logger.warn(`[stripe] ✗ failed: ${unitId}/${ym} on invoice ${invoice.id} (attempt ${invoice.attempt_count || 1})`);

  // Audit — payment failure is a money operation; operator needs a
  // forensic trail (when did it first fail, how many retries, what
  // failure code) without digging through Cloud Function logs.
  try {
    await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
      ts: admin.firestore.FieldValue.serverTimestamp(),
      actor: 'stripe-webhook',
      action: 'payment.failed',
      source: 'stripeWebhook',
      buildingId, floorId, unitId,
      ym: ym || '',
      invoiceId: invoice.id,
      amount: (invoice.amount_due || 0) / 100,
      note: `Charge failed (attempt ${invoice.attempt_count || 1}): ${
        invoice.last_finalization_error?.code || 'charge_failed'}` +
        (invoice.last_finalization_error?.message ? ' — ' + String(invoice.last_finalization_error.message).slice(0, 200) : ''),
    });
  } catch (auditErr) {
    logger.warn('[stripe] payment.failed audit write failed: ' + auditErr.message);
  }
}

async function handleSubscriptionUpdate(sub) {
  const meta = sub.metadata || {};
  if (meta.source !== 'suitesforall' && meta.source !== 'auto') return;
  const {buildingId, floorId, unitId} = meta;
  if (!buildingId || !floorId || !unitId) return;

  await mutateWorkspaceState((s) => {
    const f = findUnit(s, {buildingId, floorId, unitId});
    if (!f) return;
    f.unit.stripe = f.unit.stripe || {};
    f.unit.stripe.subscriptionId = sub.id;
    f.unit.stripe.subscriptionStatus = sub.status;
    f.unit.stripe.autoPayEnabled = sub.status === 'active' || sub.status === 'trialing';
  });
  logger.info(`[stripe] subscription ${sub.id} for ${unitId} → ${sub.status}`);
}

// Handle customer.deleted — fired when a Stripe customer is deleted
// via Dashboard or API. Walks the workspace state and unlinks any unit
// pointing to this customer (clears u.stripe.customerId and the
// email→customer mapping). Without this handler, units keep stale
// customerIds and subsequent invoice attempts fail silently.
async function handleCustomerDeleted(customer) {
  if (!customer || !customer.id) return;
  const customerId = customer.id;
  const customerEmail = (customer.email || '').toLowerCase();
  await mutateWorkspaceState((s) => {
    let unlinked = 0;
    // Walk every unit looking for the customerId.
    for (const b of (s.buildings || [])) {
      for (const f of (b.floors || [])) {
        for (const u of (f.units || [])) {
          if (u?.stripe?.customerId === customerId) {
            u.stripe.customerId = null;
            u.stripe.customerDeletedAt = new Date().toISOString();
            unlinked++;
          }
        }
      }
    }
    // Drop email → customer mapping.
    if (customerEmail && s.stripeCustomers && s.stripeCustomers[customerEmail]?.customerId === customerId) {
      delete s.stripeCustomers[customerEmail];
    }
    s._customerDeletedSignal = {
      customerId,
      email: customerEmail,
      unitsUnlinked: unlinked,
      at: Date.now(),
    };
  });
  logger.warn(`[stripe] customer ${customerId} (${_maskEmail(customerEmail)}) deleted in Stripe — workspace state unlinked`); // PII-маск (аудит P2)
  // Audit — high-impact (future invoices for this tenant will require
  // creating a new customer). Operator needs to know.
  try {
    await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
      ts: admin.firestore.FieldValue.serverTimestamp(),
      actor: 'stripe-webhook',
      action: 'customer.deleted',
      source: 'stripeWebhook',
      note: `Stripe customer ${customerId} (${customerEmail || 'no-email'}) was deleted. All units pointing to this customer have been unlinked. Future invoices will create a NEW Stripe customer record.`,
    });
  } catch (e) {
    logger.warn('[stripe] customer.deleted audit write failed: ' + e.message);
  }
}

async function handleSubscriptionDelete(sub) {
  const meta = sub.metadata || {};
  if (meta.source !== 'suitesforall' && meta.source !== 'auto') return;
  const {buildingId, floorId, unitId} = meta;
  if (!buildingId || !floorId || !unitId) return;

  await mutateWorkspaceState((s) => {
    const f = findUnit(s, {buildingId, floorId, unitId});
    if (!f) return;
    f.unit.stripe = f.unit.stripe || {};
    f.unit.stripe.subscriptionId = null;
    f.unit.stripe.subscriptionStatus = 'canceled';
    f.unit.stripe.autoPayEnabled = false;
  });
  logger.info(`[stripe] subscription ${sub.id} for ${unitId} canceled`);

  // Audit — subscription cancellation stops future auto-billing for
  // this tenant. Operator needs to know it happened (especially when
  // canceled via Stripe Dashboard, not via our app).
  try {
    await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
      ts: admin.firestore.FieldValue.serverTimestamp(),
      actor: 'stripe-webhook',
      action: 'subscription.canceled',
      source: 'stripeWebhook',
      buildingId, floorId, unitId,
      note: `Subscription ${sub.id} canceled (source: ${sub.cancellation_details?.reason || 'unknown'})${sub.cancellation_details?.comment ? ' — ' + String(sub.cancellation_details.comment).slice(0, 200) : ''}. Future auto-pay invoices will NOT be sent for this unit until a new subscription is created.`,
    });
  } catch (e) {
    logger.warn('[stripe] subscription.canceled audit write failed: ' + e.message);
  }
}

// Best-effort: figure out if a paid invoice used ACH or card. Useful for
// displaying the method on the paid-cell badge.
async function inferPaymentMethod(invoice) {
  try {
    // Webhook payloads from Stripe sometimes already include the
    // expanded charge object (depends on event subscription config).
    // Check first to avoid the extra round-trip — every saved RPC
    // halves webhook handler latency at high volume.
    if (invoice.charge && typeof invoice.charge === 'object'
        && invoice.charge.payment_method_details?.type) {
      return invoice.charge.payment_method_details.type;
    }
    // Same for payment_intent if expanded.
    if (invoice.payment_intent && typeof invoice.payment_intent === 'object'
        && invoice.payment_intent.charges?.data?.[0]?.payment_method_details?.type) {
      return invoice.payment_intent.charges.data[0].payment_method_details.type;
    }
    if (!invoice.charge) return 'unknown';
    // Last-resort: explicit retrieve. Use expand to grab payment_method
    // details in the same call instead of a second separate retrieve.
    const stripe = getStripe();
    const ch = await stripe.charges.retrieve(invoice.charge, {
      expand: ['payment_method'],
    });
    return ch.payment_method_details?.type || 'unknown';
  } catch (err) {
    return 'unknown';
  }
}

// =========================================================================
// ===== Scheduled auto-invoice runner =====================================
// =========================================================================
// Fires daily (UTC midnight). For each occupied unit with auto-invoicing
// enabled, checks if TODAY is the send-day (config.sendDay) and whether
// NEXT MONTH's rent has already been invoiced. If not, creates a Stripe
// invoice via the same helper createStripeInvoice uses.
//
// Safety:
//   - Idempotent: checks u.stripe.autoSentYm so one-per-month is enforced
//   - Skips: no email, no rent, already-paid-next-month, missing customer
//   - Respects per-unit override (u.autoInvoice === 'off' wins over global)
//
// Deploy: `firebase deploy --only functions:runAutoInvoices`
// Verify: `firebase functions:log --only runAutoInvoices`
// =========================================================================
const {onSchedule} = require('firebase-functions/v2/scheduler');

// Версия ключа идемпотентности авто-счёта. 2026-07 backfill-$0 инцидент:
// прогон с багом израсходовал ключи `auto-rent-<id>-2026-07(+суффиксы)`;
// Stripe кэширует идемпотентные ответы 24ч → повтор с тем же ключом вернул бы
// кэшированный ПУСТОЙ $0-инвойс. Сегмент версии заставляет Stripe промахнуться
// мимо кэша. КОНСТАНТА фиксированная (не timestamp/random) → плановый крон
// детерминирован per (unit, ym, версия): in-run retry того же юнита = ТОТ ЖЕ
// новый инвойс, дубля нет. bump v2→v3 = рычаг оператора для форс-перевыставления
// в 24ч; он ОТКЛЮЧАЕТ защиту идемпотентности → применять ТОЛЬКО с подтверждённо-
// пустым Stripe Search и очищенными штампами (см. runbook).
// Month-to-month / открытая лиза (Tony 2026-07-01). ЗЕРКАЛО клиентского
// _isMonthToMonth в floor-map-editor.html — правь ОБЕ копии синхронно. Такая
// лиза НЕ «истекает»: не гейтим биллинг/aging по u.until. Признаки: leaseTerm
// ∈ {mtm, m2m, 1} ('1'-мес термин катится помесячно; '1' в выпадашке нет —
// импорт/легаси) ИЛИ конец раньше начала (битые данные). Прод-даты ISO →
// сравниваем строки YYYY-MM-DD; не-ISO → clause no-op (fail-safe).
function _isMonthToMonth(u) {
  if (!u) return false;
  const t = String(u.leaseTerm || '').trim().toLowerCase();
  if (t === 'mtm' || t === 'm2m' || t === '1') return true;
  const s = String(u.leaseStart || u.signed || '').slice(0, 10);
  const e = String(u.until || u.leaseEnd || '').slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s) && /^\d{4}-\d{2}-\d{2}$/.test(e) && e < s) return true;
  return false;
}

const AUTO_INV_KEY_VER = 'v2';

const _runAutoInvoicesHandler = async (opts) => {
    opts = opts || {};
    const _targetYm = opts.ym || null;        // ручной backfill за конкретный ym
    const _forceDryRun = !!opts.forceDryRun;  // не звать Stripe на создание — только собрать список
    const _ignoreSendDay = !!opts.ym;         // при явном ym игнорируем send-day gate
    // Частичная отправка: не более N eligible-юнитов за прогон (0 = без лимита).
    // Уже выставленные пропускаются дедупом → следующий прогон шлёт следующие N.
    const _limit = (opts.limit != null && +opts.limit > 0) ? Math.floor(+opts.limit) : 0;
    const stateRef = db.doc(`workspaces/${WORKSPACE_ID}/data/state`);
    const snap = await stateRef.get();
    if (!snap.exists) { logger.info('[auto-invoice] no state doc, skipping'); return; }
    const state = snap.data().state || {};
    // Strip-aware: под settings.syncBuildingsStrip монолит несёт buildings:[] —
    // реальные здания живут в коллекции. Без гидрации цикл ниже идёт по НУЛЮ
    // юнитов и счёт не выставляется НИКОМУ (регресс миграции buildings-strip).
    // No-op при strip off — поведение прежнее.
    await _rehydrateStateForStripCF(state);
    const cfg = (state.settings && state.settings.autoInvoice) || {};
    // Каскадный gate: workspace ← building ← floor ← unit. Если ни на
    // одном уровне auto-invoice НЕ включён — выходим (быстрый путь
    // для случая когда оператор сознательно выключил автосчёт везде).
    // Иначе идём в per-unit loop, где каскад проверяется на каждом
    // юните (FIXES_LOG Entry 33 — синхронизация каскада cron'а с
    // клиентским isAutoInvoiceEnabledFor + getEffectiveAutoInvoiceConfig).
    let anyAutoEnabledAnywhere = !!cfg.enabled;
    if (!anyAutoEnabledAnywhere) {
      outer: for (const b of (state.buildings || [])) {
        if (b?.billingRulesOverride?.autoInvoice?.enabled === true) {
          anyAutoEnabledAnywhere = true; break;
        }
        for (const f of (b.floors || [])) {
          if (f?.billingRulesOverride?.autoInvoice?.enabled === true) {
            anyAutoEnabledAnywhere = true; break outer;
          }
          for (const u of (f.units || [])) {
            if (u?.autoInvoice === 'on') {
              anyAutoEnabledAnywhere = true; break outer;
            }
          }
        }
      }
    }
    if (!anyAutoEnabledAnywhere) {
      logger.info('[auto-invoice] no auto-invoice enabled anywhere (workspace + per-building + per-floor + per-unit all off), skipping');
      return;
    }
    if (!cfg.enabled) {
      logger.info('[auto-invoice] workspace toggle off — walking cascade for per-building/floor/unit overrides');
    }

    // МЁРТВЫЙ CHECKPOINT УДАЛЁН (аудит P2 2026-07-03). Здесь раньше жил
    // per-unit checkpoint (_shouldProcessUnit / _markUnitProcessed +
    // globals __autoInv*), задуманный как resume после mid-run timeout.
    // Он был НЕДОСТИЖИМ: помощники экспонировались в globalThis, но
    // per-unit цикл ниже их НИКОГДА не вызывал (grep подтверждал только
    // определения + экспозицию), поэтому newCheckpoint не пополнялся, а
    // единственная запись шла в самом конце — которую SIGKILL на 540s
    // теряет ДО срабатывания. Инкрементальные mid-run-штампы завести
    // аддитивно нельзя без нового Firestore-write на каждый юнит внутри
    // денежного цикла (лишний failure-surface + затрагивает P0/batch-1
    // путь), поэтому — удаляем.
    //
    // Resume-безопасность УЖЕ обеспечена без чекпоинта: перед выпуском
    // каждый юнит проверяет durable-штамп `u.stripe.autoSentYm === nextYm`
    // (см. ~:5078 и mutate-запись ~:5460), который живёт в самом state.
    // Свежий cron-тик (или ручной Run-now) просто пропускает уже
    // выставленные юниты по этому штампу — half-run никогда не
    // дублирует. TIME_BUDGET-abort тоже не нужен: batch уже bounded
    // (autoSentYm + Stripe-idempotencyKey), недосланные юниты добьёт
    // следующий тик. Телеметрия последнего запуска пишется в конце
    // (см. persist ниже, best-effort, не влияет на корректность).
    const checkpointRef = db.doc(`workspaces/${WORKSPACE_ID}/cronProgress/auto-invoice`);

    const today = new Date();
    // New config: sendBeforeDays = N days BEFORE the 1st of next month.
    // Computed per-cycle so it handles variable month lengths (28/29/30/31).
    // Legacy fallback: if only sendDay is set, convert (31 - sendDay) to
    // approximate the equivalent "days before 1st". Both coexist until
    // a workspace saves new-style settings.
    let globalBefore;
    if (cfg.sendBeforeDays != null) {
      globalBefore = Math.max(1, Math.min(28, +cfg.sendBeforeDays || 0)) || 10;
    } else if (cfg.sendDay) {
      globalBefore = Math.max(1, Math.min(28, 31 - (+cfg.sendDay || 0))) || 10;
    } else {
      globalBefore = 10;
    }
    const globalDueDays = Math.max(1, Math.min(30, +cfg.daysUntilDue || 10));

    // Target = 1st of NEXT month in UTC. nextYm is the YYYY-MM key.
    // The "should we fire today?" check moved INTO the per-unit loop
    // below so per-unit autoInvoiceBeforeDays overrides can schedule
    // different units on different days (e.g. building-wide default
    // = 10 days before 1st, but suite 437 is 15 days before).
    //
    // TIMEZONE-AWARE: when state.settings.timeZone is set (e.g.
    // 'America/Los_Angeles'), compute "today" and "1st of next month"
    // in that zone instead of UTC. Otherwise the cron firing at 09:00
    // UTC means owners on PT see invoices generated 1-2 AM local —
    // and the "1st of next month" calculation crosses days at the
    // wrong moment near month boundaries (Sep 1 PT ≠ Sep 1 UTC for
    // the period Aug 31 17:00 PT - Sep 1 00:00 UTC).
    const wsTimeZone = (state.settings && state.settings.timeZone) || 'UTC';
    let nm, nextYm, todayInZone;
    try {
      // Use Intl.DateTimeFormat to extract Y/M/D in the workspace zone.
      const fmt = new Intl.DateTimeFormat('en-US', {
        timeZone: wsTimeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      });
      const parts = fmt.formatToParts(today).reduce((a, p) => {
        if (p.type !== 'literal') a[p.type] = +p.value;
        return a;
      }, {});
      // Build a UTC-anchored Date at the local 1st-of-next-month for
      // arithmetic (subtracting days in ms is simpler this way).
      let nmYear = parts.year, nmMonth = parts.month;  // 1-indexed
      nmMonth += 1;
      if (nmMonth > 12) { nmMonth = 1; nmYear += 1; }
      nm = new Date(Date.UTC(nmYear, nmMonth - 1, 1));
      nextYm = `${nmYear}-${String(nmMonth).padStart(2, '0')}`;
      todayInZone = parts;
      logger.info(`[auto-invoice] timezone=${wsTimeZone} today=${parts.year}-${String(parts.month).padStart(2,'0')}-${String(parts.day).padStart(2,'0')} → nextYm=${nextYm}`);
    } catch (tzErr) {
      // Fall back to UTC on bad timezone string.
      logger.warn(`[auto-invoice] invalid settings.timeZone "${wsTimeZone}", falling back to UTC: ${tzErr.message}`);
      nm = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1));
      nextYm = `${nm.getUTCFullYear()}-${String(nm.getUTCMonth()+1).padStart(2,'0')}`;
    }

    // Ручной backfill override: целимся в конкретный ym (1-е число месяца),
    // ниже send-day gate игнорируется. Пустой opts (плановый крон) сюда не входит.
    if (_targetYm && /^\d{4}-\d{2}$/.test(_targetYm)) {
      const [_by, _bm] = _targetYm.split('-').map(Number);
      nm = new Date(Date.UTC(_by, _bm - 1, 1));
      nextYm = _targetYm;
      logger.info(`[auto-invoice] BACKFILL override → targetYm=${nextYm} ignoreSendDay=${_ignoreSendDay} dryRun=${_forceDryRun}`);
    }
    let sent = 0, skipped = 0, failed = 0, dryRunCount = 0;
    const dryRunActions = [];
    // b|f|u → итоговый u.stripe отправленных юнитов. Пишем strip-aware через
    // mutateWorkspaceState в конце (прямой stateRef.set(гидрированного state)
    // под strip раздул бы монолит зданиями обратно).
    const _stripePatch = {};
    const stripe = getStripe();

    for (const b of state.buildings || []) {
      for (const f of b.floors || []) {
        for (const u of f.units || []) {
          // Частичная отправка: батч заполнен (sent+dryRun достигли лимита) —
          // пропускаем остаток дёшево (подхватится следующим прогоном).
          if (_limit && (sent + dryRunCount) >= _limit) { skipped++; continue; }
          // Grouped multi-suite lease = ОДИН lease (project memory «Grouped
          // suites = one lease»). Биллит только head (groupRole==='primary');
          // не-head участники НЕ получают собственный rent-инвойс. Зеркалит
          // гейт late-fee-крона.
          if (u.groupId && u.groupRole !== 'primary') { skipped++; continue; }
          if (u.deletedAt) { skipped++; continue; }
          if (u.status !== 'occupied') { skipped++; continue; }
          // Каскад auto-invoice — зеркалит isAutoInvoiceEnabledFor +
          // getEffectiveAutoInvoiceConfig на клиенте. Приоритет:
          //   1. building.paused === true → off (pause бьёт всё)
          //   2. u.autoInvoice = 'on'/'off' — явный override юнита
          //   3. floor.billingRulesOverride.autoInvoice.enabled
          //   4. building.billingRulesOverride.autoInvoice.enabled
          //   5. workspace cfg.enabled (fallback)
          const bAi = b?.billingRulesOverride?.autoInvoice;
          const fAi = f?.billingRulesOverride?.autoInvoice;
          let effectiveEnabled;
          if (b?.billingRulesOverride?.paused === true) {
            effectiveEnabled = false;
          } else if (u.autoInvoice === 'on') {
            effectiveEnabled = true;
          } else if (u.autoInvoice === 'off') {
            effectiveEnabled = false;
          } else if (fAi && typeof fAi.enabled === 'boolean') {
            effectiveEnabled = fAi.enabled;
          } else if (bAi && typeof bAi.enabled === 'boolean') {
            effectiveEnabled = bAi.enabled;
          } else {
            effectiveEnabled = !!cfg.enabled;
          }
          if (!effectiveEnabled) { skipped++; continue; }
          if (!u.tenant && !u.company) { skipped++; continue; }
          if (!u.email || !/@/.test(u.email || '')) { skipped++; continue; }
          // Waiver pro-rate (KNOWN_ISSUES #1, FINANCIAL_MODEL_REFERENCE §EQ-5).
          // Если на этот месяц зафиксирован status='free' с waiverStart/End —
          // credit > 0 уменьшит rent (и invoiceItems.create ниже автоматически
          // получит правильный amount). Без waiver — credit=0, поведение
          // идентично прежнему.
          const rawRent = +u.contractRent || +u.rent || 0;
          const _waiverCredit = _unitProrationCreditCF(u, nextYm);
          const rent = rawRent * (1 - _waiverCredit);
          if (rent <= 0) { skipped++; continue; }
          // sendBeforeDays cascade — workspace ← building ← floor ← unit.
          // Юнит-level через u.autoInvoiceBeforeDays (legacy, не
          // billingRulesOverride). Building/floor могут переопределить
          // workspace globalBefore. Skip unit unless today matches its
          // computed send date for the upcoming cycle.
          let cascadedBefore = globalBefore;
          if (bAi && bAi.sendBeforeDays != null) {
            const v = Math.max(1, Math.min(28, +bAi.sendBeforeDays || 0));
            if (v) cascadedBefore = v;
          }
          if (fAi && fAi.sendBeforeDays != null) {
            const v = Math.max(1, Math.min(28, +fAi.sendBeforeDays || 0));
            if (v) cascadedBefore = v;
          }
          const unitBefore = (u.autoInvoiceBeforeDays != null && u.autoInvoiceBeforeDays !== '')
            ? Math.max(1, Math.min(28, +u.autoInvoiceBeforeDays || 0))
            : 0;
          const beforeDays = unitBefore || cascadedBefore;
          // daysUntilDue cascade — используется ниже в Stripe payload
          // (due_date + description). Аналогично enabled/sendBeforeDays:
          // building/floor override могут поменять workspace дефолт.
          let dueDays = globalDueDays;
          if (bAi && bAi.daysUntilDue != null) {
            const v = Math.max(1, Math.min(30, +bAi.daysUntilDue || 0));
            if (v) dueDays = v;
          }
          if (fAi && fAi.daysUntilDue != null) {
            const v = Math.max(1, Math.min(30, +fAi.daysUntilDue || 0));
            if (v) dueDays = v;
          }
          const unitSendDate = new Date(nm.getTime() - beforeDays * 86400_000);
          if (!_ignoreSendDay && (today.getUTCFullYear() !== unitSendDate.getUTCFullYear()
           || today.getUTCMonth()    !== unitSendDate.getUTCMonth()
           || today.getUTCDate()     !== unitSendDate.getUTCDate())) {
            skipped++; continue;
          }
          // Already invoiced this cycle? autoSentYm normally short-
          // circuits. But if the operator voided the previous invoice
          // for this cycle and we still have a stale lastInvoiceId
          // pointing at it, the stamp is misleading — the cycle is
          // open again and should re-fire. Verify Stripe-side status
          // before respecting the stamp.
          if (u.stripe && u.stripe.autoSentYm === nextYm) {
            let cycleStillBlocked = true;
            const lastId = u.stripe.lastInvoiceId;
            if (lastId) {
              try {
                const prev = await stripe.invoices.retrieve(lastId);
                // $0-ПУСТОЙ артефакт backfill-бага 2026-07: Stripe авто-помечает
                // $0-инвойс PAID на finalize → он НЕ void/uncollectible/deleted и
                // штамп ложно блокирует месяц. total===0 && paid && 0 строк =
                // не настоящий счёт → перевыставляем. ОПОРТУНИСТИЧЕСКИ: надёжная
                // очистка штампа делается отдельным recovery-onCall.
                if (prev && Number(prev.total ?? 0) === 0 && prev.status === 'paid'
                    && (prev.lines?.total_count ?? 0) === 0) {
                  cycleStillBlocked = false;
                  logger.info(`[auto-invoice] ${u.id}: prior cycle invoice ${lastId} is a $0 empty artifact; re-issuing`);
                } else if (prev && (prev.status === 'void' || prev.status === 'uncollectible' || prev.deleted)) {
                  cycleStillBlocked = false;
                  logger.info(`[auto-invoice] ${u.id}: prior cycle invoice ${lastId} is ${prev.status || 'deleted'}; re-issuing`);
                }
              } catch (e) {
                // 404 = invoice gone (deleted). Treat as unblocked.
                if (e.statusCode === 404 || /No such invoice/i.test(e.message || '')) {
                  cycleStillBlocked = false;
                  logger.info(`[auto-invoice] ${u.id}: prior cycle invoice ${lastId} not found on Stripe; re-issuing`);
                } else {
                  logger.warn(`[auto-invoice] ${u.id}: cannot verify ${lastId} status (${e.message}); honoring stamp to be safe`);
                }
              }
            }
            if (cycleStillBlocked) { skipped++; continue; }
            // Stamp is stale — clear it before re-issuing so the new
            // invoice gets a clean stamp on success below.
            delete u.stripe.autoSentYm;
            delete u.stripe.lastInvoiceId;
            delete u.stripe.lastInvoiceYm;
          }
          // Already paid?
          // 'paid' / 'free' / 'waived' all mean this cycle is settled —
          // operator either collected rent or comped the month (referral
          // credit, goodwill). DON'T create a Stripe invoice for any of
          // those, otherwise we bill a tenant whose month was already
          // marked as a credit (Tony hit this on Suite 407 — May was
          // marked Free for a referral but the cron sent an invoice
          // anyway).
          if (u.payments && u.payments[nextYm]
              && ['paid', 'free', 'waived'].includes(u.payments[nextYm].status)
              // $0-escape (backfill-баг 2026-07): 'paid' с amount===0 — артефакт
              // пустого $0-инвойса (webhook записал status:paid, amount:0). Месяц
              // НЕ закрыт → перевыставляем. free/waived (реальные компы) и paid с
              // суммой>0 по-прежнему блокируют.
              && !(u.payments[nextYm].status === 'paid' && Number(u.payments[nextYm].amount) === 0)) {
            skipped++; continue;
          }
          // Multi-month advance prepayment (FIXES_LOG Entry 30) — оператор
          // запустил счёт на N месяцев вперёд через UI Create Invoice modal.
          // Frontend стампит каждый покрытый месяц как
          //   { status: 'open', stripeInvoiceId: <id>, paidVia: 'stripe-advance',
          //     coversInvoiceMonths: [ym...] }
          // Здесь cron'у НЕЛЬЗЯ создавать дубль-счёт для этого месяца —
          // tenant его уже получил в общей multi-month invoice. Когда
          // tenant заплатит, webhook flip'нёт всю группу coversInvoiceMonths
          // в paid (см. обработчик invoice.paid ниже). Пока invoice ещё
          // open — продолжаем skip'ать.
          if (u.payments && u.payments[nextYm]
              && u.payments[nextYm].status === 'open'
              && u.payments[nextYm].stripeInvoiceId
              && u.payments[nextYm].paidVia === 'stripe-advance') {
            logger.info(`[auto-invoice] ${u.id}: ${nextYm} covered by advance invoice ${u.payments[nextYm].stripeInvoiceId}; skipping`);
            skipped++; continue;
          }
          // Lease must be active — don't invoice past leaseEnd. M2M/открытая
          // лиза не «истекает» → не гейтим по until (иначе битый until 319 скипал июль).
          if (u.until && !_isMonthToMonth(u)) {
            const until = new Date(u.until + 'T00:00:00Z');
            if (!isNaN(until.getTime()) && until.getTime() < nm.getTime()) { skipped++; continue; }
          }
          // Lease must have STARTED (кейс 224/Ruth Tipton: аренда с 1 сентября,
          // а крон выставил июль — будущим арендаторам счета до месяца
          // leaseStart не выставляем; первый месяц биллится обычным путём).
          {
            const _lsYmGate = String(u.leaseStart || '').slice(0, 7);
            // Null-leaseStart гейт (аудит P2 2026-07-03): occupied-юнит БЕЗ
            // валидного ISO leaseStart не биллим вслепую — log + dead-letter,
            // чтобы после clobber/restore/import (класс Suite 344/414) оператор
            // увидел причину, а арендатор не получил phantom-счёт.
            if (!/^\d{4}-\d{2}$/.test(_lsYmGate)) {
              logger.warn(`[auto-invoice] ${u.id}: missing/non-ISO leaseStart ("${String(u.leaseStart || '')}") — NOT billing ${nextYm}${_forceDryRun ? ' (dry-run: dead-letter suppressed)' : '; dead-letter written'}`);
              // Dry-run остаётся write-free (аудит-заметка 2026-07-03):
              // dead-letter пишем только в LIVE — иначе Run-now-предпросмотр
              // мутирует webhookDeadLetter-коллекцию.
              if (!_forceDryRun) {
                await _webhookDeadLetter(`auto-invoice-null-leasestart-${b.id}-${u.id}-${nextYm}`, {
                  invoiceId: null, unitId: u.id, ym: nextYm,
                  customerId: (u.stripe && u.stripe.customerId) || null,
                  eventId: null, reason: 'null-leasestart',
                  buildingId: b.id, floorId: f.id,
                  leaseStartRaw: String(u.leaseStart || ''),
                  handler: 'runAutoInvoices',
                });
              }
              skipped++; continue;
            }
            if (nextYm < _lsYmGate) { skipped++; continue; }
          }

          // Гард NEW- (прод-аудит 2026-08-16, п.7): авто-счёт по placeholder-
          // юниту не выставляем — черновой id уехал бы арендатору в description.
          // Скип, не throw: один битый юнит не валит крон для остальных.
          if (/^NEW-/.test(String(u.id || ''))) {
            logger.warn(`[auto-invoice] ${u.id}: placeholder unit id (NEW-…) — NOT billing ${nextYm}; give the suite its real number in the editor`);
            skipped++; continue;
          }


          // Create the invoice via Stripe
          try {
            const customerId = u.stripe?.customerId;
            if (!customerId) {
              logger.warn(`[auto-invoice] ${u.id}: no stripe customerId, skipping`);
              skipped++;
              continue;
            }

            // Cross-flow dedupe vs MANUAL sends. createStripeInvoice
            // stamps u.stripe.lastInvoiceYm but NOT autoSentYm, so the
            // autoSentYm short-circuit above doesn't catch a manually
            // issued rent invoice — without this guard cron would
            // double-bill the tenant. Mirrors the Stripe Search query
            // used by createStripeInvoice (line 671). Search is
            // eventually-consistent (~10s lag), fine for a daily cron.
            try {
              const dupQ = `customer:"${customerId}" AND metadata["unitId"]:"${u.id}" `
                         + `AND metadata["purpose"]:"rent" AND metadata["ym"]:"${nextYm}"`;
              const dupRes = await stripe.invoices.search({ query: dupQ, limit: 5 });
              const liveDup = (dupRes.data || []).find(inv => {
                if (['void', 'uncollectible', 'deleted'].includes(inv.status)) return false;
                // $0-пустой артефакт backfill-бага 2026-07: помечен PAID на
                // finalize; НЕ должен блокировать перевыставление. ПЕРВИЧНЫЙ
                // сигнал — total===0 (Search-объект может не разворачивать lines).
                const total = Number(inv.total ?? inv.amount_due ?? 0);
                const amtPaid = Number(inv.amount_paid ?? 0);
                const lineCount = inv.lines?.total_count ?? (inv.lines?.data?.length ?? 0);
                if (total === 0 && amtPaid === 0 && lineCount === 0) return false;
                return true;
              });
              if (liveDup) {
                logger.info(`[auto-invoice] ${u.id}: rent for ${nextYm} already exists (${liveDup.id}, ${liveDup.status}); skipping cron-create`);
                skipped++;
                continue;
              }
            } catch (searchErr) {
              // Don't block the cron over a Search API hiccup — log and
              // proceed. Stripe-level idempotency key still guards
              // against same-day re-fires from cron itself.
              logger.warn(`[auto-invoice] ${u.id}: dup-search failed (${searchErr.message}); proceeding without cross-flow dedupe`);
            }

            // DRY-RUN: юнит прошёл все гейты и cross-flow dedupe — фиксируем
            // «что бы отправили» и НЕ создаём инвойс в Stripe.
            if (_forceDryRun) {
              dryRunCount++;
              dryRunActions.push({ unitId: u.id, ym: nextYm, amount: rent, email: u.email });
              logger.info(`[auto-invoice:dry-run] WOULD send ${nextYm} · $${rent} · ${_maskEmail(u.email)} (${u.id})`); // PII-маск (аудит P2)
              continue;
            }

            // === Phase 5 LIVE: roll-late-fee-into-next-rent (Tony 2026-05-28) ===
            // Детектор: ищем в Stripe незаплаченный late-fee инвойс за prevYm.
            // Если найден И rollIntoNextRent cascade === true (default ON) —
            // ниже добавляем синтетическую late-fee line к next-rent invoice,
            // а после успешного sendInvoice void'им standalone late-fee и
            // стампим metadata.rolledIntoInvoiceId для traceability.
            // Failure isolation: ошибка детектора НЕ блокирует rent flow —
            // _rollInCandidate остаётся null, rent шлётся как обычно.
            let _rollInCandidate = null;
            let _rollInPrevYm = null;
            try {
              const _lfCfg = _resolveLateFeeConfigServer(state, b, f, u);
              if (_lfCfg && _lfCfg.rollIntoNextRent === true) {
                const [_ty, _tm] = nextYm.split('-').map(Number);
                // _tm 1-indexed; _tm-2 даёт 0-indexed prev month
                const _pd = new Date(Date.UTC(_ty, _tm - 2, 1));
                _rollInPrevYm = `${_pd.getUTCFullYear()}-${String(_pd.getUTCMonth() + 1).padStart(2, '0')}`;
                _rollInCandidate = await _findUnpaidLateFeeForServer(stripe, customerId, u.id, _rollInPrevYm, logger);
                if (_rollInCandidate) {
                  const _amt = ((_rollInCandidate.total || 0) / 100).toFixed(2);
                  logger.info(`[roll-late-fee:live] unit=${u.id} targetYm=${nextYm} prevYm=${_rollInPrevYm} candidate=${_rollInCandidate.id} total=$${_amt} status=${_rollInCandidate.status} → WILL-ROLL-IN`);
                } else {
                  logger.info(`[roll-late-fee:live] unit=${u.id} targetYm=${nextYm} prevYm=${_rollInPrevYm} candidate=(none) → SKIP-no-candidate`);
                }
              }
            } catch (_rollErr) {
              logger.warn(`[roll-late-fee:live] unit=${u.id} detector threw (continuing rent flow without roll-in): ${_rollErr.message}`);
              _rollInCandidate = null;
            }

            const description = `${_rentLineLabel(u.type)} — ${nm.toLocaleString('en-US', {month:'long', year:'numeric', timeZone:'UTC'})} · ${_unitNoun(u.type)} ${u.id}`;
            const due = Math.floor((Date.now() + dueDays * 86400_000) / 1000);

            // Idempotency key: версионирован (AUTO_INV_KEY_VER, module scope).
            // Производные (-item/-svc-*/-rollin) конкатенируют сюда и наследуют
            // сегмент версии → один edit покрывает все Stripe-вызовы и обходит
            // 24ч-кэш при перевыставлении.
            const idempotencyKey = `auto-rent-${AUTO_INV_KEY_VER}-${u.id}-${nextYm}`;

            // === CORE FIX (2026-07 $0-инцидент): зеркалим РАБОЧИЙ manual-путь
            // createStripeInvoice @1302-1524. Раньше авто-путь создавал PENDING
            // invoice_items БЕЗ invoice:id, ждал авто-подметания на invoices.create —
            // в текущем Stripe API этого НЕ происходит → пустой $0. Теперь:
            // (A) prep; (B) invoice ПЕРВЫМ с 'exclude'+auto_advance:false;
            // (C-E) каждая строка по invoice:inv.id; (F) явный finalizeInvoice;
            // (G) условный sendInvoice. Все фичи сохранены.

            // --- A. PREP (перенесено СЮДА, ДО создания строк) ---
            const autoNumber = buildCustomInvoiceNumber({
              purpose: 'rent', unitId: u.id, ym: nextYm, auto: true, code: buildingInvoiceCode(b),
            });
            const wsAutoCharge = cfg.autoCharge === true;
            const unitAc = u.autoCharge;
            const acOn = unitAc === 'on' || (unitAc !== 'off' && wsAutoCharge);
            let acMethod = 'send_invoice';
            let acPaymentSettings = null;
            if (acOn) {
              try {
                const cust = await stripe.customers.retrieve(customerId);
                const dpm = cust?.invoice_settings?.default_payment_method;
                if (dpm) { acMethod = 'charge_automatically'; }
                else { acPaymentSettings = { save_default_payment_method: 'on_confirmation' }; }
              } catch (e) {
                logger.warn(`[auto-invoice] ${u.id}: customer retrieve failed, using send_invoice — ${e.message}`);
              }
            }
            const _autoLandlordEmail = String(state.settings?.invoiceLandlordEmail || 'finance@kiwi-rentals.com').trim();
            const _autoLandlordName  = String(state.settings?.invoiceLandlordName  || 'SuitesForAll').trim();
            const _autoMonthLabel = nm.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
            const _autoYear = nm.getUTCFullYear();
            const _acGrace = (state.settings && state.settings.lateFee
                && Number.isFinite(+state.settings.lateFee.graceDays)) ? +state.settings.lateFee.graceDays : 5;
            const _acDueSec = Math.floor(Date.UTC(nm.getUTCFullYear(), nm.getUTCMonth(), 1 + _acGrace) / 1000);
            const _acNowSec = Math.floor(Date.now() / 1000);
            const _acAbsDue = (_acDueSec > _acNowSec + 120) ? _acDueSec : null;
            const _acDueClause = (acMethod === 'send_invoice')
              ? (_acAbsDue ? { due_date: _acAbsDue } : { days_until_due: 0 }) : {};
            const _acDueFooter = (acMethod === 'send_invoice')
              ? (_acAbsDue ? `Payment due: ${new Date(_acAbsDue * 1000).toISOString().slice(0, 10)}` : `Payment due: immediately (past due)`)
              : `Payment due: within ${dueDays} days`;
            const _autoFooter = [
              `Property: ${b.address || b.name || ''}${f.name ? ' · ' + f.name : ''}`,
              `${_unitNoun(u.type)}: ${u.id}`,
              `Billing period: ${_autoMonthLabel} ${_autoYear}`,
              `Invoice issued: ${new Date().toISOString().slice(0, 10)}`,
              _acDueFooter,
              `Landlord: ${_autoLandlordName}${_autoLandlordEmail ? ' · ' + _autoLandlordEmail : ''}`,
            ].join(' · ');

            // --- B. INVOICE ПЕРВЫМ (зеркало manual @1302-1314). Поле-в-поле как
            // прежний @4118-4127 ПЛЮС ровно 2 ключа: auto_advance:false и
            // pending_invoice_items_behavior:'exclude'. НЕ добавляем custom_fields
            // (авто-PDF без изменений, skeptic #2). ---
            const inv = await stripe.invoices.create({
              customer: customerId,
              auto_advance: false,
              collection_method: acMethod,
              ..._acDueClause,
              ...(acPaymentSettings ? { payment_settings: acPaymentSettings } : {}),
              pending_invoice_items_behavior: 'exclude',
              metadata: { unitId: u.id, buildingId: b.id, floorId: f.id, ym: nextYm, purpose: 'rent', source: 'auto', workspaceId: WORKSPACE_ID, auto: '1', suite: String(u.id), billingMonth: nextYm },
              description,
              footer: _autoFooter,
            }, { idempotencyKey });
            try {
              await stripe.invoices.update(inv.id, { number: autoNumber });
            } catch (e) {
              // Коллизия номера: $0-двойник из backfill-бага держит тот же
              // детерминированный RA-номер (удалить/void его нельзя). Ретраим с
              // суффиксом версии — уникально vs двойник (как ретрай в ручном пути).
              if (e.code === 'resource_already_exists' || /already.*(exist|set)/i.test(e.message || '')) {
                const retryNum = `${autoNumber}-${AUTO_INV_KEY_VER}`;
                try {
                  await stripe.invoices.update(inv.id, { number: retryNum });
                  logger.info(`[auto-invoice] ${u.id}: number ${autoNumber} collided; used ${retryNum}`);
                } catch (e2) {
                  logger.warn(`[auto-invoice] ${u.id}: number retry ${retryNum} failed — ${e2.message}`);
                }
              } else {
                logger.warn(`[auto-invoice] ${u.id}: couldn't set number ${autoNumber} — ${e.message}`);
              }
            }

            // --- C. RENT строка по invoice:inv.id (зеркало @1346-1348) ---
            await stripe.invoiceItems.create({
              customer: customerId,
              invoice: inv.id,
              amount: Math.round(rent * 100),
              currency: 'usd',
              description,
              metadata: { unitId: u.id, buildingId: b.id, floorId: f.id, ym: nextYm, purpose: 'rent', source: 'auto', workspaceId: WORKSPACE_ID, auto: '1', suite: String(u.id), billingMonth: nextYm },
            }, { idempotencyKey: idempotencyKey + '-item' });

            // --- D. SERVICES loop, каждая по invoice:inv.id (@1378-1380) ---
            if (Array.isArray(u.additionalServices)) {
              for (const svc of u.additionalServices) {
                const freq = svc?.frequency || 'monthly';
                const amt = +svc?.amount || 0;
                if (!svc?.active) continue;
                if (!svc?.autoInvoice) continue;
                if (freq !== 'monthly' || amt <= 0) continue;
                try {
                  await stripe.invoiceItems.create({
                    customer: customerId,
                    invoice: inv.id,
                    amount: Math.round(amt * 100),
                    currency: 'usd',
                    description: String(svc.name || 'Additional service').slice(0, 250),
                    metadata: { unitId: u.id, buildingId: b.id, floorId: f.id, ym: nextYm, purpose: 'service', serviceId: String(svc.id || ''), source: 'auto', workspaceId: WORKSPACE_ID, auto: '1', suite: String(u.id), billingMonth: nextYm },
                  }, { idempotencyKey: idempotencyKey + '-svc-' + (svc.id || svc.name || '').slice(0, 30) });
                } catch (svcErr) {
                  logger.warn(`[runAutoInvoices] service line "${svc.name}" for ${u.id} failed: ${svcErr.message}`);
                }
              }
            }

            // --- E. ROLL-IN late-fee по invoice:inv.id (зеркало @1463-1465).
            // Failure isolation прежняя: падение create → _rollInCandidate=null
            // (void standalone ниже НЕ выполнится). Старый комментарий про
            // «Stripe автоматически подцепит pending invoice_item» УДАЛЁН — он
            // описывал баг. ---
            if (_rollInCandidate) {
              try {
                const _rollInLabel = new Date(`${_rollInPrevYm}-01T00:00:00Z`)
                  .toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
                await stripe.invoiceItems.create({
                  customer: customerId,
                  invoice: inv.id,
                  amount: _rollInCandidate.total,
                  currency: 'usd',
                  description: `Late fee carry-over from ${_rollInLabel}`,
                  metadata: {
                    unitId: u.id, buildingId: b.id, floorId: f.id,
                    ym: nextYm, purpose: 'late_fee_rollin', source: 'auto', workspaceId: WORKSPACE_ID, auto: '1',
                    originalInvoiceId: _rollInCandidate.id, originalYm: _rollInPrevYm,
                  },
                }, { idempotencyKey: idempotencyKey + '-rollin' });
                logger.info(`[roll-late-fee:live] unit=${u.id} added rollin line amount=${_rollInCandidate.total} cents from ${_rollInCandidate.id}`);
              } catch (rollErr) {
                logger.error(`[roll-late-fee:live] unit=${u.id} invoiceItems.create FAILED, skipping roll-in (standalone stays): ${rollErr.message}`);
                _rollInCandidate = null;
              }
            }

            // --- F. FINALIZE явно (зеркало @1509) — недостающий вызов ---
            const finalized = await stripe.invoices.finalizeInvoice(inv.id);

            // --- G. SEND только для send_invoice, на finalized.id, обёрнуто (@1518-1524) ---
            if (acMethod === 'send_invoice') {
              try { await stripe.invoices.sendInvoice(finalized.id); }
              catch (e) { logger.warn(`[auto-invoice] ${u.id}: sendInvoice failed — ${e.message}`); }
            } else {
              logger.info(`[auto-invoice] ${u.id}: charge_automatically — card debited on finalize`);
            }

            // Phase 5 LIVE: void standalone late-fee после успешной отправки
            // consolidator-инвойса. Failure isolation: void упал — НЕ роняем
            // cron. Следующий run попробует снова через детектор (он найдёт
            // standalone если ещё open) или оператор увидит дубль и закроет
            // вручную через UI. Metadata-стамп пишем отдельным update —
            // если он упадёт, void уже произошёл, traceability теряем но
            // деньги корректны.
            if (_rollInCandidate) {
              try {
                await stripe.invoices.voidInvoice(_rollInCandidate.id);
                try {
                  await stripe.invoices.update(_rollInCandidate.id, {
                    metadata: {
                      rolledIntoInvoiceId: finalized.id,
                      rolledIntoYm: nextYm,
                      rolledIntoAt: new Date().toISOString(),
                      rolledInBy: 'auto-billing-cron',
                    },
                  });
                } catch (metaErr) {
                  logger.warn(`[roll-late-fee:live] unit=${u.id} void OK but metadata stamp failed for ${_rollInCandidate.id}: ${metaErr.message}`);
                }
                logger.info(`[roll-late-fee:live] unit=${u.id} voided standalone ${_rollInCandidate.id} → consolidator ${inv.id}`);
              } catch (voidErr) {
                logger.error(`[roll-late-fee:live] unit=${u.id} void FAILED for ${_rollInCandidate.id} (consolidator ${inv.id} sent OK; manual cleanup needed): ${voidErr.message}`);
              }
            }

            // Stamp u.stripe so next run skips
            u.stripe = u.stripe || {};
            u.stripe.autoSentYm = nextYm;
            u.stripe.lastInvoiceId = finalized.id;
            u.stripe.lastInvoiceYm = nextYm;
            _stripePatch[b.id + '|' + f.id + '|' + u.id] = u.stripe;
            sent++;
            logger.info(`[auto-invoice] sent to ${_maskEmail(u.email)} (${u.id}) · $${rent} · ${nextYm}`); // PII-маск (аудит P2)
            // Audit (Tony 2026-05-23 Phase 2): per-invoice trail so the Unit
            // Activity tab shows «Auto-invoice sent» events alongside manual
            // sends. Fire-and-forget — never block the cron if audit fails.
            try {
              const _rollInAmt = _rollInCandidate ? +(((_rollInCandidate.total||0)/100).toFixed(2)) : 0;
              const _totalAmt = rent + _rollInAmt;
              await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
                action: 'invoice.auto-sent',
                ts: Date.now(),
                buildingId: b.id, floorId: f.id, unitId: u.id,
                invoiceId: inv.id, ym: nextYm,
                amount: _totalAmt,
                rentAmount: rent,
                actor: 'system:auto-billing-cron',
                note: _rollInCandidate
                  ? `Auto-invoice sent for ${nextYm} · rent $${rent} + late-fee carryover $${_rollInAmt} from ${_rollInPrevYm}`
                  : `Auto-invoice sent for ${nextYm} · $${rent}`,
                ...(_rollInCandidate ? {
                  rolledInLateFee: {
                    fromInvoiceId: _rollInCandidate.id,
                    fromYm: _rollInPrevYm,
                    amount: _rollInAmt,
                  },
                } : {}),
              });
            } catch (auditErr) {
              logger.warn(`[auto-invoice] audit-write failed for ${u.id}: ${auditErr.message}`);
            }
          } catch (err) {
            failed++;
            logger.error(`[auto-invoice] ${u.id} failed:`, err.message || err);
          }
        }
      }
    }

    // Persist u.stripe stamps — strip-aware. mutateWorkspaceState ре-стрипит
    // монолит и зеркалит ИЗМЕНЁННЫЕ здания в под-доки (при strip off — обычная
    // запись монолита). Прямой stateRef.set(гидрированного state) здесь НЕЛЬЗЯ:
    // под strip он записал бы buildings обратно в монолит (раздув до ~925КБ) и
    // разъехался бы с коллекцией зданий.
    if (sent > 0) {
      await mutateWorkspaceState((s) => {
        for (const b of (s.buildings || [])) {
          for (const f of (b.floors || [])) {
            for (const u of (f.units || [])) {
              const _p = _stripePatch[b.id + '|' + f.id + '|' + u.id];
              if (_p) {
                // Re-audit 2026-07-16 (deferred #2): MERGE only the stamps this
                // cron owns onto the FRESH in-tx u.stripe, instead of whole-
                // replacing it with the stale pre-run snapshot. The old
                // `u.stripe = _p` clobbered any webhook that touched u.stripe
                // (lastChargeFailure / moveInRent / depositInvoice / a newer
                // lastInvoiceYm) during the multi-minute run.
                u.stripe = u.stripe || {};
                if (_p.autoSentYm)    u.stripe.autoSentYm    = _p.autoSentYm;
                if (_p.lastInvoiceId) u.stripe.lastInvoiceId = _p.lastInvoiceId;
                if (_p.lastInvoiceYm) u.stripe.lastInvoiceYm = _p.lastInvoiceYm;
              }
            }
          }
        }
      });
    }
    // Телеметрия последнего запуска (best-effort; НЕ идемпотентность —
    // ту обеспечивает durable-штамп u.stripe.autoSentYm, см. коммент у
    // checkpointRef выше). Пишем только сводку для дашборда/алертов; поле
    // `processed` больше не ведём (мёртвый per-unit checkpoint удалён).
    try {
      await checkpointRef.set({
        lastRunAt: admin.firestore.FieldValue.serverTimestamp(),
        totalSent: sent, totalSkipped: skipped, totalFailed: failed,
      }, { merge: true });
    } catch (e) {
      logger.warn('[auto-invoice] run-telemetry write failed: ' + e.message);
    }
    logger.info(`[auto-invoice] done · sent=${sent} skipped=${skipped} failed=${failed} dryRun=${dryRunCount}${_limit ? ' limit=' + _limit : ''}`);
    return { sent, skipped, failed, dryRun: dryRunCount, limit: _limit, targetYm: nextYm, sampleActions: dryRunActions.slice(0, 50) };
};

exports.runAutoInvoices = onSchedule(
  {
    schedule: '0 9 * * *',         // 09:00 UTC daily (~5am ET, ~2am PT)
    timeZone: 'UTC',
    secrets: [STRIPE_SECRET_KEY],
    memory: '512MiB',
    timeoutSeconds: 540,           // 9 min — we could have hundreds of units
  },
  async () => { await _runAutoInvoicesHandler({}); }
);

// Manual trigger / backfill — editor-gated onCall, зеркалит triggerAutoLateFeesNow.
// Позволяет разослать rent-счета за КОНКРЕТНЫЙ ym (напр. пропущенный, пока
// strip-крон был сломан) точно той же логикой, что и плановый крон, с dry-run
// превью. req.data = { ym: 'YYYY-MM', forceDryRun?: bool }.
exports.triggerAutoInvoicesNow = onCall(
  { secrets: [STRIPE_SECRET_KEY], timeoutSeconds: 540, memory: '512MiB' },
  async (req) => {
    await requireEditor(req.auth);
    const ym = req.data && req.data.ym ? String(req.data.ym) : null;
    const forceDryRun = !!(req.data && req.data.forceDryRun);
    const limit = (req.data && req.data.limit != null) ? +req.data.limit : 0;
    if (!ym || !/^\d{4}-\d{2}$/.test(ym)) {
      throw new HttpsError('invalid-argument', 'ym required as "YYYY-MM"');
    }
    return await _runAutoInvoicesHandler({ ym, forceDryRun, limit });
  }
);

// ===========================================================================
// ===== Recovery: чистка $0-артефактов backfill-бага =======================
// Editor-gated onCall. Для указанного ym: (1) находит в Stripe пустые $0/PAID
// авто-rent-инвойсы (артефакты, когда rent-item не прицеплялся); (2) удаляет
// болтающиеся pending invoice_items (реальные суммы, не привязанные к инвойсу);
// (3) снимает штампы u.stripe.autoSentYm/lastInvoiceYm/lastInvoiceId; (4) удаляет
// $0-платёжки из коллекции payments (их записал webhook на $0-инвойс). ПО
// УМОЛЧАНИЮ DRY-RUN — мутирует ТОЛЬКО при явном forceDryRun:false.
// $0/PAID-инвойсы в Stripe НЕ трогаем (void/delete им нельзя; безвредны).
//   req.data = { ym:'YYYY-MM', forceDryRun?:bool (default true) }
// ===========================================================================
exports.recoverAutoZeroInvoices = onCall(
  { secrets: [STRIPE_SECRET_KEY], timeoutSeconds: 540, memory: '512MiB' },
  async (req) => {
    await requireEditor(req.auth);
    const ym = req.data && req.data.ym ? String(req.data.ym) : null;
    const forceDryRun = !(req.data && req.data.forceDryRun === false);   // default: dry-run
    if (!ym || !/^\d{4}-\d{2}$/.test(ym)) {
      throw new HttpsError('invalid-argument', 'ym required as "YYYY-MM"');
    }
    const stripe = getStripe();

    // 1. Пустые $0/PAID авто-rent-инвойсы за ym.
    const q = `metadata["purpose"]:"rent" AND metadata["ym"]:"${ym}" AND metadata["source"]:"auto"`;
    const zeros = []; const zeroIds = new Set();
    let page = null;
    for (let guard = 0; guard < 50; guard++) {
      const res = await stripe.invoices.search(page ? { query: q, limit: 100, page } : { query: q, limit: 100 });
      for (const inv of (res.data || [])) {
        const total = Number(inv.total ?? 0);
        const lc = inv.lines?.total_count ?? (inv.lines?.data?.length ?? 0);
        if (total === 0 && inv.status === 'paid' && lc === 0) {
          zeros.push({ invoiceId: inv.id, unitId: inv.metadata?.unitId || '', customerId: inv.customer });
          zeroIds.add(inv.id);
        }
      }
      if (!res.has_more) break;
      page = res.next_page;
    }

    // 2. Болтающиеся pending invoice_items у затронутых клиентов.
    const customers = [...new Set(zeros.map(z => z.customerId).filter(Boolean))];
    const pendingItems = [];
    for (const cust of customers) {
      try {
        const il = await stripe.invoiceItems.list({ customer: cust, pending: true, limit: 100 });
        for (const it of (il.data || [])) {
          const m = it.metadata || {};
          if (m.ym === ym && m.source === 'auto'
              && ['rent', 'service', 'late_fee_rollin'].includes(m.purpose) && !it.invoice) {
            pendingItems.push({ id: it.id, customer: cust, amount: it.amount, unitId: m.unitId || '', purpose: m.purpose });
          }
        }
      } catch (e) { logger.warn(`[recover-zero] pending-list ${cust} failed: ${e.message}`); }
    }

    // 3. Штампы к очистке (u.stripe.autoSentYm → $0-инвойс).
    const state = await readWorkspaceState();
    const stampKeys = new Set(); const stampUnits = [];
    for (const b of (state.buildings || [])) {
      for (const f of (b.floors || [])) {
        for (const u of (f.units || [])) {
          const st = u.stripe || {};
          if (st.autoSentYm === ym && st.lastInvoiceId && zeroIds.has(st.lastInvoiceId)) {
            stampKeys.add(`${b.id}|${f.id}|${u.id}`); stampUnits.push(u.id);
          }
        }
      }
    }

    // 4. $0-платёжки в коллекции payments (webhook записал status:paid, amount:0).
    const payDocs = [];
    try {
      const psnap = await db.collection(`workspaces/${WORKSPACE_ID}/payments`).get();
      psnap.forEach((docSnap) => {
        const x = docSnap.data();
        if (!x || x.ym !== ym) return;
        const rec = x.rec || {};
        if (rec.status === 'paid' && Number(rec.amount) === 0 && rec.stripe && zeroIds.has(rec.stripe.invoiceId)) {
          payDocs.push({ ref: docSnap.ref, unitId: x.unitId || '' });
        }
      });
    } catch (e) { logger.warn(`[recover-zero] payments-scan failed: ${e.message}`); }

    const plan = {
      ym, zeroInvoices: zeros.length, danglingPendingItems: pendingItems.length,
      stampClears: stampUnits.length, payRowClears: payDocs.length,
      sampleZeroInvoices: zeros.slice(0, 12), samplePendingItems: pendingItems.slice(0, 12),
      stampUnits: stampUnits.slice(0, 60),
    };

    if (forceDryRun) {
      logger.info(`[recover-zero] DRY-RUN ${ym}: zeros=${zeros.length} pending=${pendingItems.length} stamps=${stampUnits.length} payRows=${payDocs.length}`);
      return { dryRun: true, ...plan };
    }

    // Гард (аудит 2026-08-16): unit-scoped audit-строка обязана нести
    // buildingId+floorId — reconciler больше не угадывает юнит по номеру suite.
    // Дубль unitId (байт-в-байт клоны вроде NEW-70492) — путь не пишем:
    // пропуск честнее догадки.
    const unitPathById = new Map();
    for (const b of (state.buildings || [])) {
      for (const f of (b.floors || [])) {
        for (const u of (f.units || [])) {
          const prev = unitPathById.get(u.id);
          if (prev === undefined) unitPathById.set(u.id, { buildingId: b.id, floorId: f.id });
          else if (prev && (prev.buildingId !== b.id || prev.floorId !== f.id)) unitPathById.set(u.id, null);
        }
      }
    }

    // LIVE (a): удалить болтающиеся pending items.
    let itemsDeleted = 0;
    for (const it of pendingItems) {
      try {
        await stripe.invoiceItems.del(it.id); itemsDeleted++;
        try {
          await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
            action: 'invoice-item.deleted', ts: Date.now(), unitId: it.unitId, itemId: it.id,
            ...(unitPathById.get(it.unitId) || {}),
            amount: (it.amount || 0) / 100, actor: 'system:recover-auto-zero',
            note: `Deleted dangling $0-backfill pending ${it.purpose} item for ${ym}`,
          });
        } catch {}
      } catch (e) { logger.warn(`[recover-zero] del item ${it.id} failed: ${e.message}`); }
    }

    // LIVE (b): снять штампы (strip-aware; зеркалит здания). Monolith-копия
    // платёжки чистится тоже (актуально при strip off).
    if (stampKeys.size || payDocs.length) {
      await mutateWorkspaceState((s) => {
        for (const b of (s.buildings || [])) {
          for (const f of (b.floors || [])) {
            for (const u of (f.units || [])) {
              if (stampKeys.has(`${b.id}|${f.id}|${u.id}`) && u.stripe && u.stripe.autoSentYm === ym) {
                delete u.stripe.autoSentYm; delete u.stripe.lastInvoiceYm; delete u.stripe.lastInvoiceId;
              }
              const p = u.payments && u.payments[ym];
              if (p && p.status === 'paid' && Number(p.amount) === 0 && p.stripe && zeroIds.has(p.stripe.invoiceId)) {
                delete u.payments[ym];
              }
            }
          }
        }
      });
    }

    // LIVE (c): удалить $0-платёжки из коллекции payments (под strip — источник истины).
    let payRowsDeleted = 0;
    for (const pd of payDocs) {
      try { await pd.ref.delete(); payRowsDeleted++; }
      catch (e) { logger.warn(`[recover-zero] payment-doc del failed ${pd.unitId}: ${e.message}`); }
    }

    logger.info(`[recover-zero] LIVE ${ym}: itemsDeleted=${itemsDeleted} stampsCleared=${stampUnits.length} payRowsDeleted=${payRowsDeleted}`);
    return { dryRun: false, ...plan, itemsDeleted, stampsCleared: stampUnits.length, payRowsDeleted };
  }
);

// ===========================================================================
// ===== Late-fee auto-send cron (Phase 2) ==================================
// Daily 09:00 UTC. Walks 12-mo window per unit, identifies overdue months,
// и для каждого месяца, который ещё не был выставлен, создаёт Stripe invoice
// с purpose='late_fee'. Three safety gates protect tenants from accidental
// charges:
//   1. Per-unit u.lateFeeOverride.autoSend (cascade workspace→building→
//      floor→unit). Operator opt-in per tenant — flipped via the LF auto-send
//      pill in Auto-billing Coverage table or unit drawer.
//   2. Workspace state.settings.lateFee.autoSendLive (default false). When
//      false, cron logs every action it WOULD take but never calls Stripe.
//      Operator monitors logs 2-3 days, then flips live in Settings → Billing.
//   3. Triple idempotency layer: Stripe idempotency-key auto-lf-{uid}-{ym},
//      Stripe Search dedupe vs prior late-fee invoices for same unit/ym, and
//      u.stripe.lateFeeSent[ym] = invoiceId stamp prevents re-billing.
// ===========================================================================

// Server-side mirror of getLateFeeConfig() (floor-map-editor.html L115330).
// Cascade workspace → building → floor → unit, with fromLease delegation
// + building-paused hard-disable. Returns the merged effective config.
function _resolveLateFeeConfigServer(state, b, f, u) {
  const def = {
    enabled: true, graceDays: 5, type: 'percent', amount: 8,
    frequency: 'monthly', applyTo: 'total',
    requireGuaranteedPayment: true, suspendAccessAfterLate: false,
    autoSend: false,
    // rollIntoNextRent — Phase 5 live (Tony 2026-05-28). Default TRUE:
    // оператор явно опт-инул на workspace-wide включение для всех юнитов.
    // Per-unit/floor/building override может выключить через
    // billingRulesOverride.lateFee.rollIntoNextRent: false. Cascade автомат.
    // через Object.assign ниже. См. client helper _resolveRollIntoNextRent
    // (floor-map-editor.html).
    rollIntoNextRent: true,
  };
  let cfg = Object.assign({}, def, (state && state.settings && state.settings.lateFee) || {});
  // Building override
  const bOvr = b && b.billingRulesOverride && b.billingRulesOverride.lateFee;
  if (bOvr && typeof bOvr === 'object') {
    if (bOvr.source === 'fromLease') {
      // fromLease: применяем только enabled, цифры оставляем на per-unit override
      if (bOvr.enabled !== undefined) cfg = Object.assign({}, cfg, { enabled: bOvr.enabled === true });
    } else {
      cfg = Object.assign({}, cfg, bOvr);
    }
  }
  // Floor override
  const fOvr = f && f.billingRulesOverride && f.billingRulesOverride.lateFee;
  if (fOvr && typeof fOvr === 'object') {
    if (fOvr.source === 'fromLease') {
      if (fOvr.enabled !== undefined) cfg = Object.assign({}, cfg, { enabled: fOvr.enabled === true });
    } else {
      cfg = Object.assign({}, cfg, fOvr);
    }
  }
  // Unit override
  if (u && u.lateFeeOverride && typeof u.lateFeeOverride === 'object') {
    cfg = Object.assign({}, cfg, u.lateFeeOverride);
  }
  // Building-level pause hard-disables late-fee автоматику для всех юнитов в здании.
  if (b && b.billingRulesOverride && b.billingRulesOverride.paused === true) {
    cfg = Object.assign({}, cfg, { enabled: false });
  }
  return cfg;
}

// Phase 2 dry-run / Phase 3 live helper: ищет в Stripe незаплаченный late-fee
// инвойс за prevYm для customer'а. Возвращает {id, total, status, created}
// первого найденного (от свежего к старому) или null если ничего не нашлось /
// search упал. НЕ кидает наверх — ошибка search'а не должна блокировать
// создание рент-инвойса. Зеркало client-side cache search в sfaInspectRollIn.
//
// status:"open" покрывает И not-yet-due, И past_due — Stripe не выделяет
// past_due в отдельный статус, это вычисляется на клиенте по due_date.
// Поэтому query достаточно фильтра по status:"open".
async function _findUnpaidLateFeeForServer(stripe, customerId, unitId, prevYm, logger) {
  if (!stripe || !customerId || !unitId || !prevYm) return null;
  try {
    const q = `customer:"${customerId}" AND metadata["unitId"]:"${unitId}" `
            + `AND metadata["purpose"]:"late_fee" AND metadata["ym"]:"${prevYm}" `
            + `AND status:"open"`;
    const res = await stripe.invoices.search({ query: q, limit: 5 });
    const candidates = (res.data || []).filter(inv =>
      !['void', 'uncollectible', 'deleted'].includes(inv.status)
    );
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => (b.created || 0) - (a.created || 0));
    return candidates[0];
  } catch (err) {
    if (logger) logger.warn(`[roll-late-fee:dry-run] search failed for unit=${unitId} prev=${prevYm}: ${err.message}`);
    return null;
  }
}

// Server-side mirror of _firstTenancyYm (floor-map-editor.html L71096).
// Returns YYYY-MM of the earliest tenancy stamp on the unit, or null
// if neither _tenantAddedAt nor leaseStart is set.
function _firstTenancyYmServer(u) {
  if (!u) return null;
  let earliestMs = Infinity;
  for (const ref of [u._tenantAddedAt, u.leaseStart]) {
    if (!ref) continue;
    const d = new Date(String(ref).length <= 10 ? ref + 'T00:00:00Z' : ref);
    if (!isNaN(d.getTime()) && d.getTime() < earliestMs) earliestMs = d.getTime();
  }
  if (!isFinite(earliestMs)) return null;
  const d = new Date(earliestMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

// Server-side mirror of lateFeePreviewFor (floor-map-editor.html L115423),
// but returns ONE entry per overdue month (cron creates per-month invoices,
// not a single aggregated one). Each entry: { ym, base, fee, monthLabel }.
// Honors cfg.frequency === 'once' cap.
function _computeOverdueMonths(u, cfg, todayInZoneParts) {
  if (!cfg || !cfg.enabled) return [];
  // Today как UTC-полночь, выведенная из workspace-zone parts. Нам нужна
  // только день-точность для подсчёта days-since-due.
  const todayUtc = new Date(Date.UTC(
    todayInZoneParts.year,
    todayInZoneParts.month - 1,
    todayInZoneParts.day
  ));
  const curY = todayInZoneParts.year, curM = todayInZoneParts.month;  // 1-indexed
  const firstYm = _firstTenancyYmServer(u);
  // Null-leaseStart гейт (аудит P2 2026-07-03; серверное зеркало клиентского
  // lease-start gate / FIXES_LOG Entry 1): ни валидного leaseStart, ни
  // _tenantAddedAt → якоря начала аренды НЕТ, просрочку не считаем ВООБЩЕ.
  // Иначе первый же clobber/restore/import, стёрший даты, дал бы юниту
  // до 12 месяцев phantom late fees за «месяцы до начала аренды».
  if (!firstYm) return [];
  const overdueList = [];
  let monthsOwed = 0;
  // Walk oldest → newest in 12-mo window.
  for (let i = 11; i >= 0; i--) {
    let mYear = curY, mMonth = curM - i;
    while (mMonth < 1) { mMonth += 12; mYear -= 1; }
    const ym = `${mYear}-${String(mMonth).padStart(2, '0')}`;
    if (firstYm && ym < firstYm) continue;     // before tenancy began
    const p = u && u.payments && u.payments[ym];
    if (p && (p.status === 'paid' || p.status === 'free' || p.status === 'waived')) continue;
    // Days since 1st of this month, in UTC.
    const dueDate = new Date(Date.UTC(mYear, mMonth - 1, 1));
    const days = Math.floor((todayUtc - dueDate) / 86400000);
    if (days < (cfg.graceDays || 0)) continue;
    monthsOwed++;
    if (cfg.frequency === 'once' && monthsOwed > 1) continue;
    // Compute base
    let base = +u.contractRent || +u.rent || 0;
    if (cfg.applyTo === 'total') {
      const ex = u && u.extraCharges && u.extraCharges[ym];
      if (ex && typeof ex === 'object') {
        base += (+ex.taxes || 0) + (+ex.services || 0) + (+ex.other || 0);
      }
    }
    const fee = cfg.type === 'percent'
      ? base * (+cfg.amount / 100)
      : +cfg.amount;
    if (!(fee > 0)) continue;
    overdueList.push({
      ym,
      base: Math.round(base * 100) / 100,
      fee: Math.round(fee * 100) / 100,
      monthLabel: new Date(Date.UTC(mYear, mMonth - 1, 1))
        .toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }),
    });
  }
  return overdueList;
}

// Inner handler shared by onSchedule (daily cron) + onCall (Run-now button).
// opts:
//   forceDryRun: bool — override workspace autoSendLive=true to dry-run anyway
//   manualTrigger: bool — log marker so logs distinguish cron vs operator-clicked
async function _runAutoLateFeesHandler(opts) {
  const forceDryRun = !!(opts && opts.forceDryRun);
  const manualTrigger = !!(opts && opts.manualTrigger);

  const stateRef = db.doc(`workspaces/${WORKSPACE_ID}/data/state`);
  const snap = await stateRef.get();
  if (!snap.exists) {
    logger.info('[auto-late-fee] no state doc, skipping');
    return { sent: 0, skipped: 0, failed: 0, dryRun: 0, mode: 'no-state' };
  }
  const state = snap.data().state || {};
  // Strip-aware: подтянуть реальные здания+платежи из коллекций, иначе цикл
  // идёт по НУЛЮ юнитов и авто-пеня не начисляется НИКОМУ. No-op при strip off.
  await _rehydrateStateForStripCF(state);
  const wsLfCfg = (state.settings && state.settings.lateFee) || {};

  // Workspace-wide live gate. Default false → cron логирует но не вызывает
  // Stripe. После 2-3 дней наблюдения за логами оператор флипает switch в
  // Settings → Billing. forceDryRun (от Run-now button) принудительно
  // оставляет dry-run даже если workspace уже live — чтобы оператор мог
  // «посмотреть что бы крон сделал сегодня» без реальных charge.
  const liveMode = (wsLfCfg.autoSendLive === true) && !forceDryRun;
  const mode = liveMode ? 'LIVE' : 'DRY-RUN';
  logger.info(`[auto-late-fee] starting · mode=${mode}${manualTrigger ? ' · manual trigger' : ''}`);

  // Checkpoint — track per-unit processing within the last 24h, so a
  // mid-run timeout doesn't double-process the same units on re-trigger.
  const checkpointRef = db.doc(`workspaces/${WORKSPACE_ID}/cronProgress/auto-late-fee`);
  let checkpoint;
  try {
    const ckSnap = await checkpointRef.get();
    checkpoint = ckSnap.exists ? (ckSnap.data() || {}) : {};
  } catch (e) {
    checkpoint = {};
  }
  const stampedRecently = new Set(
    Object.entries(checkpoint.processed || {})
      .filter(([, ms]) => Number(ms) > Date.now() - 24 * 60 * 60 * 1000)
      .map(([id]) => id)
  );
  const startTimeMs = Date.now();
  const TIME_BUDGET_MS = 480 * 1000;   // leave 60s headroom in 540s timeout
  const newCheckpoint = Object.assign({}, checkpoint.processed || {});
  let abortedEarly = false;

  // Workspace timezone for "today". Without this, operator on PT sees
  // graceDays calculation drift across month boundaries near midnight UTC.
  const wsTimeZone = (state.settings && state.settings.timeZone) || 'UTC';
  let todayInZoneParts;
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: wsTimeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    });
    todayInZoneParts = fmt.formatToParts(new Date()).reduce((a, p) => {
      if (p.type !== 'literal') a[p.type] = +p.value;
      return a;
    }, {});
    logger.info(`[auto-late-fee] timezone=${wsTimeZone} today=${todayInZoneParts.year}-${String(todayInZoneParts.month).padStart(2,'0')}-${String(todayInZoneParts.day).padStart(2,'0')}`);
  } catch (e) {
    logger.warn(`[auto-late-fee] invalid timezone "${wsTimeZone}" (${e.message}), falling back to UTC`);
    const t = new Date();
    todayInZoneParts = { year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() };
  }

  let sent = 0, skipped = 0, failed = 0, dryRunCount = 0;
  // b|f|u → итоговый u.stripe (lateFeeSent). Пишем strip-aware через mutateWorkspaceState.
  const _lfStripePatch = {};
  const stripe = liveMode ? getStripe() : null;
  const dryRunActions = []; // [{unitId, ym, fee, base, customerId}]

  outer: for (const b of state.buildings || []) {
    for (const f of b.floors || []) {
      for (const u of f.units || []) {
        const unitKey = `${b.id}|${f.id}|${u.id}`;
        if (stampedRecently.has(unitKey)) { skipped++; continue; }
        if (Date.now() - startTimeMs > TIME_BUDGET_MS) {
          abortedEarly = true;
          logger.warn(`[auto-late-fee] time budget exceeded, aborting at unit ${unitKey}`);
          break outer;
        }

        // Standard gates
        if (u.deletedAt) { skipped++; continue; }
        if (u.status !== 'occupied') { skipped++; continue; }
        if (!u.tenant && !u.company) { skipped++; continue; }
        if (!u.email || !/@/.test(u.email || '')) { skipped++; continue; }
        // Group consolidation: для multi-suite leases считаем только head
        // (groupRole='primary'). Non-primary members в финансовой консолидации
        // — «shadow» юниты, у них нет своих payments/extraCharges (Phase A
        // миграция переносит всё на head). Биллинг late fee только с head'а
        // — иначе мы создадим 3 invoice'а на одну группу из 3 юнитов.
        if (u.groupId && u.groupRole !== 'primary') { skipped++; continue; }

        // Resolve cascade config
        const cfg = _resolveLateFeeConfigServer(state, b, f, u);
        if (!cfg.enabled)  { skipped++; continue; }   // calc disabled → no fees
        if (!cfg.autoSend) { skipped++; continue; }   // send disabled → operator hasn't opted in

        // Lease must still be active(ish) to bill late fees. Ended >30 days
        // ago → skip; collections logic handles old debt elsewhere.
        // M2M/открытая лиза не «истекает» → пропускаем гейт (не путать с битым until).
        if (u.until && !_isMonthToMonth(u)) {
          const until = new Date(u.until + 'T00:00:00Z');
          const todayUtc = new Date(Date.UTC(
            todayInZoneParts.year, todayInZoneParts.month - 1, todayInZoneParts.day
          ));
          if (!isNaN(until.getTime()) && until.getTime() < todayUtc.getTime() - 30 * 86400000) {
            skipped++;
            continue;
          }
        }

        // Зеркало null-leaseStart гейта rent-крона (адверсариальный аудит
        // 2026-07-03, asymmetry-фикс): рент-крон отказывается биллить юнит
        // без валидного ISO leaseStart (dead-letter в runAutoInvoices), а
        // _computeOverdueMonths якорится на leaseStart ИЛИ _tenantAddedAt —
        // без этого гейта юнит с живым _tenantAddedAt, но битым leaseStart
        // (класс Suite 344/414 после clobber/restore) получал бы пени за
        // месяцы, которые мы сами отказались выставить. Единый предикат с
        // рент-кроном: не биллим → не штрафуем.
        if (!/^\d{4}-\d{2}$/.test(String(u.leaseStart || '').slice(0, 7))) {
          logger.warn(`[auto-late-fee] ${u.id}: missing/non-ISO leaseStart ("${String(u.leaseStart || '')}") — skipping late fees (mirror of rent-cron null-leaseStart gate)`);
          skipped++;
          continue;
        }

        // Гард NEW- (прод-аудит 2026-08-16, п.7): по placeholder-юниту пени не
        // считаем и не выставляем — зеркало NEW--гарда rent-крона. Скип, не throw.
        if (/^NEW-/.test(String(u.id || ''))) {
          logger.warn(`[auto-late-fee] ${u.id}: placeholder unit id (NEW-…) — skipping late fees`);
          skipped++;
          continue;
        }


        // Compute overdue months
        const overdues = _computeOverdueMonths(u, cfg, todayInZoneParts);
        if (overdues.length === 0) { skipped++; continue; }

        // Filter out months we've already invoiced (per stamp).
        const lateFeeSent = (u.stripe && u.stripe.lateFeeSent) || {};
        const todoMonths = overdues.filter(o => !lateFeeSent[o.ym]);
        if (todoMonths.length === 0) { skipped++; continue; }

        const customerId = u.stripe && u.stripe.customerId;

        // DRY-RUN — log + bail without touching Stripe
        if (!liveMode) {
          for (const o of todoMonths) {
            dryRunActions.push({
              unitId: u.id, buildingId: b.id, floorId: f.id,
              ym: o.ym, fee: o.fee, base: o.base,
              customerId: customerId || '(no-customer)',
              monthLabel: o.monthLabel,
            });
            dryRunCount++;
          }
          newCheckpoint[unitKey] = Date.now();
          continue;
        }

        // LIVE MODE — issue per-month Stripe invoices
        if (!customerId) {
          logger.warn(`[auto-late-fee] ${u.id}: no stripe customerId, skipping in LIVE mode`);
          skipped++;
          continue;
        }

        for (const o of todoMonths) {
          try {
            // ── Settled-предикат ЗА пределами леджера (аудит P1 2026-07-03,
            // класс Suite 417 / Entry 55 server-side). _computeOverdueMonths
            // видит только u.payments[ym].status; месяц, оплаченный через
            // Stripe но не дошедший до леджера (webhook-drop, класс Entry 70),
            // выглядит «просроченным» и получил бы РЕАЛЬНЫЙ штраф уже
            // заплатившему арендатору. Перед начислением ищем в Stripe сам
            // rent-инвойс этого ym (паттерн cross-flow dedupe runAutoInvoices:
            // metadata.ym + purpose=rent): status='paid' с реальной суммой →
            // SKIP + опортунистический heal леджера (Entry 74: захват rec
            // ВНУТРИ mutate + _writePaymentV2). Ошибка поиска = fail-closed:
            // месяц НЕ штрафуем (следующий крон повторит). graceDays/config
            // логика не тронута — гейт стоит ПОСЛЕ расчёта overdue.
            {
              const _mRec = u.payments && u.payments[o.ym];
              const _mSettledLocal = !!(_mRec && ['paid', 'free', 'waived'].includes(_mRec.status));
              // Dissent-гейт (адверсариальный аудит 2026-07-03, P1): Stripe
              // НИКОГДА не откатывает invoice.status='paid' после полного
              // рефанда или проигранного спора (amount_paid тоже замерзает).
              // Леджер-статусы 'refunded' (handleChargeRefunded), 'bounced'
              // (handleChargeDisputeClosed) и 'partial' — авторитетное
              // НЕСОГЛАСИЕ с замороженным Stripe-'paid': деньги ушли обратно.
              // Без этого гейта settled-check нашёл бы paid-инвойс → SKIP +
              // heal перезаписал бы refunded/bounced обратно в 'paid' —
              // реально неоплаченный месяц навсегда освобождён от пени, а
              // FINANCIAL_INVARIANTS нарушен (chargeback показан собранным).
              // Dissent → Stripe не спрашиваем вовсе, месяц идёт в штраф
              // (= поведение ДО этого диффа).
              const _mDissent = !!(_mRec && ['refunded', 'bounced', 'partial'].includes(_mRec.status));
              if (!_mSettledLocal && !_mDissent) {
                let _paidRent = null;
                try {
                  const rentQ = `customer:"${customerId}" AND metadata["unitId"]:"${u.id}" `
                              + `AND metadata["purpose"]:"rent" AND metadata["ym"]:"${o.ym}" `
                              + `AND status:"paid"`;
                  const rentRes = await stripe.invoices.search({ query: rentQ, limit: 5 });
                  // $0-shell (Entry 70 инвариант 3): paid с amount_paid=0 —
                  // артефакт, НЕ оплата; месяц им не закрывается.
                  _paidRent = (rentRes.data || []).find(inv =>
                    inv.status === 'paid' && Number(inv.amount_paid ?? 0) > 0);
                } catch (settledErr) {
                  logger.warn(`[auto-late-fee] ${u.id}/${o.ym}: rent-settled check failed (${settledErr.message}) — fail-closed, NOT fining this month`);
                  skipped++;
                  continue;
                }
                if (_paidRent) {
                  logger.warn(`[auto-late-fee] ${u.id}/${o.ym}: rent invoice ${_paidRent.id} is PAID on Stripe but ledger row is '${(_mRec && _mRec.status) || '(none)'}' — SKIP fee + healing ledger (класс Suite 417)`);
                  // ── Опортунистический heal леджера (Entry 74 паттерн).
                  // Провал heal'а НЕ отменяет SKIP — штраф не шлём в любом случае.
                  try {
                    const invFull = await stripe.invoices.retrieve(_paidRent.id);
                    // Entry 70 инвариант 2: сумма ренты = ТОЛЬКО rent-line-item'ы
                    // (на инвойсе может ехать service/late-fee) — не amount_paid.
                    const rentLineCents = (invFull.lines?.data || [])
                      .filter((ln) => ln?.metadata?.purpose === 'rent')
                      .reduce((sum, ln) => sum + (+ln.amount || 0), 0);
                    if (rentLineCents > 0) {
                      const healPaidAt = (invFull.status_transitions?.paid_at || Math.floor(Date.now() / 1000)) * 1000;
                      let healRecForMirror = null;   // Entry 74: захват ВНУТРИ mutate
                      await mutateWorkspaceState((s) => {
                        healRecForMirror = null;     // сброс на transaction-retry мутатора
                        const fh = findUnit(s, {buildingId: b.id, floorId: f.id, unitId: u.id});
                        if (!fh) return;
                        fh.unit.payments = fh.unit.payments || {};
                        const prior = fh.unit.payments[o.ym] || {};
                        // Гонка с вебхуком: уже settled реальной суммой — не трогаем.
                        if (prior.status === 'paid' && (+prior.amount || 0) > 0) return;
                        // Гонка с refund/dispute-вебхуком (P1 2026-07-03): строка
                        // могла флипнуться в refunded/bounced/partial МЕЖДУ нашим
                        // внешним чтением и этой транзакцией — heal НЕ воскрешает
                        // возвращённые деньги обратно в 'paid'.
                        if (['refunded', 'bounced', 'partial'].includes(prior.status)) return;
                        const priorHistory = Array.isArray(prior.history) ? prior.history.slice() : [];
                        if (prior.status) {
                          priorHistory.push({
                            ts: new Date().toISOString(),
                            status: prior.status, amount: prior.amount || 0,
                            paidVia: prior.paidVia || null,
                            invoiceId: prior.stripe?.invoiceId || prior.stripeInvoiceId || null,
                            replacedBy: invFull.id, replacedReason: 'late-fee-cron-heal',
                          });
                          while (priorHistory.length > 10) priorHistory.shift();
                        }
                        fh.unit.payments[o.ym] = {
                          status: 'paid',
                          amount: rentLineCents / 100,
                          date: new Date(healPaidAt).toISOString().slice(0, 10),
                          // Спрэд discount-полей (Entry 72) — heal не стирает след скидки.
                          ..._discountFieldsOf(prior),
                          ...(priorHistory.length ? { history: priorHistory } : {}),
                          stripe: {
                            invoiceId: invFull.id,
                            chargeId: invFull.charge || null,
                            hostedInvoiceUrl: invFull.hosted_invoice_url || null,
                            paidAt: healPaidAt,
                            linkedVia: 'late-fee-cron-heal',
                          },
                        };
                        // Entry 71: lastInvoiceYm только ВПЕРЁД, назад — никогда.
                        fh.unit.stripe = fh.unit.stripe || {};
                        {
                          const _curStampYm = String(fh.unit.stripe.lastInvoiceYm || '');
                          if (/^\d{4}-\d{2}$/.test(o.ym) && (!/^\d{4}-\d{2}$/.test(_curStampYm) || o.ym >= _curStampYm)) {
                            fh.unit.stripe.lastInvoiceId = invFull.id;
                            fh.unit.stripe.lastInvoiceYm = o.ym;
                          }
                        }
                        healRecForMirror = fh.unit.payments[o.ym];
                      });
                      if (healRecForMirror) {
                        // Entry 70/74: под strip единственная живучая запись —
                        // payments-коллекция; зеркалим захваченный rec.
                        try {
                          const syncState = await _stateIfSyncV2();
                          if (syncState) {
                            await _writePaymentV2(b.id, f.id, u.id, o.ym, healRecForMirror);
                          }
                        } catch (mirrErr) {
                          logger.warn(`[auto-late-fee] ${u.id}/${o.ym}: heal mirror-v2 failed: ${mirrErr.message}`);
                        }
                        // Синхронизируем in-loop копию юнита: финальный
                        // _lfStripePatch делает ПОЛНЫЙ replace u.stripe — без
                        // этого heal-штамп откатился бы назад (Entry 71).
                        u.payments = u.payments || {};
                        u.payments[o.ym] = healRecForMirror;
                        u.stripe = u.stripe || {};
                        {
                          const _loopStampYm = String(u.stripe.lastInvoiceYm || '');
                          if (!/^\d{4}-\d{2}$/.test(_loopStampYm) || o.ym >= _loopStampYm) {
                            u.stripe.lastInvoiceId = invFull.id;
                            u.stripe.lastInvoiceYm = o.ym;
                          }
                        }
                        try {
                          await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
                            ts: admin.firestore.FieldValue.serverTimestamp(),
                            actor: 'system:auto-late-fee-cron',
                            action: 'payment.mark-paid',
                            source: 'cron-heal',
                            buildingId: b.id, floorId: f.id, unitId: u.id,
                            ym: o.ym,
                            amount: healRecForMirror.amount,
                            invoiceId: invFull.id,
                            note: `Late-fee cron heal: rent invoice ${invFull.id} PAID on Stripe but ledger was '${(_mRec && _mRec.status) || '(none)'}' — ledger healed, late fee skipped`,
                          });
                        } catch {}
                      }
                    } else {
                      logger.warn(`[auto-late-fee] ${u.id}/${o.ym}: paid rent invoice ${_paidRent.id} has no rent-purpose lines — fee skipped, ledger NOT healed (manual attribution)`);
                    }
                  } catch (healErr) {
                    logger.warn(`[auto-late-fee] ${u.id}/${o.ym}: ledger heal failed (fee still skipped): ${healErr.message}`);
                  }
                  skipped++;
                  continue;
                }
              }
            }

            // Cross-flow dedupe vs MANUAL sends. createStripeInvoice can
            // also emit purpose='late_fee' invoices (operator clicks
            // "Send late fee" in the unit drawer); without this guard
            // cron would double-bill. Stripe Search is eventually-
            // consistent (~10s lag), fine for a daily cron.
            try {
              const dupQ = `customer:"${customerId}" AND metadata["unitId"]:"${u.id}" `
                         + `AND metadata["purpose"]:"late_fee" AND metadata["ym"]:"${o.ym}"`;
              const dupRes = await stripe.invoices.search({ query: dupQ, limit: 5 });
              const liveDup = (dupRes.data || []).find(inv => {
                if (['void', 'uncollectible', 'deleted'].includes(inv.status)) return false;
                // $0-пустой артефакт (класс backfill-бага 2026-07, зеркало
                // rent-cron): Stripe авто-помечает $0-инвойс PAID на finalize —
                // он НЕ считается выставленным late fee и НЕ должен штамповать
                // lateFeeSent (иначе ребиллинг заблокирован навсегда).
                const total = Number(inv.total ?? inv.amount_due ?? 0);
                const amtPaid = Number(inv.amount_paid ?? 0);
                const lineCount = inv.lines?.total_count ?? (inv.lines?.data?.length ?? 0);
                if (total === 0 && amtPaid === 0 && lineCount === 0) return false;
                return true;
              });
              if (liveDup) {
                // Stuck-DRAFT resume (адверсариальный аудит 2026-07-03): с
                // auto_advance:false transient-провал finalize прошлого прогона
                // оставляет ДРАФТ с реальной строкой (>$0 — $0-shell отсеян
                // выше); Stripe сам его НЕ финализирует. Штамповать драфт
                // нельзя — пеня «выставлена» не была бы никогда, тихо.
                // Возобновляем: finalize (+send) → штамп финализованного id.
                // Ошибка resume = fail-closed: без штампа, retry следующим кроном.
                if (liveDup.status === 'draft') {
                  try {
                    const resumed = await stripe.invoices.finalizeInvoice(liveDup.id);
                    if (resumed.collection_method === 'send_invoice') {
                      await stripe.invoices.sendInvoice(resumed.id);
                    }
                    logger.info(`[auto-late-fee] ${u.id}/${o.ym}: resumed stuck DRAFT ${liveDup.id} → finalized${resumed.collection_method === 'send_invoice' ? '+sent' : ' (auto-charge)'}; stamping`);
                    u.stripe = u.stripe || {};
                    u.stripe.lateFeeSent = u.stripe.lateFeeSent || {};
                    u.stripe.lateFeeSent[o.ym] = resumed.id;
                    _lfStripePatch[unitKey] = u.stripe;
                    sent++;
                  } catch (resumeErr) {
                    logger.warn(`[auto-late-fee] ${u.id}/${o.ym}: stuck draft ${liveDup.id} resume failed (${resumeErr.message}) — NO stamp, retry next run`);
                    skipped++;
                  }
                  continue;
                }
                logger.info(`[auto-late-fee] ${u.id}: late-fee for ${o.ym} already exists (${liveDup.id}, ${liveDup.status}); stamping + skipping`);
                u.stripe = u.stripe || {};
                u.stripe.lateFeeSent = u.stripe.lateFeeSent || {};
                u.stripe.lateFeeSent[o.ym] = liveDup.id;
                _lfStripePatch[unitKey] = u.stripe;
                skipped++;
                continue;
              }
            } catch (searchErr) {
              logger.warn(`[auto-late-fee] ${u.id}/${o.ym}: dup-search failed (${searchErr.message}); proceeding with idempotency-key`);
            }

            const description = `Late fee — ${o.monthLabel} unpaid · ${_unitNoun(u.type)} ${u.id}`;
            const dueDays = 0;  // late fees due IMMEDIATELY — penalty за rent, без дополнительного grace
            // Ключ версионирован (AUTO_INV_KEY_VER, как в rent-cron): invoice-first
            // меняет параметры invoices.create — старый ключ `auto-lf-…` в
            // 24ч-кэше Stripe дал бы param-mismatch ошибку при перевыставлении.
            const idempotencyKey = `auto-lf-${AUTO_INV_KEY_VER}-${u.id}-${o.ym}`;

            // Auto-charge routing — same logic as runAutoInvoices. If
            // workspace+unit auto-charge is on AND tenant has a saved
            // default_payment_method, charge_automatically; else
            // send_invoice with save_default_payment_method.
            const wsAutoCharge = (state.settings && state.settings.autoInvoice && state.settings.autoInvoice.autoCharge) === true;
            const unitAc = u.autoCharge;
            const acOn = unitAc === 'on' || (unitAc !== 'off' && wsAutoCharge);
            let acMethod = 'send_invoice';
            let acPaymentSettings = null;
            if (acOn) {
              try {
                const cust = await stripe.customers.retrieve(customerId);
                const dpm = cust && cust.invoice_settings && cust.invoice_settings.default_payment_method;
                if (dpm) {
                  acMethod = 'charge_automatically';
                } else {
                  acPaymentSettings = { save_default_payment_method: 'on_confirmation' };
                }
              } catch (e) {
                logger.warn(`[auto-late-fee] ${u.id}/${o.ym}: customer retrieve failed, using send_invoice — ${e.message}`);
              }
            }

            // Footer parity с manual createStripeInvoice path —
            // тот же property/suite/landlord block чтобы tenant видел
            // одинаковый PDF независимо от того кто послал.
            const _autoLandlordEmail = String((state.settings && state.settings.invoiceLandlordEmail) || 'finance@kiwi-rentals.com').trim();
            const _autoLandlordName  = String((state.settings && state.settings.invoiceLandlordName)  || 'SuitesForAll').trim();
            const _calcLabel = cfg.type === 'percent'
              ? `${cfg.amount}% × $${o.base.toFixed(2)} = $${o.fee.toFixed(2)}`
              : `$${cfg.amount} flat`;
            const _autoFooter = [
              `Property: ${b.address || b.name || ''}${f.name ? ' · ' + f.name : ''}`,
              `${_unitNoun(u.type)}: ${u.id}`,
              `Late fee for: ${o.monthLabel}`,
              `Calculated: ${_calcLabel}`,
              `Grace period: ${cfg.graceDays || 0} days`,
              `Payment due: within ${dueDays} days`,
              `Landlord: ${_autoLandlordName}${_autoLandlordEmail ? ' · ' + _autoLandlordEmail : ''}`,
            ].join(' · ');

            // === Invoice-first (аудит P1 2026-07-03, правило №6; зеркало
            // rent-cron фикса $0-инцидента 2026-07): (B) invoice ПЕРВЫМ с
            // pending_invoice_items_behavior:'exclude' + auto_advance:false;
            // (C) строка по invoice:inv.id; (F) явный finalize; (G) send.
            // Старый порядок (pending item БЕЗ invoice:id → invoices.create с
            // auto_advance:true) — тот же паттерн, что дал $0-инвойсы в июле:
            // pending item не подметается текущим Stripe API. ===
            const inv = await stripe.invoices.create({
              customer: customerId,
              auto_advance: false,
              collection_method: acMethod,
              ...(acMethod === 'send_invoice' ? { days_until_due: dueDays } : {}),
              ...(acPaymentSettings ? { payment_settings: acPaymentSettings } : {}),
              pending_invoice_items_behavior: 'exclude',
              metadata: {
                unitId: u.id, buildingId: b.id, floorId: f.id,
                ym: o.ym, purpose: 'late_fee', source: 'auto', workspaceId: WORKSPACE_ID, auto: '1',
              },
              description,
              footer: _autoFooter,
            }, { idempotencyKey });

            // Custom invoice number — "L-" prefix per PURPOSE_CODE.late_fee
            // (номер ставится на драфте, ДО finalize — после нельзя).
            const lfNumber = buildCustomInvoiceNumber({
              purpose: 'late_fee', unitId: u.id, ym: o.ym, auto: false, code: buildingInvoiceCode(b),
            });
            try {
              await stripe.invoices.update(inv.id, { number: lfNumber });
            } catch (e) {
              logger.warn(`[auto-late-fee] ${u.id}/${o.ym}: couldn't set number ${lfNumber} — ${e.message}`);
            }

            // Late-fee строка ЯВНО по invoice:inv.id (не pending).
            await stripe.invoiceItems.create({
              customer: customerId,
              invoice: inv.id,
              amount: Math.round(o.fee * 100),
              currency: 'usd',
              description,
              metadata: {
                unitId: u.id, buildingId: b.id, floorId: f.id,
                ym: o.ym, purpose: 'late_fee', source: 'auto', workspaceId: WORKSPACE_ID, auto: '1',
                baseAmount: String(o.base),
                feeType: cfg.type, feeAmount: String(cfg.amount),
              },
            }, { idempotencyKey: idempotencyKey + '-item' });

            // Явный finalize (auto_advance:false) — для charge_automatically
            // карта дебетуется на finalize, как в rent-cron.
            const finalized = await stripe.invoices.finalizeInvoice(inv.id);

            if (acMethod === 'send_invoice') {
              // Ошибку send НЕ глотаем: штамп lateFeeSent пишется ТОЛЬКО после
              // подтверждённого успеха (инвариант «штамп никогда не движется
              // назад/вперёд без факта», Entry 71 spirit). При провале send
              // финализованный инвойс подхватит dup-search следующего прогона
              // (застампит + skip — дубля не будет).
              await stripe.invoices.sendInvoice(finalized.id);
            } else {
              logger.info(`[auto-late-fee] ${u.id}/${o.ym}: auto-charging saved card (charge_automatically)`);
            }

            // Stamp — ТОЛЬКО после подтверждённого успеха finalize(+send);
            // per-ym map, назад не движется. Preventing re-billing on next tick.
            u.stripe = u.stripe || {};
            u.stripe.lateFeeSent = u.stripe.lateFeeSent || {};
            u.stripe.lateFeeSent[o.ym] = finalized.id;
            _lfStripePatch[unitKey] = u.stripe;
            sent++;
            logger.info(`[auto-late-fee] sent to ${_maskEmail(u.email)} (${u.id}/${o.ym}) · $${o.fee.toFixed(2)} · ${finalized.id}`); // PII-маск (аудит P2)
            // Audit per-fee assessed (Tony Phase 2). Unit Activity tab will
            // show «Late fee assessed» events with amount + ym + invoiceId.
            try {
              await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
                action: 'late-fee.assessed',
                ts: Date.now(),
                buildingId: b.id, floorId: f.id, unitId: u.id,
                invoiceId: inv.id, ym: o.ym,
                amount: o.fee, baseAmount: o.base,
                feeType: cfg.type, feeAmount: cfg.amount,
                actor: 'system:auto-late-fee-cron',
                note: `Late fee assessed for ${o.ym}: $${o.fee.toFixed(2)} (base $${o.base})`,
              });
            } catch (auditErr) {
              logger.warn(`[auto-late-fee] audit-write failed for ${u.id}/${o.ym}: ${auditErr.message}`);
            }
          } catch (err) {
            failed++;
            logger.error(`[auto-late-fee] ${u.id}/${o.ym} failed:`, err.message || err);
          }
        }
        newCheckpoint[unitKey] = Date.now();
      }
    }
  }

  // Persist lateFeeSent stamps — strip-aware. mutateWorkspaceState ре-стрипит
  // монолит и зеркалит изменённые здания в под-доки (при strip off — обычная
  // запись). Прямой stateRef.set(гидрированного state) под strip раздул бы
  // монолит зданиями обратно.
  if (sent > 0) {
    await mutateWorkspaceState((s) => {
      for (const b of (s.buildings || [])) {
        for (const f of (b.floors || [])) {
          for (const u of (f.units || [])) {
            const _p = _lfStripePatch[`${b.id}|${f.id}|${u.id}`];
            if (_p) {
              // Re-audit 2026-07-16 (deferred #2): merge cron-owned stamps onto
              // fresh u.stripe (см. runAutoInvoices). lateFeeSent — per-ym MAP:
              // сливаем записи, НЕ заменяем всю карту (параллельный manual/
              // webhook мог добавить другие ym). lastInvoice — forward-only.
              u.stripe = u.stripe || {};
              if (_p.lateFeeSent) {
                u.stripe.lateFeeSent = u.stripe.lateFeeSent || {};
                Object.assign(u.stripe.lateFeeSent, _p.lateFeeSent);
              }
              if (_p.lastInvoiceId && _p.lastInvoiceYm) {
                const _cur = String(u.stripe.lastInvoiceYm || '');
                if (!/^\d{4}-\d{2}$/.test(_cur) || _p.lastInvoiceYm >= _cur) {
                  u.stripe.lastInvoiceId = _p.lastInvoiceId;
                  u.stripe.lastInvoiceYm = _p.lastInvoiceYm;
                }
              }
            }
          }
        }
      }
    });
  }

  // Persist checkpoint + dry-run summary (capped at 50 actions so the
  // doc doesn't grow unbounded over weeks of dry-runs).
  try {
    await checkpointRef.set({
      processed: newCheckpoint,
      lastRunAt: admin.firestore.FieldValue.serverTimestamp(),
      lastRunAbortedEarly: abortedEarly,
      lastRunMode: mode,
      lastRunSent: sent,
      lastRunSkipped: skipped,
      lastRunFailed: failed,
      lastRunDryRunCount: dryRunCount,
      lastDryRunActions: dryRunActions.slice(0, 50),
    });
  } catch (e) {
    logger.warn(`[auto-late-fee] checkpoint write failed: ${e.message}`);
  }

  // Loud summary
  if (!liveMode && dryRunCount > 0) {
    logger.info(`[auto-late-fee] DRY-RUN — would have sent ${dryRunCount} late-fee invoice(s). First 10:`);
    for (const a of dryRunActions.slice(0, 10)) {
      logger.info(`  · ${a.unitId} · ${a.ym} · $${a.fee.toFixed(2)} (base $${a.base.toFixed(2)}) · cust=${a.customerId}`);
    }
    if (dryRunCount > 10) logger.info(`  ... and ${dryRunCount - 10} more`);
    logger.info('[auto-late-fee] To go LIVE: flip state.settings.lateFee.autoSendLive = true in Settings → Billing.');
  }
  logger.info(`[auto-late-fee] done · mode=${mode} · sent=${sent} · skipped=${skipped} · failed=${failed} · dryRunCount=${dryRunCount}`);

  return {
    sent, skipped, failed, dryRun: dryRunCount, mode, abortedEarly,
    sampleActions: dryRunActions.slice(0, 20),
  };
}

exports.runAutoLateFees = onSchedule(
  {
    schedule: '0 9 * * *',         // 09:00 UTC daily — same as runAutoInvoices
    timeZone: 'UTC',
    secrets: [STRIPE_SECRET_KEY],
    memory: '512MiB',
    timeoutSeconds: 540,
  },
  async () => {
    try {
      await _runAutoLateFeesHandler({});
    } catch (e) {
      logger.error('[auto-late-fee] cron handler crashed:', e.message || e);
      throw e;
    }
  }
);

// Manual run-now from Settings → Billing. Lets the operator trigger the
// cron on demand — useful for verifying dry-run output без ожидания 24h.
// Always enforces requireEditor. If req.data.forceDryRun=true, dry-run
// even if workspace is live (preview without billing).
exports.triggerAutoLateFeesNow = onCall(
  {secrets: [STRIPE_SECRET_KEY], timeoutSeconds: 540, memory: '512MiB'},
  async (req) => {
    await requireEditor(req.auth);
    const forceDryRun = req.data && req.data.forceDryRun === true;
    return await _runAutoLateFeesHandler({ forceDryRun, manualTrigger: true });
  }
);

// ===========================================================================
// ===== UniFi Access (Phase 1b) =============================================
// Real provisioning / revoke callables. Kept in a separate module so the
// Stripe logic above stays isolated. The module receives this file's
// shared helpers (requireEditor, admin, logger, WORKSPACE_ID) as deps so
// there's no duplication of workspace conventions.
// ===========================================================================
require('./unifi').registerUnifiFunctions({
  exports: module.exports,
  HttpsError,
  onCall,
  defineSecret,
  defineString,
  admin,
  requireEditor,
  logger,
  workspaceId: WORKSPACE_ID,
});

// =========================================================================
// ===== Daily Firestore backup =============================================
// Snapshots the entire workspace state document every day so we can roll
// back to any of the last 90 days if data is corrupted, accidentally
// deleted, or overwritten by a buggy update.
//
// Storage layout:
//   /workspaces/{wsId}/backups/{YYYY-MM-DD}
//      { capturedAt, capturedBy, _rev, sizeBytes, state }
//
// The cron at 03:00 UTC writes a snapshot with the date as the doc id —
// this gives us natural deduplication if the cron retries within the day.
// On-demand backups (operator-triggered) write to the same path with a
// '-manual-{HHmm}' suffix so they never collide with the daily.
//
// Retention: a daily prune step deletes anything older than 90 days.
//
// Restore: a separate callable below replaces the live state with a
// chosen backup, AFTER first creating a "pre-restore" safety snapshot —
// so a botched restore can itself be undone.
// =========================================================================

// YYYY-MM-DD in UTC — used as the daily backup doc id.
function _backupDateId(d = new Date()) {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Stamp every backup with the schema version that produced it. On
// restore, runMigrations(state, fromVer) brings older backups forward
// to today's shape so a 6-month-old snapshot doesn't crash on missing
// fields. Bump this whenever you add a structural change (new
// required field, renamed top-level key, etc.).
const BACKUP_SCHEMA_VERSION = 1;

// Shared snapshot writer used by both the cron and the manual trigger.
// Returns { docId, sizeBytes, _rev, chunked } so callers can confirm
// what was captured. On failure, throws — caller logs and decides
// what to do.
//
// CHUNKING: Firestore's 1 MiB doc cap means workspaces approaching
// that size can't fit their state in a single backup doc. When
// stateBody serialises >800KB, we split state.buildings across
// /backups/{id}/chunks/{i} subdocuments (each chunk gets ~200KB of
// buildings) and store only the metadata + non-buildings fields in
// the main doc. Restore reads the main + reassembles chunks.
async function _writeBackupSnapshot({ workspaceId, docId, capturedBy, reason }) {
  const stateRef = db.doc(`workspaces/${workspaceId}/data/state`);
  const stateSnap = await stateRef.get();
  if (!stateSnap.exists) {
    throw new Error('No state document to back up');
  }
  const stateDoc = stateSnap.data() || {};
  const stateBody = stateDoc.state || {};
  // КРИТИЧНО (инцидент 2026-06-09, CLAUDE.md §0.1 «Backups must cover
  // collections»): под strip-ON монолит несёт buildings:[] — без регидрации
  // КАЖДЫЙ снапшот хранит ноль данных зданий (и payments живут в коллекции).
  // Регидрируем тем же strip-aware путём, что и readWorkspaceState: здания
  // из коллекции + payments вмержены в u.payments. Размер вырастает >800KB →
  // уходит в существующий chunked-путь (restore его уже умеет).
  await _rehydrateStateForStripCF(stateBody);
  // Регидрация глотает свои ошибки (logger.warn) — для БЭКАПА пустые
  // здания под strip-ON недопустимы: лучше громко упавший крон, чем
  // месяцы «успешных» бэкапов-пустышек (ровно это и случилось до фикса).
  if (_stripOnCF(stateBody) && (!Array.isArray(stateBody.buildings) || stateBody.buildings.length === 0)) {
    throw new Error('Backup rehydrate failed — refusing to write an empty-buildings snapshot under strip-ON');
  }
  const json = JSON.stringify(stateBody);
  const sizeBytes = Buffer.byteLength(json, 'utf8');

  const backupRef = db.doc(`workspaces/${workspaceId}/backups/${docId}`);
  const baseFields = {
    capturedAt: admin.firestore.FieldValue.serverTimestamp(),
    capturedBy: capturedBy || 'system',
    reason: reason || 'scheduled',
    _rev: stateDoc._rev || 0,
    _schemaVersion: BACKUP_SCHEMA_VERSION,
    sizeBytes,
  };

  // Threshold for chunking — 800KB leaves room for the metadata wrapper
  // even after the state field is stripped.
  if (sizeBytes <= 800 * 1024) {
    // Inline path — fits in one doc.
    await backupRef.set({ ...baseFields, chunked: false, state: stateBody });
    // Verify read-back: catches the (rare but real) silent partial-write
    // scenarios where Firestore acks but the body is missing/corrupt.
    // Without this, the daily backup could appear to succeed for weeks
    // while the actual saved bytes are unusable on restore.
    try {
      const verify = await backupRef.get();
      const vBody = verify.exists ? verify.data() : null;
      if (!vBody || !vBody.state || (Array.isArray(stateBody.buildings)
            && (vBody.state.buildings || []).length !== stateBody.buildings.length)) {
        logger.error(`[backup] VERIFY FAILED for ${docId} — read-back returned wrong shape`);
        throw new Error('Backup verify failed — read-back mismatch');
      }
    } catch (vErr) {
      // Don't swallow — caller (cron / manual trigger) should know the
      // backup is unreliable. The pre-existing snapshot file is left
      // in place; next call will overwrite.
      logger.error(`[backup] verify error for ${docId}: ${vErr.message}`);
      throw vErr;
    }
    return { docId, sizeBytes, _rev: stateDoc._rev || 0, chunked: false };
  }

  // CHUNKED path — buildings are the heavy field; split them across
  // sub-docs and store everything else inline. Each chunk ~200KB so we
  // stay well under 1 MiB.
  const buildings = Array.isArray(stateBody.buildings) ? stateBody.buildings : [];
  const stateMinusBuildings = { ...stateBody };
  delete stateMinusBuildings.buildings;
  const chunks = [];
  let cur = [];
  let curBytes = 0;
  for (const b of buildings) {
    const bJson = JSON.stringify(b);
    const bSize = Buffer.byteLength(bJson, 'utf8');
    if (cur.length && curBytes + bSize > 200 * 1024) {
      chunks.push(cur);
      cur = []; curBytes = 0;
    }
    cur.push(b);
    curBytes += bSize;
  }
  if (cur.length) chunks.push(cur);
  // Write chunks first; if any fail, the main doc isn't created so we
  // never end up with a half-written backup that looks valid.
  const batch = db.batch();
  chunks.forEach((chunk, i) => {
    const chunkRef = db.collection(backupRef.path + '/chunks').doc(String(i).padStart(4, '0'));
    batch.set(chunkRef, { buildings: chunk, idx: i });
  });
  // Finally write the main doc with chunked=true and chunkCount so
  // restore knows how many chunks to read.
  batch.set(backupRef, {
    ...baseFields,
    chunked: true,
    chunkCount: chunks.length,
    state: stateMinusBuildings,
  });
  await batch.commit();
  // Verify read-back и для chunked-пути (зеркалит inline-верификацию):
  // пересобираем чанки и сверяем число зданий — тихий partial-write не
  // должен месяцами выглядеть успешным бэкапом.
  const reread = await _readBackupSnapshotBody(workspaceId, docId);
  const gotBuildings = (reread && reread.state && Array.isArray(reread.state.buildings))
    ? reread.state.buildings.length : -1;
  if (gotBuildings !== buildings.length) {
    logger.error(`[backup] CHUNKED VERIFY FAILED for ${docId} — expected ${buildings.length} buildings, got ${gotBuildings}`);
    throw new Error('Chunked backup verify failed — read-back mismatch');
  }
  logger.info(`[backup] chunked ${docId} into ${chunks.length} chunks (${sizeBytes}B total, ${buildings.length} buildings verified)`);
  return { docId, sizeBytes, _rev: stateDoc._rev || 0, chunked: true, chunkCount: chunks.length };
}

// Reassemble a chunked backup body by pulling the main doc + every
// chunk subdoc. Returns the same shape as inline backups.
async function _readBackupSnapshotBody(workspaceId, docId) {
  const ref = db.doc(`workspaces/${workspaceId}/backups/${docId}`);
  const snap = await ref.get();
  if (!snap.exists) return null;
  const body = snap.data() || {};
  if (!body.chunked) return body;
  // Reassemble.
  const chunkSnap = await db.collection(ref.path + '/chunks')
    .orderBy(admin.firestore.FieldPath.documentId())
    .get();
  const buildings = [];
  chunkSnap.docs.forEach(d => {
    const data = d.data();
    if (Array.isArray(data?.buildings)) buildings.push(...data.buildings);
  });
  return {
    ...body,
    state: { ...(body.state || {}), buildings },
  };
}

// Schema migration runner — applies any schema diffs needed to bring
// an old backup body forward. New entries here as the schema evolves.
function migrateBackupState(stateBody, fromVer) {
  const ver = fromVer || 0;
  let s = stateBody;
  if (ver < 1) {
    // 0 → 1: ensure top-level arrays exist (older backups may be missing
    // tenants/leases/contracts entirely).
    s = {
      tenants:   [],
      leases:    [],
      contracts: [],
      settings:  {},
      ...s,
      buildings: Array.isArray(s.buildings) ? s.buildings : [],
    };
  }
  // Future: if (ver < 2) { ... }
  return s;
}

// Prune backups older than RETAIN_DAYS so the collection doesn't grow
// unbounded. Doc ids are date-prefixed so we can compare lexically
// without parsing.
async function _pruneOldBackups({ workspaceId, retainDays = 90 }) {
  const cutoff = new Date(Date.now() - retainDays * 24 * 60 * 60 * 1000);
  const cutoffId = _backupDateId(cutoff);
  const col = db.collection(`workspaces/${workspaceId}/backups`);
  // Query by id range AND project to no fields — without the .select()
  // the previous version pulled the FULL state body of every backup
  // we were about to delete (each up to ~1MiB). With 90 days × ~600KB
  // average that was 54MB read on every prune. .select() with an
  // empty field list returns refs only — typically <1KB total
  // regardless of how many backups match.
  const snap = await col
    .where(admin.firestore.FieldPath.documentId(), '<', cutoffId)
    .select()                          // refs only, no data fields
    .limit(450)                        // batch limit headroom (Firestore: 500)
    .get();
  if (snap.empty) return { deleted: 0 };
  // КАСКАД: chunked-бэкапы несут сабколлекцию /chunks — Firestore не удаляет
  // сабколлекции вместе с родителем. Без явной зачистки прюнинг плодит вечных
  // сирот (после регидрации КАЖДЫЙ снапшот chunked, ~10 чанков на бэкап).
  // Один батч на бэкап: chunks (≤ десятков) + родитель — всегда < 500 опов.
  let deleted = 0;
  for (const d of snap.docs) {
    const chunkSnap = await db.collection(d.ref.path + '/chunks').select().get();
    const batch = db.batch();
    chunkSnap.docs.forEach((c) => batch.delete(c.ref));
    batch.delete(d.ref);
    await batch.commit();
    deleted++;
  }
  return { deleted, hasMore: snap.size === 450 };
}

// Monthly backup-restorability check. Picks a random recent backup
// (excluding ones from the last 24h — too fresh for true regression
// signal), reads the full body back, parses it, asserts non-empty
// buildings + valid _rev. Fires an alert audit entry if any check
// fails — early warning before someone tries to restore in anger and
// finds the backup is unusable.
exports.monthlyBackupVerify = onSchedule(
  {
    schedule: '0 5 1 * *',          // 05:00 UTC, 1st of each month
    timeZone: 'UTC',
    memory: '512MiB',
    timeoutSeconds: 120,
  },
  async () => {
    const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
    const dayAgoId = _backupDateId(new Date(dayAgo));
    const col = db.collection(`workspaces/${WORKSPACE_ID}/backups`);
    const snap = await col
      .where(admin.firestore.FieldPath.documentId(), '<', dayAgoId)
      .orderBy(admin.firestore.FieldPath.documentId(), 'desc')
      .limit(30)
      .get();
    if (snap.empty) {
      logger.warn('[backup-verify] no recent backups to test');
      return;
    }
    // Pick a random one from the page so we eventually exercise different
    // ages/sizes over the year.
    const pick = snap.docs[Math.floor(Math.random() * snap.docs.length)];
    const id = pick.id;
    // ЧЕРЕЗ _readBackupSnapshotBody, не pick.data(): chunked-бэкапы (после
    // регидрации — все частые) держат buildings в сабколлекции; чтение
    // только главного дока давало бы ложный аларм «buildings empty».
    const body = (await _readBackupSnapshotBody(WORKSPACE_ID, id)) || {};
    const errors = [];
    if (!body.state) errors.push('no .state field');
    else {
      const s = body.state;
      if (!Array.isArray(s.buildings)) errors.push('buildings missing or not an array');
      else if (s.buildings.length === 0) errors.push('buildings array empty');
      if (typeof body._rev !== 'number' || body._rev < 0) errors.push('invalid _rev');
      if (typeof body.sizeBytes !== 'number' || body.sizeBytes < 100) errors.push('sizeBytes implausibly small');
    }
    if (errors.length === 0) {
      logger.info(`[backup-verify] OK ${id} (rev ${body._rev}, ${body.sizeBytes}B, ${body.state.buildings.length} buildings)`);
      return;
    }
    // Loud alert via audit so the operator notices.
    logger.error(`[backup-verify] FAILURE on ${id}: ${errors.join('; ')}`);
    try {
      await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
        ts: admin.firestore.FieldValue.serverTimestamp(),
        actor: 'monthly-verify-cron',
        action: 'backup.verify-failed',
        source: 'monthlyBackupVerify',
        note: `Random backup ${id} failed verification: ${errors.join('; ')}`,
      });
    } catch {}
  }
);

// Frequent (every-15-minute) snapshots — added after the array-degradation
// incident on 2026-04-29 demonstrated that a single daily backup is too
// coarse: 1.5 hours of work was lost between the 03:00 UTC daily snapshot
// and the moment state corruption occurred. With 15-minute frequents,
// the worst-case data loss window drops from ~24 hours to ~15 minutes.
//
// Storage cost: at ~524 KB per snapshot × 96 snapshots/day = 50 MB/day,
// × 48-hour retention = 96 MB resident in Firestore. Pennies/month.
//
// Doc id format `{YYYY-MM-DD}-{HHMM}` (UTC) — distinct from the daily
// (`{YYYY-MM-DD}` only) and from manual (`{YYYY-MM-DD}-manual-{HHMMSS}`)
// so the UI can badge each kind. Pruning logic below keeps frequent
// backups for FREQUENT_RETENTION_HOURS only; daily/manual untouched.
const FREQUENT_RETENTION_HOURS = 48;

function _frequentBackupId(d = new Date()) {
  const date = _backupDateId(d);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${date}-${hh}${mm}`;
}

// Prune frequent backups (id matches /^\d{4}-\d{2}-\d{2}-\d{4}$/) older
// than retention. Daily and manual snapshots are NOT touched here — they
// have their own 90-day prune in _pruneOldBackups.
async function _pruneOldFrequentBackups({ workspaceId, retentionHours = FREQUENT_RETENTION_HOURS }) {
  const cutoffMs = Date.now() - retentionHours * 60 * 60 * 1000;
  const col = db.collection(`workspaces/${workspaceId}/backups`);
  // Frequent ids sort lexicographically by datetime, so we can range-query
  // by id. Lower bound = epoch start; upper bound = cutoff prefix.
  const cutoffDate = new Date(cutoffMs);
  const cutoffId = _frequentBackupId(cutoffDate);
  // Filter to only frequent-shaped ids by limiting query end at the
  // cutoff datetime — but id range alone catches all sorts of
  // shorter-id backups too, so post-filter in code by regex.
  const snap = await col
    .where(admin.firestore.FieldPath.documentId(), '<', cutoffId)
    .select()
    .limit(450)
    .get();
  if (snap.empty) return { deleted: 0 };
  const FREQ_ID = /^\d{4}-\d{2}-\d{2}-\d{4}$/;
  // КАСКАД chunks — см. _pruneOldBackups: сабколлекция не удаляется с
  // родителем; в типичном прогоне истекает 1 снапшот → 1 батч (~11 опов).
  let n = 0;
  for (const d of snap.docs) {
    if (!FREQ_ID.test(d.id)) continue;
    const chunkSnap = await db.collection(d.ref.path + '/chunks').select().get();
    const batch = db.batch();
    chunkSnap.docs.forEach((c) => batch.delete(c.ref));
    batch.delete(d.ref);
    await batch.commit();
    n++;
  }
  return { deleted: n, hasMore: snap.size === 450 };
}

exports.frequentBackupSnapshot = onSchedule(
  {
    schedule: '*/15 * * * *',      // every 15 minutes UTC
    timeZone: 'UTC',
    memory: '512MiB',
    timeoutSeconds: 120,
  },
  async () => {
    try {
      const docId = _frequentBackupId();
      const result = await _writeBackupSnapshot({
        workspaceId: WORKSPACE_ID,
        docId,
        capturedBy: 'system',
        reason: 'frequent-cron-15min',
      });
      logger.info(`[backup] frequent snapshot ${result.docId} written (${result.sizeBytes}B, rev ${result._rev})`);
      // Prune ONLY frequent backups older than retention. Daily prune
      // runs separately from dailyBackupSnapshot and uses _pruneOldBackups.
      const pruned = await _pruneOldFrequentBackups({ workspaceId: WORKSPACE_ID });
      if (pruned.deleted) logger.info(`[backup] pruned ${pruned.deleted} frequent backups older than ${FREQUENT_RETENTION_HOURS}h`);
    } catch (err) {
      logger.error('[backup] frequent snapshot failed:', err);
      throw err;
    }
  }
);

exports.dailyBackupSnapshot = onSchedule(
  {
    schedule: '0 3 * * *',         // 03:00 UTC daily (off-peak in all US zones)
    timeZone: 'UTC',
    memory: '512MiB',
    timeoutSeconds: 300,
  },
  async () => {
    try {
      const docId = _backupDateId();
      const result = await _writeBackupSnapshot({
        workspaceId: WORKSPACE_ID,
        docId,
        capturedBy: 'system',
        reason: 'daily-cron',
      });
      logger.info(`[backup] daily snapshot ${result.docId} written (${result.sizeBytes}B, rev ${result._rev})`);
      const prune = await _pruneOldBackups({ workspaceId: WORKSPACE_ID });
      if (prune.deleted) logger.info(`[backup] pruned ${prune.deleted} backups older than 90d`);
    } catch (err) {
      logger.error('[backup] daily snapshot failed:', err);
      throw err;  // surface to Cloud Scheduler retry logic
    }
  }
);

// Operator-triggered manual snapshot — used by the "Take backup now"
// button in Settings, and automatically by the restore flow as a
// safety pre-image. Returns { docId, sizeBytes, _rev }.
exports.takeManualBackup = onCall(
  {memory: '512MiB', timeoutSeconds: 60},
  async (req) => {
    await requireEditor(req.auth);
    // Rate limit — at most 10 manual backups per 24h workspace-wide.
    // Each backup snapshots the full state body; without this an
    // operator scripting the button could fill Firestore with
    // gigabytes of redundant snapshots in minutes.
    const MANUAL_BACKUP_PER_DAY = 10;
    {
      const d = new Date();
      const dayKey = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
      const counterRef = db.doc(`workspaces/${WORKSPACE_ID}/rateLimits/manualBackup_${dayKey}`);
      const count = await db.runTransaction(async (tx) => {
        const snap = await tx.get(counterRef);
        const cur = snap.exists ? (snap.data().count || 0) : 0;
        const next = cur + 1;
        if (next > MANUAL_BACKUP_PER_DAY) return next;
        tx.set(counterRef, { count: next, dayKey, _exp: Date.now() + 48 * 60 * 60 * 1000 });
        return next;
      });
      if (count > MANUAL_BACKUP_PER_DAY) {
        throw new HttpsError('resource-exhausted',
          `Manual backup limit reached for today (${MANUAL_BACKUP_PER_DAY}/day). The daily 03:00 UTC cron still runs unaffected.`);
      }
    }
    const reason = (req.data && req.data.reason) || 'manual';
    // Always-unique doc id with HHMMSS suffix — never collides with the
    // daily snapshot or with another manual trigger from the same day.
    const now = new Date();
    const time = String(now.getUTCHours()).padStart(2, '0')
               + String(now.getUTCMinutes()).padStart(2, '0')
               + String(now.getUTCSeconds()).padStart(2, '0');
    const docId = `${_backupDateId(now)}-manual-${time}`;
    const capturedBy = req.auth?.token?.email || req.auth?.uid || 'unknown';
    const result = await _writeBackupSnapshot({
      workspaceId: WORKSPACE_ID,
      docId,
      capturedBy,
      reason,
    });
    return result;
  }
);

// List all backup docs (most recent first) — feeds the Settings UI.
// Returns lightweight metadata (no full state body) so the list is
// snappy even with 90+ daily backups. The full state is fetched only
// when the operator clicks Restore.
exports.listBackups = onCall(
  {memory: '256MiB', timeoutSeconds: 30},
  async (req) => {
    await requireEditor(req.auth);
    const col = db.collection(`workspaces/${WORKSPACE_ID}/backups`);
    // Doc IDs are YYYY-MM-DD (and YYYY-MM-DD-manual-HHMM) — lex-sortable.
    // Sorting server-side by __name__ DESC requires a custom Firestore
    // index; backup count is bounded by 90-day retention so it's
    // cheaper to fetch all and sort in JS than to maintain the index.
    //
    // CRITICAL: use .select() to project ONLY metadata fields — without it
    // Firestore returns the full doc including `state` (the entire workspace
    // JSON snapshot, can be MBs) and 90 docs blow past the 256 MiB limit.
    const snap = await col
      .select('capturedAt', 'capturedBy', 'reason', '_rev', 'sizeBytes')
      .get();
    const items = snap.docs.map(d => {
      const x = d.data() || {};
      return {
        id: d.id,
        capturedAt: x.capturedAt?.toMillis?.() || null,
        capturedBy: x.capturedBy || '',
        reason: x.reason || '',
        _rev: x._rev || 0,
        sizeBytes: x.sizeBytes || 0,
      };
    });
    items.sort((a, b) => b.id.localeCompare(a.id));
    return { items: items.slice(0, 120) };
  }
);

// =========================================================================
// ===== Audit log =========================================================
// Append-only record of consequential changes — payment status flips,
// invoice sends, lease changes, bulk operations. Lets the operator
// answer "I marked X paid, why is it now showing Y?" without guessing.
//
// Storage: /workspaces/{wsId}/audit/{auto-id}
//   { ts, actor, action, unitId, ym, before, after, note, source }
//
// Wide-net: any caller can record an entry by hitting the recordAudit
// callable. The schema is intentionally loose so different feature areas
// can attach what they need without churn. Clients pre-pack `before` /
// `after` from their own state — server doesn't try to compute diffs.
//
// Retention: indefinite for now (low write volume). Can prune later.
// =========================================================================
exports.recordAudit = onCall(
  {memory: '256MiB', timeoutSeconds: 30},
  async (req) => {
    await requireEditor(req.auth);
    const d = req.data || {};
    // Whitelist fields — silently drop unknowns so a buggy client
    // can't pollute the log with arbitrary blobs.
    const entry = {
      ts: admin.firestore.FieldValue.serverTimestamp(),
      actor: req.auth?.token?.email || req.auth?.uid || 'unknown',
      actorUid: req.auth?.uid || null,
      action: String(d.action || 'unknown').slice(0, 64),
      source: String(d.source || 'app').slice(0, 32),
    };
    if (d.unitId)    entry.unitId   = String(d.unitId).slice(0, 32);
    if (d.buildingId) entry.buildingId = String(d.buildingId).slice(0, 32);
    if (d.floorId)   entry.floorId  = String(d.floorId).slice(0, 32);
    if (d.ym)        entry.ym       = String(d.ym).slice(0, 7);
    if (d.note)      entry.note     = String(d.note).slice(0, 500);
    if (d.invoiceId) entry.invoiceId = String(d.invoiceId).slice(0, 64);
    if (d.amount != null) entry.amount = +d.amount || 0;
    // Trace ID — passed through stripeCallable's wrapper so the audit
    // entry can be cross-referenced with client logs and CF logs for
    // the same user action.
    if (d._traceId && /^t_[A-Za-z0-9_-]{4,40}$/.test(String(d._traceId))) {
      entry.traceId = String(d._traceId);
    }
    // before/after are JSON-serializable snapshots — clamp size to
    // protect Firestore (10KB plenty for a single payment record).
    const clamp = (v) => {
      if (v == null) return v;
      const json = JSON.stringify(v);
      if (json.length > 10240) return { _truncated: true, preview: json.slice(0, 1024) };
      return v;
    };
    if (d.before !== undefined) entry.before = clamp(d.before);
    if (d.after !== undefined)  entry.after  = clamp(d.after);
    const ref = await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add(entry);
    return { id: ref.id };
  }
);

// List recent audit entries with optional filters. Pagination via
// startAfter (last seen ts as ms). Default limit 50.
exports.listAuditEntries = onCall(
  {memory: '256MiB', timeoutSeconds: 30},
  async (req) => {
    await requireEditor(req.auth);
    const d = req.data || {};
    const limit = Math.min(Math.max(+d.limit || 50, 1), 500);
    // Validate + cap filter strings — without this an attacker (or
    // a buggy client) could pass huge strings that bloat the Firestore
    // query and waste read quota. 64 chars is comfortably above legit
    // unit IDs / action names / email addresses.
    const safeStr = (v, max) => {
      if (v == null) return null;
      const s = String(v).slice(0, max || 64).trim();
      return s ? s : null;
    };
    const fUnit  = safeStr(d.unitId, 32);
    const fAction = safeStr(d.action, 64);
    const fActor = safeStr(d.actor, 200);
    let q = db.collection(`workspaces/${WORKSPACE_ID}/audit`)
      .orderBy('ts', 'desc');
    if (fUnit)   q = q.where('unitId', '==', fUnit);
    if (fAction) q = q.where('action', '==', fAction);
    if (fActor)  q = q.where('actor', '==', fActor);
    if (d.startAfterMs && Number.isFinite(+d.startAfterMs)) {
      const ts = admin.firestore.Timestamp.fromMillis(+d.startAfterMs);
      q = q.startAfter(ts);
    }
    q = q.limit(limit);
    const snap = await q.get();
    const items = snap.docs.map(doc => {
      const x = doc.data() || {};
      return {
        id: doc.id,
        ts: x.ts?.toMillis?.() || null,
        actor: x.actor || '',
        action: x.action || '',
        source: x.source || '',
        unitId: x.unitId || '',
        buildingId: x.buildingId || '',
        floorId: x.floorId || '',
        ym: x.ym || '',
        note: x.note || '',
        invoiceId: x.invoiceId || '',
        amount: x.amount || 0,
        before: x.before == null ? null : x.before,
        after: x.after == null ? null : x.after,
      };
    });
    return { items, hasMore: items.length === limit };
  }
);

// Restore a chosen backup. Steps:
//   1. Take a pre-restore safety snapshot of CURRENT state so the
//      restore can itself be rolled back.
//   2. Read the chosen backup's state body.
//   3. Overwrite live state — bumping _rev so all connected clients
//      pick up the change via their onSnapshot listeners.
//
// Caller passes { backupId } — the doc id from listBackups.
// Returns { restoredFrom, preRestoreBackupId, _rev }.
exports.restoreBackup = onCall(
  {memory: '512MiB', timeoutSeconds: 120},
  async (req) => {
    await requireEditor(req.auth);
    const backupId = (req.data && req.data.backupId) || '';
    if (!backupId || typeof backupId !== 'string') {
      throw new HttpsError('invalid-argument', 'backupId required');
    }
    // Read through the chunk-aware loader so chunked backups are
    // transparently reassembled. Older inline backups bypass the
    // subcollection read.
    const backupBody = await _readBackupSnapshotBody(WORKSPACE_ID, backupId);
    if (!backupBody) {
      throw new HttpsError('not-found', `backup ${backupId} not found`);
    }
    if (!backupBody.state) {
      throw new HttpsError('failed-precondition', 'backup has no state body');
    }
    // Run schema migrations BEFORE writing live state — converts older
    // backup shapes to today's schema so missing fields don't crash
    // current code paths.
    backupBody.state = migrateBackupState(
      backupBody.state,
      backupBody._schemaVersion || 0
    );
    // Step 1: pre-restore safety snapshot.
    const now = new Date();
    const time = String(now.getUTCHours()).padStart(2, '0')
               + String(now.getUTCMinutes()).padStart(2, '0')
               + String(now.getUTCSeconds()).padStart(2, '0');
    const preId = `${_backupDateId(now)}-prerestore-${time}`;
    const capturedBy = req.auth?.token?.email || req.auth?.uid || 'unknown';
    let preResult = null;
    try {
      preResult = await _writeBackupSnapshot({
        workspaceId: WORKSPACE_ID,
        docId: preId,
        capturedBy,
        reason: `pre-restore safety (target: ${backupId})`,
      });
    } catch (err) {
      // If the live state doesn't exist (fresh workspace), proceed
      // without a pre-restore snapshot — there's nothing to back up.
      if (!/no state document/i.test(err.message || '')) throw err;
      logger.warn('[restore] no live state to back up, proceeding');
    }
    // Sanitize the restored state body BEFORE writing — strip transient
    // fields that would otherwise replay stale signals into every
    // connected client:
    //   - _invoiceBus: webhook signal that flips invoice rows in clients'
    //     UIs. Stale value would cause clients to mark a current invoice
    //     paid/failed based on a 6-month-old event.
    //   - _restoredFrom / _restoredAt: bookkeeping that belongs to live
    //     state, not to a backup body (the backup itself didn't restore
    //     anything).
    const sanitizedBody = Object.assign({}, backupBody.state || {});
    if (sanitizedBody._invoiceBus !== undefined) delete sanitizedBody._invoiceBus;
    if (sanitizedBody._restoredFrom !== undefined) delete sanitizedBody._restoredFrom;
    if (sanitizedBody._restoredAt !== undefined) delete sanitizedBody._restoredAt;

    // Step 2+3: write the restored body INSIDE a transaction so any
    // concurrent client write that lands between our pre-restore
    // snapshot and the overwrite is detected and rejected. Without
    // the transaction, an operator typing into a unit panel during
    // the ~50ms restore window would have their change silently
    // dropped (it'd only exist in the pre-restore snapshot but not
    // in the new live state).
    const stateRef = db.doc(`workspaces/${WORKSPACE_ID}/data/state`);
    const newRev = await db.runTransaction(async (tx) => {
      const liveSnap = await tx.get(stateRef);
      const liveRev = liveSnap.exists ? (liveSnap.data()._rev || 0) : 0;
      const next = liveRev + 1;
      tx.set(stateRef, {
        _rev: next,
        _updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        _updatedBy: req.auth?.uid || 'restore',
        _restoredFrom: backupId,
        _restoredAt: admin.firestore.FieldValue.serverTimestamp(),
        state: sanitizedBody,
      });
      return next;
    });
    logger.info(`[restore] live state replaced from backup ${backupId} (new rev ${newRev}, by ${capturedBy})`);

    // Audit — restore is the highest-impact admin action; we must have
    // a permanent server-side record of who restored what and when.
    try {
      await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
        ts: admin.firestore.FieldValue.serverTimestamp(),
        actor: capturedBy,
        actorUid: req.auth?.uid || null,
        action: 'state.restore',
        source: 'restoreBackup-cf',
        note: `Restored live state from backup ${backupId}; pre-restore safety snapshot: ${preResult ? preResult.docId : '(none)'}`,
        before: { _rev: (await stateRef.get()).data()?._rev || 0 },
        after: { _rev: newRev, restoredFrom: backupId },
      });
    } catch (auditErr) {
      logger.warn('[restore] audit write failed (continuing): ' + auditErr.message);
    }
    return {
      restoredFrom: backupId,
      preRestoreBackupId: preResult ? preResult.docId : null,
      _rev: newRev,
    };
  }
);

// =========================================================================
// ===== PII / GDPR — Right to Be Forgotten ===============================
// Cloud Function that scrubs personally-identifiable information for a
// tenant who's exercised their GDPR / CCPA "right to be forgotten" or
// for compliance-driven retention reduction.
//
// What it does:
//   1. Walks every unit's tenantHistory[] and clears PII fields (email,
//      tel, tenantAddress, tenantDocs URLs) for snapshots matching
//      the target email. Preserves financial fields (amounts, dates,
//      lease terms) — those are legitimate business records the
//      landlord must retain for tax/audit purposes.
//   2. Removes the email→customerId entry from state.stripeCustomers.
//   3. Tags the matching Stripe customer with metadata.gdpr_erased=true
//      so future Stripe Dashboard actions show the redaction status.
//   4. Writes an audit entry recording who erased whom + when.
//
// The CURRENT live tenant on a unit (if email matches) is NOT erased
// automatically — the operator must move them out first. This prevents
// accidental erasure of an active tenant.
// =========================================================================
exports.eraseTenantPii = onCall(
  {secrets: [STRIPE_SECRET_KEY, STRIPE_TEST_KEY], memory: '512MiB', timeoutSeconds: 60},
  async (req) => {
    await requireEditor(req.auth);
    const emailRaw = (req.data && req.data.email) || '';
    const email = String(emailRaw).toLowerCase().trim();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new HttpsError('invalid-argument', 'Valid email required');
    }
    const reason = String((req.data && req.data.reason) || 'gdpr-request').slice(0, 200);
    const actor = req.auth?.token?.email || req.auth?.uid || 'unknown';

    // Refuse to erase the currently-active tenant on any unit. Operator
    // must move the tenant out (which moves their info into tenantHistory)
    // before we can scrub.
    const stateRef = db.doc(`workspaces/${WORKSPACE_ID}/data/state`);
    const liveSnap = await stateRef.get();
    if (!liveSnap.exists) throw new HttpsError('not-found', 'No state to erase from');
    const live = liveSnap.data().state || {};
    const activeMatches = [];
    for (const b of (live.buildings || [])) {
      for (const f of (b.floors || [])) {
        for (const u of (f.units || [])) {
          if ((u.email || '').toLowerCase().trim() === email) {
            activeMatches.push(`Suite ${u.id}`);
          }
        }
      }
    }
    if (activeMatches.length > 0) {
      throw new HttpsError('failed-precondition',
        `Cannot erase: tenant is still ACTIVE on ${activeMatches.join(', ')}. ` +
        `Move them out (Unit menu → Move out tenant) first, then run erase again.`);
    }

    // Mutate within a transaction so concurrent client writes can't
    // re-introduce PII between read and write.
    let scrubCount = 0;
    let stripeCustRemoved = false;
    let stripeCustomerId = null;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(stateRef);
      if (!snap.exists) return;
      const data = snap.data();
      const state = data.state || {};
      // Walk tenantHistory[] and scrub PII on matching snapshots.
      for (const b of (state.buildings || [])) {
        for (const f of (b.floors || [])) {
          for (const u of (f.units || [])) {
            if (!Array.isArray(u.tenantHistory)) continue;
            for (const h of u.tenantHistory) {
              if ((h.email || '').toLowerCase().trim() === email) {
                // Preserve financial fields; redact PII.
                h.email = '[redacted]';
                h.tel = '';
                h.tenantAddress = '';
                if (Array.isArray(h.tenantDocs)) h.tenantDocs = [];
                h.gdprErasedAt = new Date().toISOString();
                h.gdprErasedBy = actor;
                h.gdprErasedReason = reason;
                scrubCount++;
              }
            }
          }
        }
      }
      // Drop email→customer mapping.
      if (state.stripeCustomers && state.stripeCustomers[email]) {
        stripeCustomerId = state.stripeCustomers[email].customerId || null;
        delete state.stripeCustomers[email];
        stripeCustRemoved = true;
      }
      const newRev = (data._rev || 0) + 1;
      tx.set(stateRef, {
        _rev: newRev,
        _updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        _updatedBy: req.auth?.uid || 'erase',
        state,
      });
    });

    // Tag the Stripe customer (best-effort — failure shouldn't block
    // the local scrub).
    if (stripeCustomerId) {
      try {
        const stripe = getStripe();
        await stripe.customers.update(stripeCustomerId, {
          metadata: { gdpr_erased: 'true', gdpr_erased_at: new Date().toISOString() },
        });
      } catch (e) {
        logger.warn(`[eraseTenantPii] could not tag Stripe customer ${stripeCustomerId}: ${e.message}`);
      }
    }

    // Audit — required for compliance proof.
    try {
      await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
        ts: admin.firestore.FieldValue.serverTimestamp(),
        actor,
        actorUid: req.auth?.uid || null,
        action: 'pii.erase',
        source: 'eraseTenantPii',
        note: `Erased PII for ${email} · scrubbed ${scrubCount} history snapshot(s)` + (stripeCustRemoved ? ' · removed Stripe customer link' : '') + ' · reason: ' + reason,
      });
    } catch (e) {
      logger.warn('[eraseTenantPii] audit write failed: ' + e.message);
    }

    return {
      email,
      historySnapshotsScrubbed: scrubCount,
      stripeCustomerLinkRemoved: stripeCustRemoved,
      stripeCustomerId: stripeCustomerId || null,
    };
  }
);

// =========================================================================
// ===== Stripe Financial Connections — Bank Feed (Phase 1: Connect) =======
// Operator connects their business bank (Capital One etc.) so the app can
// later pull incoming wire/ACH/check deposits and match them against open
// invoices automatically. Phase 1 is OAuth onboarding only — transaction
// polling, matcher, and review board land in subsequent phases.
//
// Flow:
//   1. Operator clicks "Connect bank" in Settings → Bank Connections.
//   2. Client calls connectBankAccount → backend creates a Stripe FC
//      Session bound to the per-workspace Operator Customer (separate
//      from tenant customers in state.stripeCustomers).
//   3. Client opens Stripe.js widget with the returned client_secret;
//      operator picks bank (Capital One Spark Business), authenticates,
//      grants permissions.
//   4. Widget returns success → client calls finalizeBankConnection
//      with the session id. Backend re-fetches the session, reads the
//      confirmed account ids, and appends one record per new account
//      to state.bankConnections[].
//   5. Disconnect: stripe.financialConnections.accounts.disconnect →
//      mark local record status='disconnected'.
// =========================================================================

// Get-or-create the per-workspace Stripe Customer that owns the FC
// account-holder relationship. This Customer represents the operator's
// business and is distinct from per-tenant Customers in
// state.stripeCustomers. Reused across all Bank Feed sessions so all
// connected accounts roll up to one Stripe-side owner.
async function _ensureOperatorCustomer(state, operatorEmail) {
  if (state.operatorStripeCustomerId) return state.operatorStripeCustomerId;
  const stripe = getStripe();
  const cust = await stripe.customers.create({
    email: operatorEmail || undefined,
    name: `SuitesForAll Operator (${WORKSPACE_ID})`,
    description: 'Owner Customer for Financial Connections (bank feed)',
    metadata: {
      workspaceId: WORKSPACE_ID,
      role: 'operator',
      source: 'suitesforall-bank-feed',
    },
  });
  await mutateWorkspaceState((s) => {
    s.operatorStripeCustomerId = cust.id;
  });
  logger.info(`[bank-feed] created operator customer ${cust.id} for ${operatorEmail || '(no email)'}`);
  return cust.id;
}

exports.connectBankAccount = onCall(
  {secrets: [STRIPE_SECRET_KEY], timeoutSeconds: 30},
  async (req) => {
    await requireEditor(req.auth);
    const stripe = getStripe();
    const state = await readWorkspaceState();
    const operatorEmail = (req.auth?.token?.email || '').toLowerCase();
    const customerId = await _ensureOperatorCustomer(state, operatorEmail);
    const session = await stripe.financialConnections.sessions.create({
      account_holder: { type: 'customer', customer: customerId },
      // Permissions:
      //   transactions  — required (this is the whole point of Phase 2+)
      //   balances      — useful to show operator the current balance
      //   ownership     — verifies account holder name; helps with matching
      //                   wires whose memo line drops the company name.
      permissions: ['transactions', 'balances', 'ownership'],
      filters: { countries: ['US'] },
    });
    logger.info(`[bank-feed] connectBankAccount: created FC session ${session.id} for operator ${operatorEmail}`);
    return {
      clientSecret: session.client_secret,
      sessionId: session.id,
    };
  }
);

exports.finalizeBankConnection = onCall(
  {secrets: [STRIPE_SECRET_KEY], timeoutSeconds: 30},
  async (req) => {
    await requireEditor(req.auth);
    const sessionId = req.data?.sessionId;
    if (!sessionId) {
      throw new HttpsError('invalid-argument', 'sessionId is required');
    }
    const stripe = getStripe();
    const session = await stripe.financialConnections.sessions.retrieve(sessionId, {
      expand: ['accounts'],
    });
    const accounts = session.accounts?.data || [];
    if (!accounts.length) {
      logger.warn(`[bank-feed] finalizeBankConnection: session ${sessionId} returned 0 accounts (operator likely cancelled)`);
      return { connected: 0, accounts: [] };
    }
    const operatorEmail = (req.auth?.token?.email || '').toLowerCase();
    const newConnections = [];
    const reactivatedAccounts = [];
    await mutateWorkspaceState((s) => {
      newConnections.length = 0;          // txn-retry safety
      reactivatedAccounts.length = 0;
      s.bankConnections = s.bankConnections || [];
      for (const acc of accounts) {
        // Dedup pass 1: same Stripe FC account id → reactivate.
        let existing = s.bankConnections.find(c => c.stripeFcAccountId === acc.id);
        // Dedup pass 2: re-connecting the same bank typically gets a
        // *new* FC account ID from Stripe (the old one was disconnected).
        // Match by institution + last4 against any disconnected record so
        // the operator's Reconnect flow replaces the ghost cleanly instead
        // of leaving a dead row + a fresh duplicate.
        // Entry 81: a record that went inactive at Stripe (needs relink) is
        // a ghost too — otherwise a fresh link pushes a duplicate connection
        // and the client starts a 365-day backfill under new txn ids.
        if (!existing) {
          const last4 = (acc.last4 || '').toLowerCase();
          const inst = (acc.institution_name || '').toLowerCase();
          if (last4 && inst) {
            existing = s.bankConnections.find(c =>
              (c.status === 'disconnected' || c.status === 'inactive' || c.needsRelink === true)
              && (c.accountLast4 || '').toLowerCase() === last4
              && (c.institutionName || '').toLowerCase() === inst
              && _bankSameAccountKind(c, acc)
            );
            if (existing) {
              // Replace ghost: keep its lastPolledAt watermark but swap in
              // the new FC account id so subsequent pulls/disconnects work.
              existing.stripeFcAccountId = acc.id;
              existing.id = 'bc_' + acc.id;
            }
          }
        }
        if (existing) {
          existing.status = acc.status || 'active';
          existing.permissions = acc.permissions || existing.permissions || [];
          existing.reconnectedAt = new Date().toISOString();
          delete existing.disconnectedAt;
          delete existing.needsRelink;
          delete existing.relinkRequiredSince;
          // Linked through our own session → held by our operator Customer:
          // not a shared connection any more (Disconnect must detach it).
          delete existing.sharedConnection;
          delete existing.dedupeAgainstFcId;
          delete existing.dedupeUntilUnix;
          existing.holderType = 'customer';
          reactivatedAccounts.push({ stripeFcAccountId: existing.stripeFcAccountId, displayName: existing.displayName || null });
          continue;
        }
        const conn = {
          id: 'bc_' + acc.id,
          stripeFcAccountId: acc.id,
          institutionName: acc.institution_name || 'Unknown bank',
          accountLast4: acc.last4 || '',
          accountCategory: acc.category || '',          // 'cash' | 'credit' | 'investment' | 'other'
          accountSubcategory: acc.subcategory || '',    // 'checking' | 'savings' | etc.
          displayName: acc.display_name
            || `${acc.institution_name || 'Bank'} ····${acc.last4 || '????'}`,
          permissions: acc.permissions || [],
          status: acc.status || 'active',
          connectedAt: new Date().toISOString(),
          connectedBy: operatorEmail,
          lastPolledAt: null,
        };
        s.bankConnections.push(conn);
        newConnections.push(conn);
      }
    });
    logger.info(`[bank-feed] finalizeBankConnection: linked ${newConnections.length} new account(s), reactivated ${accounts.length - newConnections.length} (session ${sessionId})`);
    // Trigger transaction refresh for every linked/reactivated account so
    // Stripe starts preparing transactions immediately. Without this the
    // first poll throws `financial_connections_no_successful_transaction_refresh`
    // and returns 0 transactions even when the account has months of history.
    // Refresh is async on Stripe's side (1-2 min); we don't await per-account
    // success — just kick it off so it's ready by next poll.
    for (const acc of accounts) {
      await _ensureTransactionRefresh(stripe, acc.id);
    }
    return {
      connected: newConnections.length,
      reactivated: accounts.length - newConnections.length,
      accounts: newConnections,
      reactivatedAccounts,
    };
  }
);

exports.disconnectBankAccount = onCall(
  {secrets: [STRIPE_SECRET_KEY], timeoutSeconds: 30},
  async (req) => {
    await requireEditor(req.auth);
    const fcAccountId = req.data?.stripeFcAccountId;
    if (!fcAccountId) {
      throw new HttpsError('invalid-argument', 'stripeFcAccountId is required');
    }
    const stripe = getStripe();
    let detached = false;
    let detachError = null;
    // Entry 82: a shared connection (adopted from another app on this Stripe
    // account) is only dropped locally — detaching it at Stripe would cut
    // the other app's bank feed too.
    const pre = await readWorkspaceState();
    const preConn = (pre.bankConnections || []).find(x => x.stripeFcAccountId === fcAccountId);
    let holderType = null;
    try {
      const a = await stripe.financialConnections.accounts.retrieve(fcAccountId);
      holderType = (a.account_holder && a.account_holder.type) || null;
    } catch (_) { /* fall back to the local flag */ }
    const shared = holderType ? holderType !== 'customer' : !!(preConn && preConn.sharedConnection);
    if (shared) {
      detachError = 'shared connection — kept at Stripe (used by another app)';
    } else try {
      await stripe.financialConnections.accounts.disconnect(fcAccountId);
      detached = true;
    } catch (e) {
      // If Stripe says it's already detached / 404, that's fine — we
      // still proceed to clean up our local state record. Surface the
      // error so the client can show a softer "already disconnected"
      // notice rather than failing hard.
      detachError = e.message || String(e);
      logger.warn(`[bank-feed] disconnectBankAccount: Stripe detach failed (${detachError}) — proceeding to local cleanup`);
    }
    let priorInstitution = null;
    let priorLast4 = null;
    await mutateWorkspaceState((s) => {
      if (!Array.isArray(s.bankConnections)) return;
      const c = s.bankConnections.find(x => x.stripeFcAccountId === fcAccountId);
      if (c) {
        priorInstitution = c.institutionName || null;
        priorLast4 = c.accountLast4 || null;
        c.status = 'disconnected';
        c.disconnectedAt = new Date().toISOString();
      }
    });
    // FIXES_LOG Entry 31 (post-mortem 2026-05-21 NUHS Suite 101): disconnect
    // happened silently — no audit trail to forensically reconstruct «who/
    // when». Operator (Tony) couldn't figure out why bank sync stopped 20
    // days ago. Audit-log every disconnect with actor + reason metadata.
    try {
      await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
        ts: admin.firestore.FieldValue.serverTimestamp(),
        actor: (req.auth?.token?.email || '').toLowerCase() || 'unknown',
        action: 'bank.disconnect',
        source: 'disconnectBankAccount',
        fcAccountId,
        institution: priorInstitution,
        last4: priorLast4,
        note: `Bank disconnected: ${priorInstitution || fcAccountId}${priorLast4 ? ' ····' + priorLast4 : ''}${detachError ? ` (Stripe detach error: ${detachError})` : ''}`,
      });
    } catch (auditErr) {
      logger.warn(`[bank-feed] disconnect audit write failed: ${auditErr.message}`);
    }
    return { detached, detachError };
  }
);

// Hard-delete a disconnected bank-connection record from state. Operator
// uses this to clean up "ghost" rows from cancelled connect flows or
// long-gone accounts. SAFETY: only deletes if status === 'disconnected' so
// an active feed can never be wiped by accident.
exports.removeBankConnection = onCall(
  {timeoutSeconds: 30},
  async (req) => {
    await requireEditor(req.auth);
    const fcAccountId = req.data?.stripeFcAccountId;
    if (!fcAccountId) {
      throw new HttpsError('invalid-argument', 'stripeFcAccountId is required');
    }
    let removed = false;
    let blockedActive = false;
    let removedInstitution = null;
    let removedLast4 = null;
    await mutateWorkspaceState((s) => {
      if (!Array.isArray(s.bankConnections)) return;
      const idx = s.bankConnections.findIndex(c => c.stripeFcAccountId === fcAccountId);
      if (idx < 0) return;
      if (s.bankConnections[idx].status !== 'disconnected') {
        blockedActive = true;
        return;
      }
      removedInstitution = s.bankConnections[idx].institutionName || null;
      removedLast4 = s.bankConnections[idx].accountLast4 || null;
      s.bankConnections.splice(idx, 1);
      removed = true;
    });
    if (blockedActive) {
      throw new HttpsError('failed-precondition',
        'Account is still active — disconnect it first, then remove.');
    }
    logger.info(`[bank-feed] removeBankConnection: deleted record ${fcAccountId} (removed=${removed})`);
    // FIXES_LOG Entry 31 — audit-log remove (parallel to disconnect). Без
    // этой записи cron-watchdog (ниже) увидит orphan-транзакции но не сможет
    // объяснить чем это вызвано — оператор/Drew/Ann ручками удалил запись.
    if (removed) {
      try {
        await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
          ts: admin.firestore.FieldValue.serverTimestamp(),
          actor: (req.auth?.token?.email || '').toLowerCase() || 'unknown',
          action: 'bank.remove',
          source: 'removeBankConnection',
          fcAccountId,
          institution: removedInstitution,
          last4: removedLast4,
          note: `Bank connection record removed: ${removedInstitution || fcAccountId}${removedLast4 ? ' ····' + removedLast4 : ''}. Cached transactions kept; bank sync will not resume until reconnected.`,
        });
      } catch (auditErr) {
        logger.warn(`[bank-feed] remove audit write failed: ${auditErr.message}`);
      }
    }
    return { removed };
  }
);

// Diagnostic: pull the live Stripe FC account state for a connection so the
// operator can see why transactions aren't arriving (permissions missing,
// refresh stuck, account inactive, etc.) without needing the Stripe Dashboard.
exports.diagnoseBankAccount = onCall(
  {secrets: [STRIPE_SECRET_KEY], timeoutSeconds: 30},
  async (req) => {
    await requireEditor(req.auth);
    const fcAccountId = req.data?.stripeFcAccountId;
    if (!fcAccountId) {
      throw new HttpsError('invalid-argument', 'stripeFcAccountId is required');
    }
    const stripe = getStripe();
    let acc = null;
    try {
      acc = await stripe.financialConnections.accounts.retrieve(fcAccountId);
    } catch (err) {
      throw new HttpsError('not-found', `Stripe could not retrieve ${fcAccountId}: ${err.message || err}`);
    }
    // Trigger a fresh refresh + capture its returned status.
    let refreshResult = null;
    try {
      refreshResult = await stripe.financialConnections.accounts.refresh(
        fcAccountId,
        { features: ['transactions'] }
      );
    } catch (err) {
      refreshResult = { error: err.message || String(err), code: err.code || null };
    }
    // Quick try at listing 1 transaction to see if list now works.
    let listSample = null;
    try {
      const page = await stripe.financialConnections.transactions.list({
        account: fcAccountId,
        limit: 5,
      });
      listSample = {
        ok: true,
        count: page.data.length,
        sample: page.data.slice(0, 2).map(t => ({
          id: t.id, amount: t.amount, description: t.description,
          transacted_at: t.transacted_at, status: t.status,
        })),
      };
    } catch (err) {
      listSample = { ok: false, error: err.message || String(err), code: err.code || null };
    }
    const summary = {
      id: acc.id,
      institution: acc.institution_name,
      last4: acc.last4,
      category: acc.category,
      subcategory: acc.subcategory,
      status: acc.status,
      permissions: acc.permissions || [],
      hasTransactionsPermission: (acc.permissions || []).includes('transactions'),
      transaction_refresh: acc.transaction_refresh || null,
      balance_refresh: acc.balance_refresh || null,
      ownership_refresh: acc.ownership_refresh || null,
      latestRefreshTrigger: refreshResult,
      listSample,
    };
    logger.info(`[bank-feed] diagnoseBankAccount ${fcAccountId}: perms=${summary.permissions.join(',')} txnRefresh=${JSON.stringify(summary.transaction_refresh)} listOk=${listSample.ok} listCount=${listSample.count || 0}`);
    return summary;
  }
);

// Reconcile state.bankConnections against Stripe's authoritative list of
// FC accounts attached to our operator Customer. Catches "ghost" accounts
// linked in Stripe but missing from our state (e.g. from earlier sessions
// that landed at Stripe but failed to round-trip into our state) and
// surfaces real-time status changes (Stripe can mark an account inactive
// without us calling disconnect).
exports.syncBankConnections = onCall(
  {secrets: [STRIPE_SECRET_KEY], timeoutSeconds: 30},
  async (req) => {
    await requireEditor(req.auth);
    const stripe = getStripe();
    const state = await readWorkspaceState();
    const customerId = state.operatorStripeCustomerId;
    if (!customerId) {
      // Nothing to sync — operator has never opened the FC widget.
      return { added: 0, updated: 0, total: 0, accounts: [] };
    }
    // Page through every FC account attached to this customer.
    const stripeAccounts = [];
    let startingAfter = undefined;
    for (;;) {
      const page = await stripe.financialConnections.accounts.list({
        account_holder: { customer: customerId },
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      });
      stripeAccounts.push(...page.data);
      if (!page.has_more) break;
      startingAfter = page.data[page.data.length - 1].id;
    }
    let added = 0, updated = 0;
    let relinkConns = [], skippedDuplicates = [];
    const operatorEmail = (req.auth?.token?.email || '').toLowerCase();
    const nowIso = new Date().toISOString();
    await mutateWorkspaceState((s) => {
      added = 0; updated = 0; relinkConns = []; skippedDuplicates = [];   // txn-retry safety
      s.bankConnections = s.bankConnections || [];
      for (const acc of stripeAccounts) {
        const existing = s.bankConnections.find(c => c.stripeFcAccountId === acc.id);
        if (existing) {
          // Refresh mutable fields. Stripe is authoritative for status,
          // permissions, and last4/institution (rarely change but possible
          // after a re-auth / institution rename).
          if (existing.status !== (acc.status || existing.status)) updated++;
          // Entry 81: status + needs-relink flag + catch-up anchor.
          if (acc.status) {
            if (_applyBankAcctStatus(existing, _bankAcctHealthFromStripe(acc), nowIso)) relinkConns.push({ ...existing });
          } else {
            existing.status = existing.status || 'active';
          }
          existing.permissions = acc.permissions || existing.permissions || [];
          existing.institutionName = acc.institution_name || existing.institutionName;
          existing.accountLast4 = acc.last4 || existing.accountLast4;
          existing.accountCategory = acc.category || existing.accountCategory;
          existing.accountSubcategory = acc.subcategory || existing.accountSubcategory;
          existing.lastSyncedAt = new Date().toISOString();
          continue;
        }
        // Entry 81: a second Stripe object for a bank account we already
        // track (same institution + last4, record not disconnected) is an
        // older/newer link of the SAME account — e.g. fca_1TSrMQ… for Capital
        // One ····5709, whose 515 duplicate transactions Entry 30 deleted.
        // Re-adding it would start a 365-day backfill under new txn ids.
        if (s.bankConnections.some(c => Array.isArray(c.supersededFcIds) && c.supersededFcIds.includes(acc.id))) {
          skippedDuplicates.push({ id: acc.id, status: acc.status || null, duplicateOf: 'superseded' });
          continue;
        }
        const dupLast4 = (acc.last4 || '').toLowerCase();
        const dupInst = (acc.institution_name || '').toLowerCase();
        const tracked = dupLast4 && dupInst && s.bankConnections.find(c =>
          c.status !== 'disconnected'
          && (c.accountLast4 || '').toLowerCase() === dupLast4
          && (c.institutionName || '').toLowerCase() === dupInst
          && _bankSameAccountKind(c, acc));
        if (tracked) {
          skippedDuplicates.push({ id: acc.id, status: acc.status || null, duplicateOf: tracked.stripeFcAccountId });
          continue;
        }
        s.bankConnections.push({
          id: 'bc_' + acc.id,
          stripeFcAccountId: acc.id,
          institutionName: acc.institution_name || 'Unknown bank',
          accountLast4: acc.last4 || '',
          accountCategory: acc.category || '',
          accountSubcategory: acc.subcategory || '',
          displayName: acc.display_name
            || `${acc.institution_name || 'Bank'} ····${acc.last4 || '????'}`,
          permissions: acc.permissions || [],
          status: acc.status || 'active',
          connectedAt: new Date().toISOString(),
          connectedBy: operatorEmail,
          lastPolledAt: null,
          lastSyncedAt: new Date().toISOString(),
          syncedFromStripe: true,  // marks records reconciled (not freshly OAuthed)
        });
        added++;
      }
    });
    for (const c of relinkConns) await _auditBankRelinkRequired(c, 'syncBankConnections');
    logger.info(`[bank-feed] syncBankConnections: customer=${customerId} stripe=${stripeAccounts.length} added=${added} updated=${updated} relink=${relinkConns.length} skippedDup=${skippedDuplicates.map(d => d.id).join(',') || 0}`);
    return {
      added,
      updated,
      skippedDuplicates,
      total: stripeAccounts.length,
      accounts: stripeAccounts.map(a => ({
        id: a.id, last4: a.last4, status: a.status, institution: a.institution_name,
      })),
    };
  }
);

// Entry 84 (2026-10-01): attach an invoice created by hand in the Stripe
// Dashboard (no SuitesForAll metadata) to a unit, so the app shows it and
// the invoice.paid webhook records it. Without this it is invisible to
// listStripeInvoices and dead-lettered as 'not-ours-source' when paid.
// Live case: Suite 360's deposit ZAR5KJDC-0001 ($500, Alexander Hardman),
// sent manually because the app wrongly showed the deposit as paid
// (Entry 83). Root admin only; refuses anything that is not clearly the
// unit's tenant's own open invoice.
exports.attachStripeInvoiceToUnit = onCall(
  {secrets: [STRIPE_SECRET_KEY], timeoutSeconds: 60},
  async (req) => {
    const {email} = await requireEditor(req.auth);
    if (!await _isRootAdmin(email)) {
      throw new HttpsError('permission-denied', 'Root admin only');
    }
    const d = req.data || {};
    const buildingId = String(d.buildingId || ''), floorId = String(d.floorId || ''), unitId = String(d.unitId || '');
    const purpose = String(d.purpose || '');
    const ym = d.ym ? String(d.ym) : null;
    if (!buildingId || !floorId || !unitId) throw new HttpsError('invalid-argument', 'buildingId, floorId, unitId required');
    if (purpose !== 'deposit' && purpose !== 'rent') throw new HttpsError('invalid-argument', 'purpose must be deposit or rent');
    if (purpose === 'rent' && !/^\d{4}-\d{2}$/.test(ym || '')) throw new HttpsError('invalid-argument', 'rent needs ym (YYYY-MM)');
    const stripe = getStripe();
    let inv;
    if (d.invoiceId) {
      inv = await stripe.invoices.retrieve(String(d.invoiceId));
    } else {
      const num = String(d.invoiceNumber || '').replace(/["\\]/g, '');
      if (!num) throw new HttpsError('invalid-argument', 'invoiceId or invoiceNumber required');
      const r = await stripe.invoices.search({ query: `number:"${num}"`, limit: 2 });
      if (r.data.length !== 1) throw new HttpsError('not-found', `${r.data.length} invoices with number ${num}`);
      inv = r.data[0];
    }
    if (inv.status !== 'open' && inv.status !== 'draft') {
      throw new HttpsError('failed-precondition', `${inv.number || inv.id} is ${inv.status} — only an open/draft invoice can be attached (a paid one will not fire the webhook again; record it manually)`);
    }
    const meta = inv.metadata || {};
    if (meta.source && meta.source !== 'suitesforall' && meta.source !== 'auto') {
      throw new HttpsError('failed-precondition', `${inv.number} belongs to another app (source=${meta.source})`);
    }
    if (meta.unitId && (meta.unitId !== unitId || (meta.buildingId && meta.buildingId !== buildingId))) {
      throw new HttpsError('failed-precondition', `${inv.number} is already attached to ${meta.buildingId}/${meta.unitId}`);
    }
    const state = await readWorkspaceState();
    const found = findUnit(state, {buildingId, floorId, unitId});
    if (!found) throw new HttpsError('not-found', `Unit ${buildingId}/${unitId} not found`);
    const u = found.unit;
    const tenantEmail = String(u.email || '').toLowerCase().trim();
    const customerId = typeof inv.customer === 'string' ? inv.customer : (inv.customer && inv.customer.id);
    if (!customerId) throw new HttpsError('failed-precondition', 'Invoice has no customer');
    const cust = await stripe.customers.retrieve(customerId);
    const custEmail = String((cust && cust.email) || inv.customer_email || '').toLowerCase().trim();
    if (!tenantEmail || custEmail !== tenantEmail) {
      throw new HttpsError('failed-precondition', `Invoice customer email "${custEmail}" is not the unit's tenant email "${tenantEmail}"`);
    }
    const custWs = cust.metadata && cust.metadata.workspaceId;
    if (custWs && custWs !== WORKSPACE_ID) {
      throw new HttpsError('failed-precondition', `Customer ${customerId} belongs to workspace ${custWs}`);
    }
    if (purpose === 'deposit' && +u.deposit > 0 && Math.round(+u.deposit * 100) !== inv.amount_due) {
      throw new HttpsError('failed-precondition', `Invoice amount $${inv.amount_due / 100} ≠ unit deposit $${u.deposit}`);
    }
    const nowIso = new Date().toISOString();
    await stripe.invoices.update(inv.id, {
      metadata: {
        ...meta,
        workspaceId: WORKSPACE_ID, source: 'suitesforall',
        buildingId, floorId, unitId, suite: unitId, purpose,
        ...(ym ? { ym, billingMonth: ym } : {}),
        attachedBy: email || 'admin', attachedAt: nowIso,
      },
    });
    if (!custWs) {
      await stripe.customers.update(customerId, {
        metadata: { ...(cust.metadata || {}), workspaceId: WORKSPACE_ID, unitId, buildingId,
          ...((cust.metadata && cust.metadata.source) ? {} : { source: 'suitesforall' }) },
      });
    }
    if (purpose === 'deposit') {
      await mutateWorkspaceState((s) => {
        const f = findUnit(s, {buildingId, floorId, unitId});
        if (!f) return;
        const uu = f.unit;
        uu.stripe = uu.stripe || {};
        const prev = uu.stripe.depositInvoice || {};
        uu.stripe.depositInvoice = {
          ...prev,
          invoiceId: inv.id, number: inv.number || null, amount: inv.amount_due / 100,
          status: 'open', hostedInvoiceUrl: inv.hosted_invoice_url || null, attachedAt: nowIso,
        };
        delete uu.stripe.depositInvoice.paidAt;
      });
    }
    try {
      await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
        ts: admin.firestore.FieldValue.serverTimestamp(),
        actor: email || 'unknown', action: 'stripe.invoice.attached', source: 'attachStripeInvoiceToUnit',
        invoiceId: inv.id, invoiceNumber: inv.number || null, customerId, unitId, buildingId, floorId, purpose, ym,
        amount: inv.amount_due / 100, customerTagged: !custWs,
        note: `Hand-made Stripe invoice ${inv.number || inv.id} ($${inv.amount_due / 100}) attached to ${buildingId}/${unitId} as ${purpose}${ym ? ' ' + ym : ''}`,
      });
    } catch (e) { logger.warn(`[attach-invoice] audit failed: ${e.message}`); }
    return { invoiceId: inv.id, number: inv.number, customerId, amount: inv.amount_due / 100, status: inv.status, customerTagged: !custWs };
  }
);

// Entry 82 (2026-10-01): point an existing connection record at an FC
// account that ANOTHER app on this Stripe account already linked for the
// same bank account. Capital One keeps one active consent per login: kiwi's
// link of ····5709 (2026-09-19) revoked SuitesForAll's, and a relink here
// would revoke kiwi's in turn. One shared FC account serves both apps.
// Keeps the record's watermark/anchor so the gap is pulled; the overlap with
// history stored under the old account is de-duplicated on ingestion
// (_pullTransactionsForAccount `dedupe`). Root admin only.
exports.adoptBankFcAccount = onCall(
  {secrets: [STRIPE_SECRET_KEY], timeoutSeconds: 120, memory: '512MiB'},
  async (req) => {
    const {email} = await requireEditor(req.auth);
    if (!await _isRootAdmin(email)) {
      throw new HttpsError('permission-denied', 'Root admin only');
    }
    const fromId = String(req.data?.fromFcAccountId || '');
    const toId = String(req.data?.toFcAccountId || '');
    if (!/^fca_/.test(fromId) || !/^fca_/.test(toId)) {
      throw new HttpsError('invalid-argument', 'fromFcAccountId and toFcAccountId (fca_ ids) are required');
    }
    const stripe = getStripe();
    let acc;
    try {
      acc = await stripe.financialConnections.accounts.retrieve(toId);
    } catch (e) {
      throw new HttpsError('not-found', `Stripe could not retrieve ${toId}: ${e.message || e}`);
    }
    if (acc.status !== 'active') {
      throw new HttpsError('failed-precondition', `${toId} is ${acc.status} at Stripe — only an active account can be adopted`);
    }
    if (!(acc.permissions || []).includes('transactions')) {
      throw new HttpsError('failed-precondition', `${toId} has no "transactions" permission`);
    }
    const state = await readWorkspaceState();
    const conns = state.bankConnections || [];
    // Resume: a shared record the operator disconnected locally comes back
    // as-is (its watermark covers the pause) — no new link needed.
    const existingTo = conns.find(x => x.stripeFcAccountId === toId);
    if (existingTo) {
      if (existingTo.status !== 'disconnected' || !existingTo.sharedConnection) {
        throw new HttpsError('already-exists', `${toId} is already a connection here`);
      }
      let resumed = false;
      await mutateWorkspaceState((s) => {
        resumed = false;
        const c = (s.bankConnections || []).find(x => x.stripeFcAccountId === toId);
        if (!c || c.status !== 'disconnected') return;
        c.status = 'active';
        delete c.disconnectedAt;
        c.resumedAt = new Date().toISOString();
        resumed = true;
      });
      return { adopted: false, resumed, toFcAccountId: toId };
    }
    if (fromId === toId) throw new HttpsError('invalid-argument', 'fromFcAccountId and toFcAccountId must differ');
    const c0 = conns.find(x => x.stripeFcAccountId === fromId);
    if (!c0) throw new HttpsError('not-found', `No bank connection record for ${fromId}`);
    const sameBank = (acc.institution_name || '').toLowerCase() === (c0.institutionName || '').toLowerCase()
      && (acc.last4 || '') === (c0.accountLast4 || '')
      && _bankSameAccountKind(c0, acc);
    if (!sameBank) {
      throw new HttpsError('failed-precondition',
        `${toId} (${acc.institution_name} ····${acc.last4} ${acc.subcategory || ''}) is not the same bank account as ${fromId} (${c0.institutionName} ····${c0.accountLast4} ${c0.accountSubcategory || ''})`);
    }
    // Dedupe horizon = newest txn already stored under the old account.
    const oldSnap = await db.collection(`workspaces/${WORKSPACE_ID}/bankTransactions`)
      .where('accountId', '==', fromId).get();
    let newest = 0;
    oldSnap.forEach((d) => { const ts = +(d.data() || {}).transactedAt || 0; if (ts > newest) newest = ts; });
    const nowIso = new Date().toISOString();
    let adopted = false;
    await mutateWorkspaceState((s) => {
      adopted = false;   // txn-retry safety
      const list = s.bankConnections || [];
      const c = list.find(x => x.stripeFcAccountId === fromId);
      if (!c || list.some(x => x.stripeFcAccountId === toId)) return;
      c.stripeFcAccountId = toId;
      c.id = 'bc_' + toId;
      c.status = 'active';
      delete c.needsRelink;
      delete c.relinkRequiredSince;
      delete c.disconnectedAt;
      c.permissions = acc.permissions || c.permissions || [];
      c.sharedConnection = true;
      c.holderType = (acc.account_holder && acc.account_holder.type) || null;
      c.adoptedFromFcId = fromId;
      c.adoptedAt = nowIso;
      c.adoptedBy = email || null;
      // The replaced object stays at Stripe under our Customer —
      // syncBankConnections must never re-add it (it would demand a relink
      // that knocks the other app's feed out).
      c.supersededFcIds = [...new Set([...(c.supersededFcIds || []), fromId])];
      if (newest > 0) {
        c.dedupeAgainstFcId = fromId;
        c.dedupeUntilUnix = newest;
        c.adoptedHorizonUnix = newest;   // permanent: auto-apply guard
        if (!(+c.freshThroughUnix > 0)) c.freshThroughUnix = newest;
      }
      adopted = true;
    });
    if (!adopted) throw new HttpsError('aborted', 'Connections changed while adopting — retry');
    try {
      await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
        ts: admin.firestore.FieldValue.serverTimestamp(),
        actor: email || 'unknown',
        action: 'bank.connection.adopted',
        source: 'adoptBankFcAccount',
        fromFcAccountId: fromId,
        toFcAccountId: toId,
        holderType: (acc.account_holder && acc.account_holder.type) || null,
        oldNewestTxnUnix: newest || null,
        oldTxnDocs: oldSnap.size,
        note: `Bank connection ${c0.institutionName || ''} ····${c0.accountLast4 || ''} now reads shared FC account ${toId} (was ${fromId}); overlap up to ${newest ? new Date(newest * 1000).toISOString().slice(0, 10) : 'n/a'} de-duplicated on ingestion.`,
      });
    } catch (e) {
      logger.warn(`[bank-feed] adopt audit write failed: ${e.message}`);
    }
    logger.info(`[bank-feed] adoptBankFcAccount ${fromId} → ${toId} by ${email}; old docs=${oldSnap.size} newest=${newest}`);
    return { adopted: true, fromFcAccountId: fromId, toFcAccountId: toId, dedupeUntilUnix: newest || null, oldTxnDocs: oldSnap.size };
  }
);

// =========================================================================
// ===== Bank Feed Phase 2 — transaction polling ===========================
// Cron + on-demand puller for incoming bank transactions (rent payments,
// wire deposits, ACH credits) from connected Stripe Financial Connections
// accounts. Storage: /workspaces/{wsId}/bankTransactions/{txnId}.
//
// First connect: backfill 365 days. Subsequent polls: incremental from
// the account's lastPolledAt watermark.
//
// Per-account polling cadence is configurable via
// bankConnections[].pollIntervalHours (1, 6, 24, 168, or 0=manual-only).
// Default 24. The bankFeedScheduledPoll cron runs hourly and only polls
// accounts whose last poll is older than their interval.
// =========================================================================

const BANK_FEED_BACKFILL_DAYS = 365;
// Safety-margin watermark для incremental polls (FIXES_LOG Entry 32, Tony 2026-05-28).
// Stripe FC публикует транзакции с реальной датой `transacted_at`, которая
// может быть в прошлом относительно момента публикации — банк settle-ит
// позже, Stripe получает с задержкой. Если использовать `lastPolledAt` как
// `since`-фильтр напрямую, поздно опубликованные транзакции проваливаются
// в окно между опросами и теряются навсегда (баг «10 days behind» для
// Capital One: cron каждый час видит 0 new, а в Stripe есть свежие txn-ы).
// Поэтому каждый incremental poll смотрит на 14 дней НАЗАД от lastPolledAt
// — типичный publishing-lag у банков ≤7 дней, 14d даёт запас. Дубли
// безопасны: `bankTransactions` ключуется по Stripe txn-id с merge:true,
// а operator-match decisions защищены отдельным guard'ом в
// `_pullTransactionsForAccount` (см. preserveMatchDecision).
const BANK_FEED_WATERMARK_SAFETY_DAYS = 14;

// Stripe-side health of an FC account (FIXES_LOG Entry 81, 2026-10-01).
// Incident: Capital One ····5709 (fca_1Tblc…) went `inactive` at Stripe on
// 2026-09-19 (bank sign-in expired / access revoked). refresh() then throws
// `financial_connections_account_inactive`, but list() keeps returning the
// old cache — so every poll "succeeded" with 0 new, lastPolledAt advanced
// daily, the record stayed `active`, and the only symptom was the generic
// «Bank sync is N days behind» banner. Worse: the incremental window
// (lastPolledAt − 14d) slid past the last real data, so the outage gap
// would have been skipped after recovery.
//
// `freshThroughUnix` = transaction_refresh.last_attempted_at of the last
// SUCCEEDED refresh seen when we listed — Stripe's cache is complete up to
// roughly that moment. Unlike lastPolledAt it never advances on a poll that
// read a stale cache (refresh failed / pending / account inactive).
function _bankAcctHealthFromStripe(acc) {
  const tr = (acc && acc.transaction_refresh) || null;
  const attempted = +(tr && tr.last_attempted_at) || null;
  return {
    accountStatus: (acc && acc.status) || null,
    refreshStatus: (tr && tr.status) || null,
    refreshAttemptedAt: attempted,
    freshThroughUnix: (tr && tr.status === 'succeeded' && attempted) ? attempted : null,
  };
}

// institution + last4 is the "same bank account" key; when both sides know
// the category/subcategory they must agree too (a checking and a savings
// account at one bank can share last4).
function _bankSameAccountKind(c, acc) {
  const eq = (x, y) => !x || !y || String(x).toLowerCase() === String(y).toLowerCase();
  return eq(c.accountCategory, acc.category) && eq(c.accountSubcategory, acc.subcategory);
}

// Polling targets: local 'active' plus Stripe-mirrored 'inactive' (the poll
// keeps retrieving it so a relink done in the Stripe Dashboard is picked up
// automatically). 'disconnected' is terminal — only a new link revives it.
function _bankConnPollable(c) {
  return !!(c && c.stripeFcAccountId && (c.status === 'active' || c.status === 'inactive'));
}

// Apply the Stripe account status to a state.bankConnections[] record.
// Returns true when the record has just transitioned into needs-relink
// (caller writes the one-shot audit alert). Must run inside mutateWorkspaceState.
function _applyBankAcctStatus(c, {accountStatus, refreshAttemptedAt}, nowIso) {
  if (!accountStatus) return false;
  // An operator Disconnect is terminal locally — a Stripe snapshot (stale
  // retrieve racing the disconnect, or a failed detach) never revives it;
  // only finalizeBankConnection (a new link) does.
  if (c.status === 'disconnected' && accountStatus !== 'disconnected') return false;
  c.status = accountStatus;
  if (accountStatus !== 'inactive') {
    delete c.needsRelink;
    delete c.relinkRequiredSince;
    return false;
  }
  // Anchor the catch-up window at the last moment Stripe could still have
  // been fresh, so the first poll after the relink re-reads the whole gap.
  if (!(+c.freshThroughUnix > 0)) {
    const polled = c.lastPolledAt ? Math.floor(new Date(c.lastPolledAt).getTime() / 1000) : 0;
    const anchors = [polled, +refreshAttemptedAt || 0].filter(x => Number.isFinite(x) && x > 0);
    if (anchors.length) c.freshThroughUnix = Math.min(...anchors);
  }
  const became = !c.needsRelink;
  c.needsRelink = true;
  if (became) c.relinkRequiredSince = nowIso;
  return became;
}

async function _auditBankRelinkRequired(c, source) {
  const label = `${c.institutionName || 'Bank'}${c.accountLast4 ? ' ····' + c.accountLast4 : ''}`;
  try {
    await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
      ts: admin.firestore.FieldValue.serverTimestamp(),
      actor: 'system-watchdog',
      action: 'bank.sync.relink_required',
      source,
      severity: 'critical',
      stripeFcAccountId: c.stripeFcAccountId,
      note: `Stripe reports ${label} (${c.stripeFcAccountId}) as inactive — the bank connection expired or access was revoked, so no new transactions can be pulled. Fix: Stripe Dashboard → Financial Connections → Accounts → ⋯ → Request relink (keeps the same account id), then Refresh now in Settings.`,
    });
  } catch (e) {
    logger.warn(`[bank-feed] relink audit write failed: ${e.message}`);
  }
}

// Entry 82: dedupe spec for an adopted shared connection (see adoptBankFcAccount).
function _bankDedupeOf(c) {
  return (c && c.dedupeAgainstFcId && +c.dedupeUntilUnix > 0)
    ? { fcId: c.dedupeAgainstFcId, untilUnix: +c.dedupeUntilUnix } : null;
}

// Entry 82: two FC objects for the same bank account date the SAME movement
// differently — kiwi's cached Stripe data (2026-09-25) has fca_1TYXTX… at
// 00:00Z and fca_1UIeYE… at 12:00Z: 117/117 lines align on amount + UTC
// calendar day, 0/117 on raw seconds. So identity across objects is
// (amount, UTC day), as a multiset.
function _utcDay(ts) { return Math.floor((+ts || 0) / 86400); }

// Index of txns stored under a previous FC object: amount → [{id, day, status}].
async function _loadPrevAccountTxnIndex(prevFcId, fromUnix) {
  const idx = new Map();
  const snap = await db.collection(`workspaces/${WORKSPACE_ID}/bankTransactions`)
    .where('accountId', '==', prevFcId).get();
  snap.forEach((d) => {
    const x = d.data() || {};
    if (x.status === 'void') return;
    const ts = +x.transactedAt || 0;
    if (fromUnix && _utcDay(ts) < _utcDay(fromUnix) - 1) return;
    const k = String(x.amount);
    if (!idx.has(k)) idx.set(k, []);
    idx.get(k).push({ id: d.id, day: _utcDay(ts), status: x.status || null });
  });
  return idx;
}

// Remove + return a stored entry with this amount on exactly this UTC day.
function _prevIdxTakeSameDay(idx, amount, day) {
  const arr = idx && idx.get(String(amount));
  const i = arr ? arr.findIndex(e => e.day === day) : -1;
  return i >= 0 ? arr.splice(i, 1)[0] : null;
}

// Is there a stored entry with this amount within ±tol UTC days (not consumed)?
function _prevIdxNear(idx, amount, day, tol) {
  const arr = idx && idx.get(String(amount));
  return !!(arr && arr.some(e => Math.abs(e.day - day) <= tol));
}

// Incremental window lower bound. Anchors at min(lastPolledAt, freshThroughUnix)
// so a stretch of stale-cache polls cannot slide the window past the last
// real data (Entry 81). Falls back to the 365-day backfill when the watermark
// is missing or unparsable.
function _bankFeedSinceUnix(c, nowMs, forceBackfill) {
  const backfill = Math.floor(nowMs / 1000) - (BANK_FEED_BACKFILL_DAYS * 86400);
  if (forceBackfill || !c.backfillCompleted || !c.lastPolledAt) return backfill;
  const polled = Math.floor(new Date(c.lastPolledAt).getTime() / 1000);
  if (!Number.isFinite(polled)) return backfill;
  const fresh = +c.freshThroughUnix > 0 ? +c.freshThroughUnix : polled;
  return Math.max(backfill, Math.min(polled, fresh) - (BANK_FEED_WATERMARK_SAFETY_DAYS * 86400));
}

// Stripe FC requires an explicit transaction-feature refresh before
// `transactions.list` will return data on a freshly-connected account.
// Without it, `list` throws `financial_connections_no_successful_transaction_refresh`.
// Calling refresh is idempotent — Stripe coalesces concurrent requests.
async function _ensureTransactionRefresh(stripe, fcAccountId) {
  try {
    const r = await stripe.financialConnections.accounts.refresh(
      fcAccountId,
      { features: ['transactions'] }
    );
    logger.info(`[bank-feed] triggered transaction refresh ${fcAccountId}: status=${r?.transaction_refresh?.status || 'unknown'}`);
    return { ok: true, status: r?.transaction_refresh?.status || null };
  } catch (err) {
    logger.warn(`[bank-feed] transaction refresh ${fcAccountId} failed: ${err?.code || ''} ${err?.message || err}`);
    return { ok: false, error: err?.message || String(err), code: err?.code || null };
  }
}

// Proactive refresh helper (Tony 2026-05-27).
//
// Background: Stripe FC `transactions.list` returns ONLY what Stripe has
// already cached locally — it does NOT proactively pull fresh data from
// the bank. Without a periodic `accounts.refresh({features:['transactions']})`
// call, `list` keeps returning 0 new rows even though the cron is running
// hourly. The "9 days behind" symptom Tony saw on 2026-05-27 was exactly
// this — sync looked alive (lastPolledAt was fresh, 0 new) but no fresh
// data was being pulled because nothing was triggering refresh after the
// initial connect.
//
// This function:
//   1. Retrieves the account to inspect `transaction_refresh` state.
//   2. Decides whether a fresh refresh is needed (status/cooldown-aware).
//   3. Optionally waits for the refresh to complete (manual-trigger path
//      so the UI's "Refresh now" returns fresh data on first try; cron
//      skips waiting and lets the next tick pick up the fresh data).
//
// Returns:
//   {
//     triggered: bool,     // did we call refresh()
//     status: string|null, // final transaction_refresh.status seen
//     cooldownUntil: number|null,  // unix sec, only when in cooldown
//     waitedMs: number,    // ms spent polling for completion
//     ...health,           // Entry 81: accountStatus, refreshStatus,
//                          // refreshAttemptedAt, freshThroughUnix
//   }
// An account that is not `active` at Stripe returns immediately with its
// accountStatus — refresh() is refused on inactive accounts and list() would
// only replay the stale cache.
async function _ensureFreshTransactions(stripe, fcAccountId, opts = {}) {
  const waitForCompletion = opts.waitForCompletion === true;
  const MAX_WAIT_MS = 60 * 1000;           // 60s — generous; Stripe usually 5-30s
  const POLL_INTERVAL_MS = 2 * 1000;
  const startMs = Date.now();
  // Step 1: retrieve current state.
  let acc;
  try {
    acc = await stripe.financialConnections.accounts.retrieve(fcAccountId);
  } catch (err) {
    logger.warn(`[bank-feed] retrieve ${fcAccountId} for refresh-check failed: ${err?.message || err}`);
    return { triggered: false, status: null, cooldownUntil: null, waitedMs: 0, ..._bankAcctHealthFromStripe(null) };
  }
  const tr = acc.transaction_refresh || null;
  const nowUnix = Math.floor(Date.now() / 1000);
  // Health as of BEFORE we trigger anything: the cache list() reads next is
  // at least this fresh (Entry 81).
  const pre = _bankAcctHealthFromStripe(acc);
  if (acc.status && acc.status !== 'active') {
    logger.warn(`[bank-feed] refresh ${fcAccountId}: account is ${acc.status} at Stripe (refresh ${pre.refreshStatus || 'n/a'} @ ${pre.refreshAttemptedAt || 'n/a'}) — relink required, skipping`);
    return { triggered: false, status: pre.refreshStatus, cooldownUntil: null, waitedMs: 0, ...pre };
  }
  // Step 2: already pending — Stripe is working on it, don't re-trigger.
  if (tr?.status === 'pending') {
    if (!waitForCompletion) {
      logger.info(`[bank-feed] refresh ${fcAccountId}: already pending, skipping wait (cron path)`);
      return { triggered: false, status: 'pending', cooldownUntil: null, waitedMs: 0, ...pre };
    }
    // Wait for completion.
    while (Date.now() - startMs < MAX_WAIT_MS) {
      await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
      try {
        acc = await stripe.financialConnections.accounts.retrieve(fcAccountId);
        if (acc.transaction_refresh?.status !== 'pending') break;
      } catch {}
    }
    return {
      triggered: false,
      status: acc.transaction_refresh?.status || 'pending',
      cooldownUntil: null,
      waitedMs: Date.now() - startMs,
      ..._bankAcctHealthFromStripe(acc),
    };
  }
  // Step 3: in cooldown — Stripe will reject a refresh call. Use whatever
  // is cached and bail. Next cron tick after cooldown expires will refresh.
  if (tr?.status === 'succeeded' && tr.next_refresh_available_at && tr.next_refresh_available_at > nowUnix) {
    logger.info(`[bank-feed] refresh ${fcAccountId}: in cooldown until ${tr.next_refresh_available_at} (${tr.next_refresh_available_at - nowUnix}s remaining)`);
    return { triggered: false, status: 'cooldown', cooldownUntil: tr.next_refresh_available_at, waitedMs: 0, ...pre };
  }
  // Step 4: trigger refresh (status was null, succeeded+available, or failed).
  const r = await _ensureTransactionRefresh(stripe, fcAccountId);
  if (!r.ok) {
    // Account went inactive between retrieve and refresh.
    const accountStatus = r.code === 'financial_connections_account_inactive' ? 'inactive' : pre.accountStatus;
    return { triggered: false, status: null, cooldownUntil: null, waitedMs: Date.now() - startMs, ...pre, accountStatus };
  }
  if (!waitForCompletion) {
    logger.info(`[bank-feed] refresh ${fcAccountId}: triggered (cron path, not waiting)`);
    return { triggered: true, status: r.status, cooldownUntil: null, waitedMs: 0, ...pre };
  }
  // Wait for completion (manual path).
  let finalStatus = r.status;
  let latest = null;
  while (Date.now() - startMs < MAX_WAIT_MS) {
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
    try {
      const a = await stripe.financialConnections.accounts.retrieve(fcAccountId);
      latest = a;
      finalStatus = a.transaction_refresh?.status || finalStatus;
      if (finalStatus && finalStatus !== 'pending') break;
    } catch {}
  }
  logger.info(`[bank-feed] refresh ${fcAccountId}: completed waited=${Date.now() - startMs}ms final=${finalStatus}`);
  const post = latest ? _bankAcctHealthFromStripe(latest) : pre;
  return {
    triggered: true, status: finalStatus, cooldownUntil: null, waitedMs: Date.now() - startMs,
    ...post,
    // A refresh that failed or is still pending leaves the cache as fresh as
    // the previous success — never fresher.
    freshThroughUnix: post.freshThroughUnix || pre.freshThroughUnix,
  };
}

// Pull every transaction Stripe FC has for an account since `sinceUnix`
// (or all-time if sinceUnix is null). Returns the count actually written
// to Firestore (excluding dedup hits). When `state` is supplied, the
// matcher runs inline against each new credit transaction.
//
// opts.manual=true → proactively refresh AND wait for completion before list
// (UI path, operator is watching the spinner).
// opts.manual=false → proactively refresh (cooldown-aware) but don't wait;
// list returns whatever's cached now, next cron tick picks up the fresh data.
async function _pullTransactionsForAccount({stripe, fcAccountId, sinceUnix, state, manual, dedupe}) {
  const col = db.collection(`workspaces/${WORKSPACE_ID}/bankTransactions`);
  let written = 0, skipped = 0, scanned = 0, suggested = 0, dedupSkipped = 0;
  let startingAfter = undefined;
  let refreshTriggered = false;
  // Proactive refresh — без этого Stripe FC будет вечно отдавать кэш
  // и list() возвращать 0 new даже когда в банке появились новые транзакции
  // (баг «9 days behind» 2026-05-27).
  const proactive = await _ensureFreshTransactions(stripe, fcAccountId, {
    waitForCompletion: manual === true,
  });
  if (proactive.triggered) refreshTriggered = true;
  const health = {
    accountStatus: proactive.accountStatus || null,
    refreshStatus: proactive.refreshStatus || null,
    refreshAttemptedAt: proactive.refreshAttemptedAt || null,
    freshThroughUnix: proactive.freshThroughUnix || null,
  };
  // Entry 81: not active at Stripe → no refresh is possible. 'inactive' still
  // lists Stripe's cache (it may hold deposits from the last succeeded
  // refresh that were never listed) — _markAccountPolled keeps the watermark
  // frozen either way. Anything else (disconnected) stops here.
  const notice = (health.accountStatus && health.accountStatus !== 'active')
    ? `Stripe reports this account as ${health.accountStatus} — the bank connection must be re-linked before new transactions can arrive.`
    : undefined;
  if (health.accountStatus && health.accountStatus !== 'active' && health.accountStatus !== 'inactive') {
    return { scanned, written, skipped, suggested, ...health, notice };
  }
  // Entry 82: an adopted shared connection is a different Stripe object for
  // the same bank account — its txn ids differ from the ones already stored
  // under the previous account. Up to the old account's newest stored date,
  // a new txn with the SAME amount and the SAME transacted_at as a stored one
  // is that same bank movement: skip it. Multiset matching keeps two identical
  // same-day deposits as two. Deliberately exact (no ±1 day): a fuzzy match
  // could swallow a genuine deposit (silent loss), whereas a missed match is
  // only a visible duplicate that _bankDetectDuplicates flags (Entry 30).
  let dedupeIdx = null, dedupHeld = 0;
  const untilDay = dedupe ? _utcDay(dedupe.untilUnix) : 0;
  if (dedupe && dedupe.fcId && +dedupe.untilUnix > 0 && (!sinceUnix || _utcDay(sinceUnix) <= untilDay + 3)) {
    dedupeIdx = await _loadPrevAccountTxnIndex(dedupe.fcId, sinceUnix);
  }
  for (;;) {
    const params = {
      account: fcAccountId,
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
      ...(sinceUnix ? { transacted_at: { gte: sinceUnix } } : {}),
    };
    let page;
    try {
      page = await stripe.financialConnections.transactions.list(params);
    } catch (err) {
      // Stripe FC has not yet successfully refreshed transactions for this
      // account — trigger refresh and bail out so the operator's UI can show
      // a helpful "preparing" message. Next poll (cron or manual) will succeed
      // once Stripe finishes processing (typically 1-2 min).
      if (err?.code === 'financial_connections_no_successful_transaction_refresh'
          || /no_successful_transaction_refresh/i.test(err?.message || '')) {
        const r = await _ensureTransactionRefresh(stripe, fcAccountId);
        return {
          scanned, written, skipped, suggested, ...health,
          transactionRefreshTriggered: true,
          transactionRefreshStatus: r.status || 'pending',
          notice: 'Stripe is preparing transactions for this account. Try again in 1-2 minutes.',
        };
      }
      throw err;
    }
    scanned += page.data.length;
    // Pre-read existing doc'и для preserving operator-set match decisions.
    // С safety-margin watermark (FIXES_LOG Entry 32) poll-окна перекрываются,
    // и тот же txn может прийти в нескольких подряд опросах. Без этого guard'а
    // merge:true перезаписал бы 'confirmed'/'dismissed' обратно в 'unmatched'.
    // Один batched read на страницу (100 doc'ов = 1 RTT, не 100).
    const refs = page.data.map(t => col.doc(t.id));
    const existingSnaps = refs.length ? await db.getAll(...refs) : [];
    const existingMap = new Map();
    existingSnaps.forEach((snap, i) => {
      if (snap.exists) existingMap.set(refs[i].id, snap.data());
    });
    // Batched writes — Firestore caps at 500 ops per batch; we use 100.
    const batch = db.batch();
    for (const t of page.data) {
      const ref = col.doc(t.id);
      const existing = existingMap.get(t.id);
      const isNew = !existing;
      let dedupeSuspect = false;
      if (isNew && dedupeIdx && _utcDay(t.transacted_at) <= untilDay + 3) {
        const tDay = _utcDay(t.transacted_at);
        const hit = tDay <= untilDay ? _prevIdxTakeSameDay(dedupeIdx, t.amount, tDay) : null;
        if (hit) {
          // Same bank movement already stored under the previous object —
          // carry its newer status (pending→posted/void) onto that doc.
          if (t.status && t.status !== hit.status) {
            batch.set(col.doc(hit.id), {
              status: t.status,
              statusTransitions: t.status_transitions || null,
              seenAt: admin.firestore.FieldValue.serverTimestamp(),
            }, { merge: true });
          }
          dedupSkipped++;
          continue;
        }
        // Same amount within ±3 days but not the same day: probably the same
        // movement dated differently — keep it (never silently drop money)
        // but out of auto-apply, flagged for a human.
        if (_prevIdxNear(dedupeIdx, t.amount, tDay, 3)) { dedupeSuspect = true; dedupHeld++; }
      }
      // Facts — всегда пишем актуальные данные Stripe (идемпотентно).
      const baseDoc = {
        id: t.id,
        accountId: t.account,
        amount: t.amount,                       // cents (negative=debit, positive=credit)
        currency: t.currency,
        description: t.description || '',
        transactedAt: t.transacted_at || null,  // unix seconds
        statusTransitions: t.status_transitions || null,
        status: t.status,                       // 'pending' | 'posted' | 'void'
        seenAt: admin.firestore.FieldValue.serverTimestamp(),
      };
      // Match-state — НЕ перезаписываем decisions оператора при re-poll.
      // 'confirmed' / 'dismissed' = оператор принял решение, сохраняем
      // как есть. 'unmatched' / 'suggested' / новый doc = можно (пере)матчить.
      const preserveMatchDecision = existing &&
        (existing.matchState === 'confirmed' || existing.matchState === 'dismissed');
      if (!preserveMatchDecision) {
        baseDoc.matchState = 'unmatched';
        baseDoc.matchedTenantId = null;
        baseDoc.matchedUnitId = null;
        baseDoc.matchedYm = null;
        // Run matcher inline if state was supplied.
        if (state) {
          const m = _matchTransaction(state, baseDoc);
          if (m) {
            Object.assign(baseDoc, m, { matchState: 'suggested' });
            suggested++;
          }
        }
      }
      // checkImageUrl — только для новых doc'ов; existing уже мог иметь
      // загруженное operator'ом изображение чека, перезаписывать null нельзя.
      if (isNew) baseDoc.checkImageUrl = null;
      if (dedupeSuspect) {
        baseDoc.autoApplied = false;          // _autoApplyAfterPoll never books it
        baseDoc.dedupeSuspect = true;
        baseDoc.dedupeSuspectAccountId = dedupe.fcId;
      }
      batch.set(ref, baseDoc, { merge: true });
      // «written» = реально новые транзакции (для operator UI «X new pulled»).
      // Re-writes existing doc'ов overlap-окна не считаем как «new» — иначе
      // safety margin будет каждый poll показывать N≥1 ложных «new».
      if (isNew) written++;
      else skipped++;
    }
    if (page.data.length) await batch.commit();
    if (!page.has_more) break;
    startingAfter = page.data[page.data.length - 1].id;
  }
  return { scanned, written, skipped, suggested, dedupSkipped, dedupHeld, ...health, ...(notice ? { notice } : {}) };
}

// Update the watermark + call the matcher after a successful pull.
// `transactionRefreshTriggered` = poll bailed out because Stripe wasn't ready
// yet; do NOT advance lastPolledAt or backfillCompleted, otherwise next poll's
// incremental window will skip the historical transactions Stripe is about to
// land. `written > 0` flips backfillCompleted=true so we can switch from the
// 365-day backfill window to incremental polling thereafter.
//
// Entry 81: every attempt stamps lastPollAttemptAt + the Stripe-side health
// (account status, last refresh status/time). An account that is not active
// at Stripe flips to needs-relink and does NOT advance lastPolledAt — its
// stale-cache "poll" proves nothing. freshThroughUnix only moves forward on
// a poll whose cache was confirmed by a succeeded refresh.
async function _markAccountPolled({fcAccountId, scanned, written, transactionRefreshStatus, transactionRefreshTriggered,
                                   accountStatus, refreshStatus, refreshAttemptedAt, freshThroughUnix, source}) {
  const nowIso = new Date().toISOString();
  let relinkConn = null;
  await mutateWorkspaceState((s) => {
    relinkConn = null;   // txn-retry safety
    if (!Array.isArray(s.bankConnections)) return;
    const c = s.bankConnections.find(x => x.stripeFcAccountId === fcAccountId);
    if (!c) return;
    c.lastPollAttemptAt = nowIso;
    if (refreshStatus) c.lastRefreshStatus = refreshStatus;
    if (+refreshAttemptedAt > 0) c.lastRefreshAttemptAt = new Date(refreshAttemptedAt * 1000).toISOString();
    if (accountStatus && _applyBankAcctStatus(c, {accountStatus, refreshAttemptedAt}, nowIso)) {
      relinkConn = { ...c };
    }
    if (accountStatus && accountStatus !== 'active') {
      c.lastPollScanned = scanned;
      c.lastPollWritten = written;
      return;
    }
    if (transactionRefreshTriggered) {
      // Stripe wasn't ready — record the attempt but do not advance the
      // watermark, otherwise the next poll's incremental query will exclude
      // historical transactions Stripe is about to backfill.
      c.transactionRefreshStatus = transactionRefreshStatus || 'pending';
      c.lastPollScanned = scanned;
      c.lastPollWritten = written;
      return;
    }
    if (+freshThroughUnix > 0) {
      c.freshThroughUnix = Math.max(+c.freshThroughUnix || 0, +freshThroughUnix);
    } else if (!(+c.freshThroughUnix > 0) && c.lastPolledAt) {
      // Record from before Entry 81, polled while the refresh was not
      // confirmed: pin the window at the previous watermark so it can't drift.
      const prev = Math.floor(new Date(c.lastPolledAt).getTime() / 1000);
      if (Number.isFinite(prev) && prev > 0) c.freshThroughUnix = prev;
    }
    c.lastPolledAt = nowIso;
    c.lastPollScanned = scanned;
    c.lastPollWritten = written;
    if (written > 0) {
      // We've actually pulled real data → backfill done, future polls go
      // incremental from this lastPolledAt.
      c.backfillCompleted = true;
    }
    // Poll succeeded — clear any stale "preparing" hint regardless of
    // whether we got 0 or N transactions back.
    delete c.transactionRefreshStatus;
    // Entry 82: once the next window starts after the adopted account's
    // dedupe horizon, the overlap is behind us.
    if (c.dedupeAgainstFcId && _bankFeedSinceUnix(c, Date.now(), false) > +c.dedupeUntilUnix + 7 * 86400) {
      delete c.dedupeAgainstFcId;
      delete c.dedupeUntilUnix;
    }
  });
  if (relinkConn) await _auditBankRelinkRequired(relinkConn, source || 'poll');
}

// Manual / on-demand: pull a single account or all active accounts.
// Operator hits "Refresh now" in Settings, or this is invoked at the
// tail of finalizeBankConnection for the 365-day backfill.
exports.pollBankTransactions = onCall(
  {secrets: [STRIPE_SECRET_KEY], timeoutSeconds: 300, memory: '512MiB'},
  async (req) => {
    await requireEditor(req.auth);
    const stripe = getStripe();
    const targetFcId = req.data?.stripeFcAccountId || null;  // null = poll all
    const isBackfill = req.data?.backfill === true;
    // manual=true → operator clicked «Refresh now», proactive refresh
    // должен ждать completion чтобы UI вернулся с fresh data.
    // Default true для on-demand callable; cron явно ставит false.
    const isManual = req.data?.manual !== false;
    const state = await readWorkspaceState();
    const conns = (state.bankConnections || [])
      .filter(_bankConnPollable)
      .filter(c => !targetFcId || c.stripeFcAccountId === targetFcId);
    if (!conns.length) {
      return { polled: 0, totalWritten: 0, accounts: [] };
    }
    const results = [];
    for (const c of conns) {
      // Window decision: stay in 365-day backfill mode until we've actually
      // pulled at least one transaction (`backfillCompleted`). Otherwise an
      // initial poll that happens before Stripe finishes its first refresh
      // would advance lastPolledAt to "now" and the next incremental poll
      // would query `transacted_at >= now`, missing every historical txn.
      //
      // Incremental mode: смотрим на BANK_FEED_WATERMARK_SAFETY_DAYS
      // назад от min(lastPolledAt, freshThroughUnix) — чтобы поздно
      // опубликованные Stripe FC транзакции (`transacted_at < lastPolledAt
      // < publish_time`) не проваливались в gap между опросами (FIXES_LOG
      // Entry 32), а опросы устаревшего кэша не сдвигали окно (Entry 81).
      const since = _bankFeedSinceUnix(c, Date.now(), isBackfill);
      try {
        const r = await _pullTransactionsForAccount({
          stripe,
          fcAccountId: c.stripeFcAccountId,
          sinceUnix: since,
          state,                         // enables inline matching
          manual: isManual,              // wait-for-refresh-completion gate
          dedupe: _bankDedupeOf(c),
        });
        await _markAccountPolled({
          fcAccountId: c.stripeFcAccountId,
          scanned: r.scanned,
          written: r.written,
          transactionRefreshStatus: r.transactionRefreshStatus,
          transactionRefreshTriggered: r.transactionRefreshTriggered,
          accountStatus: r.accountStatus,
          refreshStatus: r.refreshStatus,
          refreshAttemptedAt: r.refreshAttemptedAt,
          freshThroughUnix: r.freshThroughUnix,
          source: 'pollBankTransactions',
        });
        // Auto-apply (Tony 2026-05-21): после успешного pull проходим по
        // suggested txns этого аккаунта и автоматически применяем те, что
        // прошли strictness gate (exact-invoice + high confidence + no
        // ambiguity). НЕ throw если auto-apply упал — это вторичный шаг,
        // pull уже успешен и важнее.
        let autoApply = { applied: 0, skipped: 0, candidates: 0 };
        try {
          autoApply = await _autoApplyAfterPoll(c.stripeFcAccountId);
        } catch (autoErr) {
          logger.error(`[auto-apply] ${c.stripeFcAccountId} failed:`, autoErr);
        }
        results.push({ fcAccountId: c.stripeFcAccountId, ...r, autoApply, error: null });
        logger.info(`[bank-feed] poll ${c.stripeFcAccountId}: scanned=${r.scanned} written=${r.written} backfill=${isBackfill}${r.transactionRefreshTriggered ? ' (refresh-triggered)' : ''} | auto-apply: applied=${autoApply.applied} skipped=${autoApply.skipped}/${autoApply.candidates}`);
      } catch (err) {
        logger.error(`[bank-feed] poll ${c.stripeFcAccountId} failed:`, err);
        results.push({ fcAccountId: c.stripeFcAccountId, error: err.message || String(err) });
      }
    }
    return {
      polled: results.length,
      totalWritten: results.reduce((sum, r) => sum + (r.written || 0), 0),
      accounts: results,
    };
  }
);

// Hourly cron — checks each active connection's pollIntervalHours and
// lastPolledAt and polls if due. Default interval 24h if unset.
exports.bankFeedScheduledPoll = onSchedule(
  {
    schedule: '7 * * * *',           // every hour at :07 (offset from other crons)
    timeZone: 'UTC',
    memory: '512MiB',
    timeoutSeconds: 540,
    secrets: [STRIPE_SECRET_KEY],
  },
  async () => {
    const state = await readWorkspaceState();
    const conns = (state.bankConnections || []).filter(_bankConnPollable);
    if (!conns.length) {
      // FIXES_LOG Entry 31 — watchdog для orphan-кэша. Tony 2026-05-21
      // (NUHS Suite 101): bank sync застрял ~20 дней назад. Cron каждый
      // час тихо видел 0 active connections и молча возвращался. Тут
      // проверяем: если в кэше есть свежие (≤30 дней) транзакции под
      // disconnected/removed аккаунтом — это значит operator случайно
      // удалил активный канал и не заметил, sync не восстановится без
      // ручного reconnect. Пишем критический audit alert.
      //
      // Throttle: не чаще раза в 24h на один и тот же набор orphan
      // аккаунтов (иначе cron каждый час спамит alerts).
      try {
        const txnSnap = await db.collection(`workspaces/${WORKSPACE_ID}/bankTransactions`)
          .orderBy('transactedAt', 'desc')
          .limit(20)
          .get();
        if (txnSnap.empty) return;
        const thirtyDaysAgoUnix = Math.floor(Date.now() / 1000) - 30 * 86400;
        const orphanAccounts = new Set();
        let newestTxnUnix = 0;
        txnSnap.forEach(d => {
          const data = d.data() || {};
          const ts = +data.transactedAt || 0;
          if (ts > newestTxnUnix) newestTxnUnix = ts;
          if (ts < thirtyDaysAgoUnix) return;
          const acc = data.stripeFcAccountId || data.accountId;
          if (acc) orphanAccounts.add(acc);
        });
        if (orphanAccounts.size === 0) return;
        // Уже алертили в последние 24h? Throttle.
        const alertSnap = await db.collection(`workspaces/${WORKSPACE_ID}/audit`)
          .where('action', '==', 'bank.sync.orphaned')
          .orderBy('ts', 'desc')
          .limit(1)
          .get();
        if (!alertSnap.empty) {
          const last = alertSnap.docs[0].data();
          const lastMs = last.ts?.toMillis ? last.ts.toMillis() : 0;
          if (Date.now() - lastMs < 24 * 60 * 60 * 1000) {
            logger.info(`[bank-feed-watchdog] orphan accounts detected (${orphanAccounts.size}) but already alerted <24h ago`);
            return;
          }
        }
        const newestDate = new Date(newestTxnUnix * 1000).toISOString().slice(0, 10);
        const daysStale = Math.floor((Date.now() - newestTxnUnix * 1000) / (24 * 60 * 60 * 1000));
        await db.collection(`workspaces/${WORKSPACE_ID}/audit`).add({
          ts: admin.firestore.FieldValue.serverTimestamp(),
          actor: 'system-watchdog',
          action: 'bank.sync.orphaned',
          source: 'bankFeedScheduledPoll',
          severity: 'critical',
          orphanAccounts: [...orphanAccounts],
          newestCachedTxnDate: newestDate,
          daysStale,
          note: `Bank sync stopped: 0 active connections in state.bankConnections but cached transactions exist for ${orphanAccounts.size} account(s). Newest cached transaction: ${newestDate} (${daysStale} day${daysStale === 1 ? '' : 's'} ago). Operator must reconnect bank via Settings → Billing → Connect bank account. Connection records may have been removed manually (see bank.disconnect / bank.remove audit entries) or terminated by Stripe.`,
        });
        logger.warn(`[bank-feed-watchdog] ALERT: 0 active connections but ${orphanAccounts.size} orphan account(s) with recent transactions; audit entry written`);
      } catch (e) {
        logger.warn(`[bank-feed-watchdog] check failed: ${e.message}`);
      }
      return;
    }
    const now = Date.now();
    const due = conns.filter(c => {
      const intervalH = +c.pollIntervalHours;
      const interval = Number.isFinite(intervalH) ? intervalH : 24;
      if (interval === 0) return false;            // manual-only
      // Entry 81: a needs-relink account keeps lastPolledAt frozen, so pace
      // its re-checks by the last attempt (one cheap retrieve per interval).
      // Everything else keeps the old rule — a fresh connection whose first
      // refresh is still preparing retries every hour.
      const tPolled = c.lastPolledAt ? new Date(c.lastPolledAt).getTime() || 0 : 0;
      const tAttempt = c.needsRelink && c.lastPollAttemptAt ? new Date(c.lastPollAttemptAt).getTime() || 0 : 0;
      const lastMs = Math.max(tPolled, tAttempt);
      if (!lastMs) return true;                    // never polled
      return now - lastMs >= interval * 3600 * 1000;
    });
    if (!due.length) {
      logger.info(`[bank-feed] cron: 0/${conns.length} accounts due`);
      return;
    }
    const stripe = getStripe();
    let totalWritten = 0;
    for (const c of due) {
      // Same window logic as the on-demand poller: stay in 365-day backfill
      // mode until backfillCompleted=true (set by _markAccountPolled when the
      // first poll actually writes data). Incremental polls используют
      // BANK_FEED_WATERMARK_SAFETY_DAYS-day safety margin от
      // min(lastPolledAt, freshThroughUnix) (FIXES_LOG 32 + 81).
      const sinceUnix = _bankFeedSinceUnix(c, now, false);
      try {
        const r = await _pullTransactionsForAccount({
          stripe,
          fcAccountId: c.stripeFcAccountId,
          sinceUnix,
          state,                         // enables inline matching
          manual: false,                 // cron — refresh без ожидания, list возвращает что есть, следующий tick подберёт
          dedupe: _bankDedupeOf(c),
        });
        await _markAccountPolled({
          fcAccountId: c.stripeFcAccountId,
          scanned: r.scanned,
          written: r.written,
          transactionRefreshStatus: r.transactionRefreshStatus,
          transactionRefreshTriggered: r.transactionRefreshTriggered,
          accountStatus: r.accountStatus,
          refreshStatus: r.refreshStatus,
          refreshAttemptedAt: r.refreshAttemptedAt,
          freshThroughUnix: r.freshThroughUnix,
          source: 'bankFeedScheduledPoll',
        });
        totalWritten += r.written;
        // Entry 89: the cron ran the pull but never the auto-apply — matching
        // happened only when someone clicked Refresh. Same secondary,
        // never-throwing step as pollBankTransactions.
        let autoApply = { applied: 0, skipped: 0, candidates: 0 };
        try {
          autoApply = await _autoApplyAfterPoll(c.stripeFcAccountId);
        } catch (autoErr) {
          logger.error(`[auto-apply] cron ${c.stripeFcAccountId} failed:`, autoErr);
        }
        logger.info(`[bank-feed] cron ${c.stripeFcAccountId}: scanned=${r.scanned} written=${r.written} stripe=${r.accountStatus || '?'} refresh=${r.refreshStatus || '?'}${r.transactionRefreshTriggered ? ' (refresh-triggered)' : ''} | auto-apply: applied=${autoApply.applied || 0} skipped=${autoApply.skipped || 0}/${autoApply.candidates || 0}`);
      } catch (err) {
        logger.error(`[bank-feed] cron ${c.stripeFcAccountId} failed:`, err);
      }
    }
    logger.info(`[bank-feed] cron complete: ${due.length}/${conns.length} polled, ${totalWritten} new txns`);
  }
);

// Update per-account polling cadence. Operator picks from Settings UI.
exports.setBankPollInterval = onCall(
  {timeoutSeconds: 30},
  async (req) => {
    await requireEditor(req.auth);
    const fcAccountId = req.data?.stripeFcAccountId;
    const hours = +req.data?.hours;
    if (!fcAccountId) throw new HttpsError('invalid-argument', 'stripeFcAccountId is required');
    const ALLOWED = [0, 1, 6, 24, 168];
    if (!ALLOWED.includes(hours)) {
      throw new HttpsError('invalid-argument', `hours must be one of ${ALLOWED.join(',')}`);
    }
    await mutateWorkspaceState((s) => {
      if (!Array.isArray(s.bankConnections)) return;
      const c = s.bankConnections.find(x => x.stripeFcAccountId === fcAccountId);
      if (!c) return;
      c.pollIntervalHours = hours;
    });
    return { ok: true, hours };
  }
);

// =========================================================================
// ===== Bank Feed Phase 3 — auto-matcher (description → tenant) ===========
// For each incoming credit transaction, fuzzy-match the bank description
// against tenant.company / tenant.name. Strong match → 'suggested'.
// Operator confirms in the Bank Activity panel; confirmation creates the
// rent payment record. Dismiss marks as not-a-rent-payment.
// =========================================================================

function _normalizeForMatch(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---- YM helpers (YYYY-MM strings) ----
function _ymForDate(d) {
  if (!d || isNaN(d)) return null;
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${d.getUTCFullYear()}-${m}`;
}
function _ymStep(ym, n) {
  const [y, m] = ym.split('-').map(Number);
  const total = y * 12 + (m - 1) + n;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`;
}
function _ymDueUnix(ym) {
  return Math.floor(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7) - 1, 1) / 1000);
}

// Compute unpaid months for a unit between leaseStart and asOfYm.
// Returns [{ ym, expectedCents, dueUnix }, …]. Skips months with status='paid'.
function _unitUnpaidInvoices(u, asOfYm) {
  const out = [];
  if (!u.leaseStart) return out;
  const startD = new Date(u.leaseStart);
  const startYm = _ymForDate(startD);
  if (!startYm || startYm > asOfYm) return out;
  let endYm = asOfYm;
  if (u.until && !_isMonthToMonth(u)) {   // M2M/открытая лиза — не капим по until
    const untilYm = _ymForDate(new Date(u.until));
    if (untilYm && untilYm < endYm) endYm = untilYm;
  }
  const expectedCents = Math.round(((+u.contractRent) || (+u.rent) || 0) * 100);
  if (!expectedCents) return out;
  let ym = startYm;
  let guard = 0;
  while (ym <= endYm && guard++ < 240) {     // cap 20 years for safety
    const p = (u.payments || {})[ym];
    if (!p || p.status !== 'paid') {
      out.push({ ym, expectedCents, dueUnix: _ymDueUnix(ym) });
    }
    ym = _ymStep(ym, 1);
  }
  return out;
}

// Count past payments via check / bank-feed → "tenant historically pays by check".
function _unitCheckPaymentCount(u) {
  let n = 0;
  for (const ym of Object.keys(u.payments || {})) {
    const p = u.payments[ym];
    if (!p || p.status !== 'paid') continue;
    if (p.source === 'check' || p.source === 'bank-feed') n++;
  }
  return n;
}

// Walk state, build candidate pool. Skips non-head members of grouped leases
// (operator's mental model: one group = one lease — payment goes to head).
function _matcherCandidates(state) {
  const asOfYm = _ymForDate(new Date()) || new Date().toISOString().slice(0, 7);
  const out = [];
  for (const b of state.buildings || []) {
    for (const f of b.floors || []) {
      for (const u of f.units || []) {
        if (u.status !== 'occupied') continue;
        if (u.groupId && u.groupRole !== 'primary') continue;
        if (!u.tenant && !u.company) continue;
        if (_unitBilledViaStripe(u)) continue;   // Entry 90: never suggest a bank deposit to a Stripe-billed tenant
        const monthlyCents = Math.round(((+u.contractRent) || (+u.rent) || 0) * 100);
        out.push({
          unitId: u.id,
          buildingId: b.id,
          floorId: f.id,
          tenant: u.tenant || '',
          company: u.company || '',
          contractRent: +u.contractRent || +u.rent || 0,
          monthlyCents,
          unpaidInvoices: _unitUnpaidInvoices(u, asOfYm),
          checkPayCount: _unitCheckPaymentCount(u),
        });
      }
    }
  }
  return out;
}

// Score a single candidate against a txn using the operator's point rubric:
//   exact unpaid-invoice amount   +50
//   tenant/company in description +30 (token overlap +10 fallback)
//   single-unpaid-invoice tenant  +20
//   close-but-not-exact amount    +15  (within $20 or 2%)
//   amount === monthly rent       +15  (only if not already exact-invoice)
//   txn 1–7 days after due date   +15
//   tenant pays by check (≥2)     +10
//   ambiguity (other candidate also exact-matched)  −30  (applied later)
//
// Returns { points, breakdown:[[label,delta],...], exactInvoice|null,
//           closeInvoice|null }.
function _matchPoints(cand, txnAmountCents, txnUnix, descNorm) {
  const breakdown = [];
  let points = 0;

  // F: name match (+30) or token-overlap fallback (+10)
  const company = _normalizeForMatch(cand.company);
  const tenant = _normalizeForMatch(cand.tenant);
  if (company && descNorm.includes(company)) {
    points += 30; breakdown.push(['nameInDesc:company', 30]);
  } else if (tenant && tenant.length > 4 && descNorm.includes(tenant)) {
    points += 30; breakdown.push(['nameInDesc:tenant', 30]);
  } else {
    const descTokens = new Set(descNorm.split(' ').filter(t => t.length > 2));
    const candTokens = [...company.split(' '), ...tenant.split(' ')]
      .filter(t => t.length > 2);
    const hits = candTokens.filter(t => descTokens.has(t)).length;
    if (hits >= 2) { points += 10; breakdown.push([`tokenOverlap:${hits}`, 10]); }
  }

  // A/I: amount vs unpaid invoices
  let exactInvoice = null, closeInvoice = null;
  for (const inv of cand.unpaidInvoices) {
    if (txnAmountCents === inv.expectedCents) { exactInvoice = inv; break; }
    const tol = Math.max(2000, Math.round(inv.expectedCents * 0.02));
    if (!closeInvoice && Math.abs(txnAmountCents - inv.expectedCents) <= tol) {
      closeInvoice = inv;
    }
  }
  if (exactInvoice) {
    points += 50; breakdown.push(['unpaidInvoiceExact', 50]);
  } else if (closeInvoice) {
    points += 15; breakdown.push(['unpaidInvoiceClose', 15]);
  }

  // E: amount === monthly rent (skip if already counted as exact-invoice)
  if (!exactInvoice && cand.monthlyCents && txnAmountCents === cand.monthlyCents) {
    points += 15; breakdown.push(['monthlyRentExact', 15]);
  }

  // C: due-date window 1–7 days after the matched invoice's 1st-of-month
  const ref = exactInvoice || closeInvoice;
  if (ref && txnUnix) {
    const daysAfter = (txnUnix - ref.dueUnix) / 86400;
    if (daysAfter >= 1 && daysAfter <= 7) {
      points += 15; breakdown.push(['dueDateWindow', 15]);
    }
  }

  // D: tenant historically pays by check / bank-feed
  if (cand.checkPayCount >= 2) {
    points += 10; breakdown.push(['paysByCheckHistory', 10]);
  }

  // H: tenant has exactly one unpaid invoice
  if (cand.unpaidInvoices.length === 1) {
    points += 20; breakdown.push(['singleUnpaidInvoice', 20]);
  }

  return { points, breakdown, exactInvoice, closeInvoice };
}

// Pick best candidate by points. Returns null below 60-point threshold.
// Confidence buckets: ≥90 'high', 60–89 'medium', else null (unmatched).
function _matchTransaction(state, txn) {
  if (txn.amount <= 0) return null;       // only credits
  const descNorm = _normalizeForMatch(txn.description);
  const cands = _matcherCandidates(state);
  if (!cands.length) return null;
  const txnUnix = txn.transactedAt || null;

  const scored = cands.map(c => ({
    cand: c,
    ..._matchPoints(c, txn.amount, txnUnix, descNorm),
  }));

  // J: ambiguity penalty — if >1 candidate exact-matched the amount, −30 each
  // K: uniqueness bonus — if EXACTLY 1 candidate exact-matched, +20.
  // Rationale: when only one tenant in the entire portfolio has an unpaid
  // invoice for this exact amount, that's a strong signal even when the
  // bank description ("Customer Deposit", "Mobile Deposit", "Paid Check")
  // contains zero tenant text. Without this, a bare exactInvoice match
  // scores 50 (under the 60 threshold) and the operator gets "No match"
  // for a transaction we could have confidently routed.
  const exactMatchers = scored.filter(s => s.exactInvoice);
  if (exactMatchers.length > 1) {
    for (const s of exactMatchers) {
      s.points -= 30;
      s.breakdown.push(['ambiguityPenalty', -30]);
    }
  } else if (exactMatchers.length === 1) {
    exactMatchers[0].points += 20;
    exactMatchers[0].breakdown.push(['uniqueAmountBonus', 20]);
  }

  let best = null;
  for (const s of scored) {
    if (s.points >= 60 && (!best || s.points > best.points)) best = s;
  }
  if (!best) return null;

  const conf = best.points >= 90 ? 'high' : 'medium';

  // YM: prefer matched invoice's ym (so payment lands on the actual unpaid month);
  // else txn's ym; else current month.
  let ym;
  const refInv = best.exactInvoice || best.closeInvoice;
  if (refInv) {
    ym = refInv.ym;
  } else if (txnUnix) {
    ym = new Date(txnUnix * 1000).toISOString().slice(0, 7);
  } else {
    ym = new Date().toISOString().slice(0, 7);
  }

  return {
    matchedTenantId: best.cand.unitId,    // tenants don't have stable ids; key by unit
    matchedUnitId: best.cand.unitId,
    matchedBuildingId: best.cand.buildingId,
    matchedFloorId: best.cand.floorId,
    matchedYm: ym,
    matchScore: Math.min(1, Math.max(0, best.points / 100)),  // 0..1 back-compat
    matchPoints: best.points,
    matchConfidence: conf,                 // 'high' | 'medium'
    // Firestore rejects nested arrays — flatten [[label,delta],...] into
    // [{label,delta},...] so the doc writes cleanly.
    matchBreakdown: (best.breakdown || []).map(([label, delta]) => ({ label, delta })),
    suggestedRent: best.cand.contractRent,
  };
}

// =========================================================================
// Auto-apply matched bank transactions to payments (Tony 2026-05-21)
// =========================================================================
// КРИТИЧЕСКАЯ ФИНАНСОВАЯ АВТОМАТИЗАЦИЯ. Когда matcher уверенно угадал
// что транзакция X — рента для конкретного юнита, мы СРАЗУ применяем
// её к u.payments[ym] без участия оператора.
//
// Tony's choices (2026-05-21):
//   1. Strictness: STRICT — exact-invoice match only, +$1 cents tolerance
//   2. Trigger:    после каждого pollBankTransactions (real-time)
//   3. Ambiguity:  skip → manual review queue (suggested matchState)
//   4. Notification: in-app badge + 🤖 chip + Sentry breadcrumb
//
// Invariants (FINANCIAL_INVARIANTS.md):
//   - Idempotent: never overwrite already-paid u.payments[ym]
//   - Atomic: единый transactional write на все applies в одном poll
//   - Audit: каждый apply → workspaces/{ws}/audit с full snapshot
//   - Reversible: u.payments[ym].autoApplied=true → client может undo
//   - Variance gate: |bank - rent| > $1 → НЕ auto-apply (variance dialog)
//   - Confidence gate: matcher's score < 90 ('high') → suggested only
//   - Posted only: status='pending' → never auto-apply
// =========================================================================

// Tony's Strict mode auto-apply gate (rewritten 2026-05-21 — matcher
// threshold 60 is too strict for `Customer Deposit`-style txns that lack
// tenant name in description; those score 45 and never become 'suggested'.
// We do our own direct check based on first principles).
//
// Eligibility:
//   1. txn.status === 'posted' (never pending)
//   2. txn.amount > 0 (credits only)
//   3. txn.matchState !== 'confirmed' (idempotency)
//   4. Exactly ONE unit in the workspace has rent within ±$1 of bank amount
//   5. That unit has at least one UNPAID month (status != 'paid')
//   6. Per-unit autoApplyDisabled === false
//   + Entry 89 (2026-10-13): no reserved/future-tenancy/unpaid-deposit
//     contender at that amount; no name conflict; the unit is a PROVEN bank
//     payer and the amount equals one of its own recent bank payments; ym =
//     current month = month the money arrived; no older open month; no Stripe
//     invoice issued for ym or later. See FINANCIAL_INVARIANTS §XI.
//
// Returns: { eligible: bool, candidate: { unit, b, f, ym } | null, reason }
const _AUTO_APPLY_TOLERANCE_CENTS = 100; // $1.00

// Entry 89: bank descriptors that name nobody («Customer Deposit»,
// «TRANSFER DEPOSIT FROM …1305», «ACH CREDIT PPD»).
const _AUTO_APPLY_GENERIC_WORDS = new Set(['customer', 'deposit', 'deposits', 'mobile', 'atm', 'branch', 'check', 'checks', 'cheque', 'remote', 'online', 'transfer', 'transfers', 'from', 'ach', 'credit', 'payment', 'payments', 'pmt', 'pymt', 'pymnt', 'pymnts', 'ppd', 'ccd', 'web', 'tel', 'edi', 'settlement', 'wire', 'incoming', 'inbound', 'zelle', 'venmo', 'stripe', 'chk', 'capture', 'counter', 'edeposit', 'des', 'indn', 'orig', 'ref', 'trn', 'cash', 'direct', 'dep', 'memo', 'book', 'number', 'the', 'and', 'for', 'inc', 'llc', 'corp', 'corporation', 'company', 'ltd', 'pllc', 'llp', 'rent']);
function _descNameTokens(s) {
  return _normalizeForMatch(s).split(' ')
    .filter(t => t.length >= 3 && !/^\d+$/.test(t) && !_AUTO_APPLY_GENERIC_WORDS.has(t));
}
// Entry 89: true when the description NAMES someone and that someone is not
// this unit's tenant/company (bank truncates names to 16 chars → prefix match).
function _descNamesOther(desc, u) {
  const dt = _descNameTokens(desc);
  if (!dt.length) return false;
  const nt = _descNameTokens([u.tenant, u.company].filter(Boolean).join(' '));
  return !dt.some(a => nt.some(b => a === b || (a.length >= 4 && b.startsWith(a)) || (b.length >= 4 && a.startsWith(b))));
}
// Entry 89: a unit that may legitimately send this exact amount although it
// is not an occupied rent candidate (or that makes its own payment ambiguous):
// reserved / not-yet-started tenancy at that rent, or an unpaid move-in
// deposit of that amount (lease started ≤ 60 days ago or later).
function _isAutoApplyContender(u, targetCents, nowMs) {
  if (!u || u.deletedAt) return false;
  const near = (dollars) => {
    const c = Math.round((+dollars || 0) * 100);
    return c > 0 && Math.abs(targetCents - c) <= _AUTO_APPLY_TOLERANCE_CENTS;
  };
  const ls = Date.parse(String(u.leaseStart || '').slice(0, 10) + 'T00:00:00Z');
  const futureLease = Number.isFinite(ls) && ls > nowMs;
  const recentMoveIn = Number.isFinite(ls) && ls > nowMs - 60 * 86400000;
  if ((u.status === 'reserved' || futureLease) && near((+u.contractRent) || (+u.rent) || 0)) return true;
  // Paid only when it belongs to THIS tenancy (a previous tenant's leaked
  // paid deposit, Entry 83, must not hide the newcomer's unpaid one).
  const sinceMs = Number.isFinite(ls) ? ls - 90 * 86400000 : Infinity;
  const at = (v) => {
    if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;                   // seconds or ms
    if (v && typeof v === 'object') return (+(v.seconds ?? v._seconds) || 0) * 1000;  // Firestore Timestamp
    return Date.parse(String(v || ''));
  };
  const dep = u.payments && u.payments.deposit;
  const di = u.stripe && u.stripe.depositInvoice;
  const depPaid = (dep && dep.status === 'paid' && at(dep.paidAt || dep.date) >= sinceMs)
    || (di && di.status === 'paid' && at(di.paidAt) >= sinceMs);
  if (!depPaid && recentMoveIn && near(u.deposit)) return true;
  return false;
}
// Entry 89 rev 4: somebody OTHER than the candidate paid exactly this amount
// recently — another unit's (any status) or a former tenant's bank-linked
// rec within ~120 days. Catches a tenant still paying a pre-escalation
// amount that equals another rent, and a former tenant paying arrears.
function _amountPaidRecentlyByOther(state, cand, targetCents, nowMs) {
  const sinceMs = nowMs - 120 * 86400000;
  const sinceYm = (() => { const d = new Date(sinceMs); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`; })();
  const near = (dollars) => { const c = Math.round((+dollars || 0) * 100); return c > 0 && Math.abs(c - targetCents) <= _AUTO_APPLY_TOLERANCE_CENTS; };
  const hit = (pays) => Object.entries(pays || {}).some(([k, p]) => /^\d{4}-\d{2}$/.test(k) && k >= sinceYm
    && p && p.status === 'paid' && Math.abs(Math.round((+p.amount || 0) * 100) - targetCents) <= 1
    && _methodFamily(_recPaymentMethod(p)) === 'bank');
  const low = (v) => String(v || '').trim().toLowerCase();
  // The candidate's own current tenant relocated from another suite is not «someone else».
  const sameTenant = (h) => (h.relocatedTo && String(h.relocatedTo) === String(cand.u.id))
    || (low(h.email) && low(h.email) === low(cand.u.email))
    || (low(h.tenant) && low(h.tenant) === low(cand.u.tenant));
  // A former tenant who moved out recently: a bank-linked rec of this amount,
  // or (any method) a rent of this amount — arrears are often settled by a
  // nameless cheque after move-out.
  const histHit = (u) => (Array.isArray(u.tenantHistory) ? u.tenantHistory : []).some(h => h && !sameTenant(h)
    && (hit(h.payments) || (Date.parse(String(h.movedOut || '').slice(0, 10) + 'T00:00:00Z') >= sinceMs && near((+h.contractRent) || (+h.rent)))));
  for (const b of (state.buildings || [])) for (const f of (b.floors || [])) for (const u of (f.units || [])) {
    if (histHit(u)) return true;
    if (u !== cand.u && hit(u.payments)) return true;
  }
  return false;
}
// Entry 89: any Stripe rent invoice issued for ym or a LATER month — the cron
// moves lastInvoiceYm/autoSentYm forward each month, so «=== ym» stops seeing
// the still-open invoice of ym once the next one is sent.
function _monthInvoicedViaStripe(u, ym) {
  const st = (u && u.stripe) || {};
  if (st.lastInvoiceYm && st.lastInvoiceYm >= ym) return true;
  if (st.autoSentYm && st.autoSentYm >= ym) return true;
  if (st.moveInRent && st.moveInRent.ym === ym && st.moveInRent.status !== 'void') return true;
  return false;
}
// Entry 90 (Tony 2026-10-13): the tenant's rent is BILLED THROUGH STRIPE —
// Stripe invoices carry Stripe's own bank-transfer details, so such a tenant
// pays by card or through Stripe, never by a direct deposit to the operating
// account. A bank-feed credit is never suggested for (or applied to) them.
// Billed = a Stripe rent-invoice stamp within the last 3 months, or a
// Stripe-family payment history.
function _unitBilledViaStripe(u, nowMs) {
  const st = (u && u.stripe) || {};
  const d = new Date((nowMs || Date.now()) - 92 * 86400000);
  const sinceYm = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  const ymOk = (v) => typeof v === 'string' && /^\d{4}-\d{2}$/.test(v) && v >= sinceYm;
  if (ymOk(st.lastInvoiceYm) || ymOk(st.autoSentYm) || (st.moveInRent && ymOk(st.moveInRent.ym))) return true;
  const primary = _unitPrimaryPaymentMethod(u);
  if (primary === 'stripe') return true;
  // Thin history (e.g. one month at a new suite): a recent in-lease Stripe
  // payment decides. A proven bank payer who once paid by card stays a bank payer.
  return primary === 'unknown' && Object.entries((u && u.payments) || {}).some(([k, p]) =>
    /^\d{4}-\d{2}$/.test(k) && k >= sinceYm && p && p.status === 'paid' && _ymInLease(u, k)
    && _methodFamily(_recPaymentMethod(p)) === 'stripe');
}
// Entry 89: amounts (cents) of this tenant's 3 newest in-lease bank payments.
function _unitRecentBankAmountsCents(u) {
  return Object.entries((u && u.payments) || {})
    .filter(([k, p]) => /^\d{4}-\d{2}$/.test(k) && p && p.status === 'paid' && _ymInLease(u, k)
      && _methodFamily(_recPaymentMethod(p)) === 'bank')
    .sort((a, b) => b[0].localeCompare(a[0]))
    .slice(0, 3)
    .map(([, p]) => Math.round((+p.amount || 0) * 100));
}

function _findAutoApplyCandidate(state, txn, ctx) {
  if ((txn.status || '').toLowerCase() !== 'posted') {
    return { eligible: false, reason: 'not-posted' };
  }
  if (+txn.amount <= 0) {
    return { eligible: false, reason: 'not-credit' };
  }
  if (txn.matchState === 'confirmed' && txn.confirmedBy !== 'auto-match') {
    // Operator manually linked it; don't touch.
    return { eligible: false, reason: 'manually-linked' };
  }
  const targetCents = +txn.amount;
  const nowMs = Date.now();
  // Сборка кандидатов: для каждого юнита считаем effective rent (head
  // лиза в multi-suite group). Допуск ±$1 cents.
  const candidates = [];
  let contenders = 0;   // Entry 89: reserved / future tenancy / unpaid move-in deposit at this amount
  for (const b of (state.buildings || [])) {
    for (const f of (b.floors || [])) {
      for (const u of (f.units || [])) {
        if (_isAutoApplyContender(u, targetCents, nowMs)) contenders++;
        if (u.status !== 'occupied') continue;
        if (u.deletedAt) continue; // archived
        if (u.groupId && u.groupRole !== 'primary') continue; // только head в группе
        if (u.autoApplyDisabled === true) continue;
        // Effective rent in cents (для group учитываем sum по members).
        let rentDollars = (+u.contractRent) || (+u.rent) || 0;
        if (u.groupId) {
          // Sum по группе если head — используем _matcherCandidates-style logic.
          const members = (state.buildings || []).flatMap(bb =>
            (bb.floors || []).flatMap(ff =>
              (ff.units || []).filter(uu => uu.groupId === u.groupId)
            )
          );
          const sumC = members.reduce((s, m) => s + ((+m.contractRent) || 0), 0);
          const sumR = members.reduce((s, m) => s + ((+m.rent) || 0), 0);
          rentDollars = Math.max(rentDollars, sumC, sumR);
        }
        const rentCents = Math.round(rentDollars * 100);
        if (rentCents <= 0) continue;
        const delta = Math.abs(targetCents - rentCents);
        if (delta > _AUTO_APPLY_TOLERANCE_CENTS) continue;
        candidates.push({ u, b, f, rentCents, delta });
      }
    }
  }
  if (candidates.length === 0) {
    return { eligible: false, reason: 'no-amount-match' };
  }
  if (candidates.length > 1 || contenders > 0) {
    // Ambiguous — несколько unit'ов на ту же сумму (или reserved / будущий
    // арендатор / неоплаченный депозит на ту же сумму, Entry 89). Tony's
    // choice: skip → manual review queue.
    return { eligible: false, reason: 'ambiguous', candidates: candidates.length + contenders };
  }
  const cand = candidates[0];
  // Найти unpaid month у этого юнита (месяц txn → назад → следующий последним).
  const ym = _findOldestUnpaidYm(cand.u, txn);
  if (!ym) {
    return { eligible: false, reason: 'no-unpaid-month' };
  }
  const candidate = (extra) => Object.assign(
    { u: cand.u, b: cand.b, f: cand.f, ym, rentCents: cand.rentCents, delta: cand.delta }, extra || {});

  // Entry 89 (rev 6: BEFORE the method gate — a deposit the matcher routed by
  // name to another tenant must not become a 🔀 suggestion for this one):
  // the ingest-time name matcher pointed this deposit at a
  // DIFFERENT unit, or the description names somebody else — the
  // amount-only candidate is not trustworthy.
  const nameUnit = txn.matchedUnitId && !String(txn.matchSource || '').startsWith('auto-apply') ? String(txn.matchedUnitId) : '';
  if (nameUnit && (nameUnit !== String(cand.u.id)
      || (txn.matchedBuildingId && txn.matchedBuildingId !== cand.b.id))) {
    return { eligible: false, reason: 'name-conflict' };
  }
  // Entry 90: a Stripe-billed tenant never pays by direct deposit — no
  // auto-apply and NO suggestion (no candidate → no 🔀 deferral).
  if (_unitBilledViaStripe(cand.u, nowMs)) {
    return { eligible: false, reason: 'stripe-billed' };
  }

  // PAYMENT METHOD CONSISTENCY (Tony 2026-05-22 — «обращай внимание на
  // тот как были оплачены предыдущие платежи каким способом»). Lex Wagner
  // Suite 433: всегда платит через Stripe, но cron нашёл $1500 ACH deposit
  // и применил его — депозит принадлежал другому tenant'у.
  //
  // Entry 89: POSITIVE evidence required — the unit must be a bank payer
  // (≥2 of its own in-lease recs, ≥60% bank family). 'unknown' (new tenant,
  // thin or mixed history, no ISO leaseStart) is manual: a nameless deposit
  // matched by amount alone must not land on a tenant we cannot tie to bank
  // payments (Suite 442). Every txn here is a bank-feed credit, so its family
  // is bank unless the description says Stripe. Checked BEFORE the month
  // gates so every deferred suggestion for such a unit carries the 🔀 warning
  // (the 2026-10-01 442 booking was an operator confirm of an unwarned one).
  const primary = _unitPrimaryPaymentMethod(cand.u);
  const incomingMethod = _guessMethodFromDescServer(txn.description);
  const incomingFamily = /stripe/i.test(String(txn.description || '')) ? 'stripe' : 'bank';
  if (_methodFamily(primary) !== 'bank' || incomingFamily !== 'bank') {
    return { eligible: false, reason: 'method-mismatch', candidate: candidate({ primaryMethod: primary, incomingMethod }) };
  }
  // Entry 89: same amount (to the cent) as one of this tenant's own recent
  // bank payments — a rent change, a partial or somebody else's round
  // amount goes to a human.
  if (!_unitRecentBankAmountsCents(cand.u).some(c => Math.abs(c - targetCents) <= 1)) {
    return { eligible: false, reason: 'amount-changed' };
  }
  // The description NAMES somebody other than this tenant (checked after the
  // method gate so a Stripe/no-history tenant keeps the 🔀 warning, rev 7).
  if (_descNamesOther(txn.description, cand.u)) {
    return { eligible: false, reason: 'name-conflict' };
  }

  // Entry 89 rev 4/5 — checked AFTER the method gate so a Stripe/«unknown»
  // tenant's suggestion always carries the 🔀 warning.
  // Internal/owner transfer («TRANSFER DEPOSIT FROM …1305»): never auto.
  if (/\b(transfer deposit from|internal transfer|book transfer)\b/i.test(String(txn.description || ''))
      || /\btransfer\b.*\bfrom\b\s*(?:(?:chk|checking|sav|savings|acct|account|dda|x+|\.+|\*+|#)\s*)*\d{3,}\s*$/i.test(String(txn.description || ''))
      || (/\btransfer\b.*\bfrom\b/i.test(String(txn.description || '')) && !_descNameTokens(txn.description).length)) {
    return { eligible: false, reason: 'internal-transfer' };
  }
  // The same amount keeps arriving from somebody else (a recurring outside
  // series — the $2,200 one that landed on 442 — incl. dismissed «Not rent»
  // txns and txns of a superseded bank link), or is paid by another unit / a
  // recent former tenant, or this unit has another fresh open suggestion
  // (an early payer whose previous deposit nobody linked yet).
  const tUnix = +txn.transactedAt || Math.floor(nowMs / 1000);
  const isLive = (o) => o && o.id !== txn.id && +o.amount > 0 && !o.dedupeSuspect
    && String(o.status || 'posted').toLowerCase() !== 'void' && !(o.statusTransitions && o.statusTransitions.void_at);
  // Own = confirmed to this unit, OR still open (unmatched/suggested) or
  // confirmed with no unit and referenced by this unit's own PAID ledger rec
  // (a heal whose confirm never landed). A dismissed («Not rent» / Undo) row
  // is never own — a stale ledger reference must not launder a stranger's
  // series (rev 7).
  const ownTxnIds = new Set(Object.entries(cand.u.payments || {})
    .filter(([k, p]) => /^\d{4}-\d{2}$/.test(k) && p && p.status === 'paid' && p.bankTxnId)
    .map(([, p]) => p.bankTxnId));
  const ownLinked = (o) => (ownTxnIds.has(o.id)
      && ['unmatched', 'suggested', 'confirmed'].includes(o.matchState)
      && (!o.matchedUnitId || String(o.matchedUnitId) === String(cand.u.id)))
    || (o.matchState === 'confirmed'
      && (String(o.matchedUnitId || '') === String(cand.u.id) || String(o.autoApplyTargetUnitId || '') === String(cand.u.id))
      && (!o.matchedBuildingId || o.matchedBuildingId === cand.b.id));
  const recent = (ctx && Array.isArray(ctx.recentTxns)) ? ctx.recentTxns : ((ctx && Array.isArray(ctx.pendingTxns)) ? ctx.pendingTxns : []);
  const series = recent.some(o => isLive(o) && !ownLinked(o) && Math.abs(+o.amount - targetCents) <= 1
    && +o.transactedAt < tUnix && +o.transactedAt >= tUnix - 100 * 86400);
  const pending = (ctx && Array.isArray(ctx.pendingTxns)) ? ctx.pendingTxns : [];
  const openForUnit = pending.some(o => isLive(o) && ['unmatched', 'suggested'].includes(o.matchState)
    && String(o.status || 'posted').toLowerCase() === 'posted'
    && +o.transactedAt >= tUnix - 45 * 86400 && +o.transactedAt <= tUnix
    && String(o.matchedUnitId || '') === String(cand.u.id) && (!o.matchedBuildingId || o.matchedBuildingId === cand.b.id));
  if (series || openForUnit || _amountPaidRecentlyByOther(state, cand, targetCents, nowMs)) {
    return { eligible: false, reason: 'ambiguous' };
  }

  // CURRENT-MONTH-ONLY GATE (Tony 2026-05-22): ym < current → past, ym >
  // current → future — both need operator approval (Yardi «Pending Cash
  // Application», AppFolio advance-payment review, Buildium «Apply to past
  // period?», MRI T+0 only).
  const currentYm = _serverCurrentYm();
  if (ym < currentYm) {
    return { eligible: false, reason: 'past-month-needs-manual', candidate: candidate() };
  }
  if (ym > currentYm) {
    return { eligible: false, reason: 'future-month-needs-manual', candidate: candidate() };
  }
  // Entry 89: the money must have ARRIVED in the month it pays. A deposit
  // from an earlier month that reaches the current month through the
  // next-month slot is an advance payment (or a stray deposit): manual.
  if (_txnYm(txn) !== ym) {
    return { eligible: false, reason: 'future-month-needs-manual', candidate: candidate() };
  }
  // Entry 89: an older month of this lease is still open → the operator
  // decides where the money goes (oldest open month offered).
  {
    const pays = cand.u.payments || {};
    let oldestOpen = null;
    for (let back = 6; back >= 1; back--) {
      const d = new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7) - 1 - back, 1));
      const pym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      if (!_ymInLease(cand.u, pym)) continue;
      const p = pays[pym];
      if (p && (p.status === 'paid' || p.status === 'free')) continue;
      oldestOpen = pym;
      break;
    }
    if (oldestOpen) {
      return { eligible: false, reason: 'past-month-needs-manual', candidate: candidate({ ym: oldestOpen }) };
    }
  }
  // Entry 89 / Entry 81: a Stripe rent invoice was issued for this month (or a
  // later one) — it can still collect; a human voids it or marks it paid.
  if (_monthInvoicedViaStripe(cand.u, ym)) {
    return { eligible: false, reason: 'stripe-invoiced' };
  }

  return { eligible: true, candidate: candidate() };
}

// Текущий месяц в формате YYYY-MM (server UTC). Используется как нижняя
// граница для auto-apply: всё что < currentYm = past и требует ручного
// одобрения; всё что > currentYm = future и тоже требует ручного.
function _serverCurrentYm() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

// Группируем методы по family — для consistency check'a. Stripe-family
// covers stripe/stripe-link/stripe-advance (all credit-card flows).
// Bank-family — ach/wire/check/cash (все деньги ушли через банк/наличку).
// Other → other.
// Entry 89: accepts a family name too — _unitPrimaryPaymentMethod returns
// 'bank', and the gate maps it through here again; 'bank' fell to 'other',
// so every bank-paying tenant was a permanent «method-mismatch».
function _methodFamily(m) {
  const s = String(m || '').toLowerCase();
  if (s.startsWith('stripe')) return 'stripe';
  if (['ach', 'wire', 'check', 'cash', 'bank'].includes(s)) return 'bank';
  return 'other';
}

// Entry 89: the payment method a ledger rec carries. Writers that never set
// paidVia/paidMethod still identify themselves: the invoice.paid webhook
// nests stripe.invoiceId, confirmBankMatch sets bankTxnId + source 'bank-feed'.
// Without this a Stripe-webhook tenant read as 'unknown' and a nameless bank
// deposit could auto-apply to them by amount alone (Suite 442, 2026-10-01).
// Precedence: a linked bank txn is direct evidence of where the money came
// from (it wins over a nested invoice id left by a failed charge); a
// webhook-PAID Stripe invoice wins over a paidVia carried forward from the
// previous rec; then the explicit method; then a bare invoice id.
function _recPaymentMethod(p) {
  if (!p) return '';
  const m = String(p.paidMethod || p.paidVia || '').toLowerCase();
  if (m === 'backfill') return m;
  if (p.bankTxnId || p.source === 'bank-feed') return 'ach';
  if (p.stripe && p.stripe.invoiceId && p.stripe.paidAt) return 'stripe';
  if (m) return m;
  if (p.stripe && p.stripe.invoiceId) return 'stripe';
  return '';
}

// Entry 89: YYYY-MM of the bank txn (UTC — prod runs in UTC; the month
// search in _findOldestUnpaidYm uses the same clock there).
function _txnYm(txn) {
  const d = txn && txn.transactedAt ? new Date((+txn.transactedAt) * 1000) : new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

// Entry 89: is ym inside the unit's CURRENT lease window? Records outside it
// belong to a previous tenant (Entry 83 leak) or to a pre-lease month.
function _ymInLease(u, ym) {
  const ls = String(u.leaseStart || u.signed || '').slice(0, 7);
  if (/^\d{4}-\d{2}$/.test(ls) && ym < ls) return false;
  const le = (u.until && !_isMonthToMonth(u)) ? String(u.until).slice(0, 7) : '';
  if (/^\d{4}-\d{2}$/.test(le) && ym > le) return false;
  return true;
}

// Определяет primary payment method для unit по history. Берём последние
// 12 ym-keyed payment records со статусом 'paid', исключаем backfill +
// migration entries (они не дают сигнала про реальный operator habit).
// Возвращает most-common method family ('stripe' | 'bank') или 'unknown'.
// Если есть < 2 записей с явным методом — 'unknown' (без сигнала). Entry 89:
// 'unknown' БЛОКИРУЕТ auto-apply (нужно положительное подтверждение 'bank').
function _unitPrimaryPaymentMethod(u) {
  if (!u || !u.payments) return 'unknown';
  // Entry 89: history is lease-scoped; without an ISO lease start there is no
  // scope (a previous tenant's leaked recs would count) → no signal.
  if (!/^\d{4}-\d{2}-\d{2}/.test(String(u.leaseStart || u.signed || ''))) return 'unknown';
  const payments = Object.entries(u.payments)
    .filter(([k, p]) => /^\d{4}-\d{2}$/.test(k) && p && p.status === 'paid')
    .filter(([k]) => _ymInLease(u, k))   // Entry 89: this tenant's lease only
    .filter(([, p]) => {
      const m = _recPaymentMethod(p);
      // Skip migration backfills (no real-payment signal) и auto-applies
      // (избегаем feedback loop где cron сам себе подтверждает 'bank').
      if (m === 'backfill') return false;
      if (p.autoApplied === true) return false;
      return !!m;
    })
    .sort((a, b) => b[0].localeCompare(a[0]))  // newest-first
    .slice(0, 12);
  if (payments.length < 2) return 'unknown';
  // Count families.
  const counts = { stripe: 0, bank: 0, other: 0 };
  for (const [, p] of payments) {
    const fam = _methodFamily(_recPaymentMethod(p));
    counts[fam] = (counts[fam] || 0) + 1;
  }
  // Most frequent family WINS если он составляет ≥60% от выборки.
  const total = payments.length;
  const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  if (sorted[0][1] / total >= 0.6) return sorted[0][0];
  return 'unknown';
}

// Find oldest unpaid month for this unit, preferring months around the
// bank txn date. Returns YYYY-MM string or null.
function _findOldestUnpaidYm(u, txn) {
  const txnDate = txn.transactedAt
    ? new Date((+txn.transactedAt) * 1000)
    : new Date();
  // Зона поиска: месяц txn, 6 месяцев назад, затем +1 месяц вперёд.
  // Чаще всего рент платится в текущем или предыдущем месяце.
  const leaseStartIso = u.leaseStart || u.signed || null;
  const leaseStart = leaseStartIso ? new Date(leaseStartIso + 'T00:00:00') : null;
  const leaseEnd = (u.until && !_isMonthToMonth(u)) ? new Date(u.until + 'T00:00:00') : null;  // M2M — без потолка
  // Сначала смотрим txn-month, потом предыдущий, потом дальше назад.
  // Сходим с того что bank-txn пришла за тот же или прошлый месяц.
  const candidates = [];
  for (let monthsBack = 0; monthsBack <= 6; monthsBack++) {
    const d = new Date(txnDate.getFullYear(), txnDate.getMonth() - monthsBack, 1);
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    candidates.push(ym);
  }
  // Также look one month forward (для прешплат) — ПОСЛЕДНИМ (Entry 89):
  // unshift ставил следующий месяц первым, и платёж, пришедший 8-го за
  // текущий месяц, предлагался на следующий (Suite 101 NUHS, 09-08 → «Oct»).
  const dF = new Date(txnDate.getFullYear(), txnDate.getMonth() + 1, 1);
  candidates.push(`${dF.getFullYear()}-${String(dF.getMonth() + 1).padStart(2, '0')}`);
  // Применяем фильтры lease window.
  const payments = u.payments || {};
  for (const ym of candidates) {
    const p = payments[ym];
    if (p && p.status === 'paid') continue;  // already paid → skip
    if (p && p.status === 'free') continue;   // waived → skip
    // В пределах lease window?
    if (leaseStart) {
      const ymDate = new Date(+ym.slice(0, 4), +ym.slice(5, 7) - 1, 1);
      const leaseMonthStart = new Date(leaseStart.getFullYear(), leaseStart.getMonth(), 1);
      if (ymDate < leaseMonthStart) continue;
    }
    if (leaseEnd) {
      const ymDate = new Date(+ym.slice(0, 4), +ym.slice(5, 7) - 1, 1);
      const leaseMonthEnd = new Date(leaseEnd.getFullYear(), leaseEnd.getMonth() + 1, 0); // last day of leaseEnd month
      if (ymDate > leaseMonthEnd) continue;
    }
    return ym;
  }
  return null;
}

// Legacy wrapper: если кто-то вызывает старую сигнатуру с (matchResult, txn).
function _isAutoApplyEligible(matchResult, txn) {
  // Не используется новой схемой — оставлено для совместимости/тестов.
  // Возвращает false чтобы случайные вызовы не auto-apply'или.
  return false;
}

// Описание → метод платежа (server-side mirror of _mpmGuessMethodFromDesc).
function _guessMethodFromDescServer(desc) {
  const d = String(desc || '').toLowerCase();
  if (d.includes('check')) return 'check';
  if (d.includes('wire')) return 'wire';
  if (d.includes('ach') || d.includes('transfer') || d.includes('zelle')
      || d.includes('venmo') || d.includes('deposit')) return 'ach';
  if (d.includes('stripe')) return 'stripe';
  return 'other';
}

// Главный auto-apply: запускается после _pullTransactionsForAccount.
// Читает свежепосажённые 'suggested' транзакции, фильтрует по
// _isAutoApplyEligible, и атомарно применяет к u.payments + помечает
// matchState='confirmed' + audit.
async function _autoApplyAfterPoll(fcAccountId) {
  // 1. Read all unmatched + suggested transactions for this account.
  // (Matcher threshold 60 is too strict for `Customer Deposit` style
  // descriptions; we apply our own simpler «exact amount ±$1 + single
  // candidate» rule directly.)
  const col = db.collection(`workspaces/${WORKSPACE_ID}/bankTransactions`);
  const snap = await col
    .where('accountId', '==', fcAccountId)
    .where('matchState', 'in', ['unmatched', 'suggested'])
    .get();
  if (snap.empty) return { applied: 0, skipped: 0, candidates: 0 };

  // 2. Read state for matching + apply target.
  const state = await readWorkspaceState();

  // Global kill-switch (Tony может отключить через Settings).
  if (state?.settings?.autoApplyEnabled === false) {
    return { applied: 0, skipped: snap.size, candidates: snap.size, disabledGlobally: true };
  }

  // 3. Build apply list + deferred-suggestion lists (по reason'у).
  const applies = [];
  const deferred = {
    'past-month-needs-manual':   [],
    'future-month-needs-manual': [],
    'method-mismatch':           [],
  };
  let skipped = 0;
  // Entry 81 heal: a ledger rec that already references this bank txn (an
  // earlier run wrote the payment but its confirm batch never landed) — just
  // confirm the txn. Without this the month now reads paid and the finder
  // would offer the same deposit for ANOTHER month (double-apply).
  const recByTxn = new Map();
  for (const b of state.buildings || []) for (const f of b.floors || []) for (const u of f.units || []) {
    for (const [ym, rec] of Object.entries(u.payments || {})) {
      if (rec && rec.bankTxnId && rec.status === 'paid') recByTxn.set(rec.bankTxnId, { b, f, u, ym, rec });
    }
  }
  const heals = [];
  const firstLook = [];   // Entry 89: first non-eligible outcome → stamped, stays manual
  // Entry 89 rev 4/5: context for the series / open-suggestion checks — the
  // open txns of this account (minus ones a heal is about to confirm) and
  // ALL recent txns of every account, incl. dismissed and superseded links.
  const pendingTxns = snap.docs.map(x => ({ id: x.id, ...x.data() })).filter(t => !recByTxn.has(t.id));
  let recentTxns = pendingTxns;
  try {
    const rs = await col.where('transactedAt', '>=', Math.floor(Date.now() / 1000) - 130 * 86400).get();
    recentTxns = rs.docs.map(x => ({ id: x.id, ...x.data() }));
  } catch (e) {
    logger.warn(`[auto-apply] recent-txn look-back failed (${e.message}) — auto-apply skipped this run`);
    recentTxns = null;
  }
  // Entry 82: on an adopted shared connection, a txn that looks like a
  // movement already stored under the previous FC object (same amount, UTC
  // day ±2) is never auto-applied — ingestion dedupe is not the only net.
  const conn = (state.bankConnections || []).find(x => x.stripeFcAccountId === fcAccountId);
  const prevHorizonDay = conn && conn.adoptedFromFcId && +conn.adoptedHorizonUnix > 0 ? _utcDay(conn.adoptedHorizonUnix) : null;
  let prevIdx = null;
  if (prevHorizonDay !== null && snap.docs.some(d => _utcDay((d.data() || {}).transactedAt) <= prevHorizonDay + 3)) {
    prevIdx = await _loadPrevAccountTxnIndex(conn.adoptedFromFcId, 0);
  }
  for (const d of snap.docs) {
    const txn = { id: d.id, ...d.data() };
    // Operator undid an auto-apply → it stays a manual suggestion for good.
    if (txn.autoApplied === false) { skipped++; continue; }
    if (prevIdx && _utcDay(txn.transactedAt) <= prevHorizonDay + 3
        && _prevIdxNear(prevIdx, txn.amount, _utcDay(txn.transactedAt), 2)) { skipped++; continue; }
    const held = recByTxn.get(txn.id);
    if (held) { heals.push({ docRef: d.ref, txn, held }); continue; }
    // Entry 89: decide ONCE. A txn an earlier run already judged (deferred or
    // skipped) never flips to an auto-apply later — the state it was judged
    // against changes (rent edits, a twin vacated, a month recorded by hand,
    // invoice stamps moving) and the operator already saw a manual outcome.
    const decided = !!(txn.autoApplyEvaluatedAt || txn.autoApplyBlockedReason);
    const check = recentTxns
      ? _findAutoApplyCandidate(state, txn, { pendingTxns, recentTxns })
      : { eligible: false, reason: 'lookback-unavailable' };
    if (!check.eligible && deferred[check.reason] && check.candidate) {
      deferred[check.reason].push({ docRef: d.ref, txn, candidate: check.candidate });
      continue;
    }
    if (!check.eligible) {
      skipped++;
      // A pending (not yet posted) or debit txn is not a judgement — never stamped.
      if (!decided && !['not-posted', 'not-credit', 'lookback-unavailable'].includes(check.reason)) {
        firstLook.push({ docRef: d.ref, outcome: check.reason || 'not-eligible' });
      }
      continue;
    }
    if (decided) { skipped++; continue; }
    const c = check.candidate;
    // Idempotency: skip if already paid.
    const existing = c.u.payments?.[c.ym];
    if (existing && (existing.status === 'paid' || existing.bankTxnId === txn.id)) {
      skipped++; firstLook.push({ docRef: d.ref, outcome: 'month-already-paid' }); continue;
    }
    // Entry 81: a month tied to a Stripe invoice (late/open) needs a human —
    // the invoice must be voided or it can still collect a second time.
    if (_monthHasStripeInvoice(c.u, c.ym, existing)) {
      skipped++; firstLook.push({ docRef: d.ref, outcome: 'stripe-invoice' }); continue;
    }
    applies.push({ docRef: d.ref, txn, candidate: c });
  }

  // 3a. Deferred suggestions: write matchState='suggested' with target
  // metadata + specific matchSource reason, чтобы MPM Payment Suggestions
  // card отрисовал правильный label (🔒 past / 📅 future / 🔀 method-mismatch).
  const deferredCounts = { 'past-month-needs-manual': 0, 'future-month-needs-manual': 0, 'method-mismatch': 0 };
  for (const reason of Object.keys(deferred)) {
    const list = deferred[reason];
    if (!list.length) continue;
    deferredCounts[reason] = list.length;
    const matchSource = reason === 'past-month-needs-manual'   ? 'auto-apply-past-month-deferred'
                       : reason === 'future-month-needs-manual' ? 'auto-apply-future-month-deferred'
                       :                                          'auto-apply-method-mismatch-deferred';
    const SUGGEST_BATCH = 100;
    for (let i = 0; i < list.length; i += SUGGEST_BATCH) {
      const batch = db.batch();
      const slice = list.slice(i, i + SUGGEST_BATCH);
      for (const { docRef, txn, candidate } of slice) {
        const writeFields = {
          ...(txn && (txn.autoApplyEvaluatedAt || txn.autoApplyBlockedReason) ? {} : {
            autoApplyEvaluatedAt: admin.firestore.FieldValue.serverTimestamp(),   // Entry 89: decided once
          }),
          matchState: 'suggested',
          matchedTenantId: candidate.u.id,
          matchedUnitId: candidate.u.id,
          matchedBuildingId: candidate.b.id,
          matchedFloorId: candidate.f.id,
          matchedYm: candidate.ym,
          matchSource,
          suggestedRent: candidate.rentCents / 100,
          autoApplyEligibleAmount: true,
          autoApplyBlockedReason: reason,
        };
        if (reason === 'method-mismatch' && candidate.primaryMethod) {
          writeFields.primaryMethod = candidate.primaryMethod;
          writeFields.incomingMethod = candidate.incomingMethod;
        }
        batch.set(docRef, writeFields, { merge: true });
      }
      await batch.commit();
    }
    logger.info(`[auto-apply] fcAccountId=${fcAccountId}: ${list.length} ${reason} suggestions written for manual review`);
  }

  // Entry 89: stamp the FIRST non-eligible outcome of every newly judged txn
  // (merge, idempotent) so a later run never turns it into an auto-apply.
  for (let i = 0; i < firstLook.length; i += 400) {
    const batch = db.batch();
    for (const { docRef, outcome } of firstLook.slice(i, i + 400)) {
      batch.set(docRef, {
        autoApplyEvaluatedAt: admin.firestore.FieldValue.serverTimestamp(),
        autoApplyFirstOutcome: outcome,
      }, { merge: true });
    }
    await batch.commit();
  }

  const emptyResult = () => ({
    applied: 0,
    healed: 0,
    ledgerWriteFailed: 0,
    skipped,
    candidates: snap.size,
    pastMonthSuggested: deferredCounts['past-month-needs-manual'],
    futureMonthSuggested: deferredCounts['future-month-needs-manual'],
    methodMismatchSuggested: deferredCounts['method-mismatch'],
  });
  if (!applies.length && !heals.length) return emptyResult();

  // 4. Atomic state mutation — write u.payments[ym] для всех applies.
  // FIXES_LOG Entry 81 / §0.2 rules 1+5: under syncBuildingsStrip the building
  // mirror DROPS u.payments (_buildingForV2CF) — the payments collection is
  // the only ledger. Until 2026-10-01 auto-apply wrote nothing durable while
  // marking the bank txn 'confirmed' (Suite 106, $2,250, 2026-09-30). Each
  // rec is captured INSIDE the mutate (reset per txn retry) together with the
  // ledger gate read from the same transactional snapshot (never from a
  // separate read that can fail open); the bank txn is confirmed only after
  // the ledger write is durable.
  let captured = [];
  let alreadyRecorded = new Set();
  let ledgerRequired = _ledgerIsCollectionCF(state);
  if (applies.length) {
    await mutateWorkspaceState((s) => {
      captured = [];
      alreadyRecorded = new Set();
      ledgerRequired = _ledgerIsCollectionCF(s);
      let appliedNow = 0;
      for (const { txn, candidate } of applies) {
        // Re-resolve по id (ссылки могли инвалидироваться после read).
        const b = (s.buildings || []).find(x => x.id === candidate.b.id);
        const f = b?.floors?.find(x => x.id === candidate.f.id);
        const u = f?.units?.find(x => x.id === candidate.u.id);
        if (!u) continue;
        // Re-check idempotency in transaction.
        const existing = u.payments?.[candidate.ym];
        if (existing && (existing.status === 'paid' || existing.bankTxnId === txn.id)) {
          if (existing.bankTxnId === txn.id) alreadyRecorded.add(txn.id);
          continue;
        }
        if (_monthHasStripeInvoice(u, candidate.ym, existing)) continue;
        if (!u.payments) u.payments = {};
        const amountDollars = (+txn.amount || 0) / 100;
        const transactedDate = txn.transactedAt
          ? new Date(txn.transactedAt * 1000).toISOString().slice(0, 10)
          : new Date().toISOString().slice(0, 10);
        const paidVia = _guessMethodFromDescServer(txn.description);
        // Prior non-paid rec (manual pending/late, discount trail) survives:
        // discount fields carried over (DISCOUNT_REC_FIELDS rule), the rest
        // pushed into history (cap 10) like the webhook writers do.
        const history = Array.isArray(existing?.history) ? existing.history.slice() : [];
        if (existing && Object.keys(existing).length) {
          history.push({
            ts: new Date().toISOString(),
            status: existing.status || null,
            amount: existing.amount || 0,
            replacedReason: 'bank-auto-apply',
          });
          while (history.length > 10) history.shift();
        }
        u.payments[candidate.ym] = {
          ..._discountFieldsOf(existing),
          status: 'paid',
          amount: amountDollars,
          paidVia,
          paidReference: String(txn.description || '').replace(/\s+/g, ' ').trim().slice(0, 80),
          paidAt: transactedDate,
          recordedBy: 'auto-match',
          recordedAt: new Date().toISOString(),
          bankTxnId: txn.id,
          bankPaidAt: transactedDate,
          bankAccountId: txn.accountId || null,
          // Маркеры auto-apply — клиент покажет 🤖 chip + undo button.
          autoApplied: true,
          autoAppliedAt: new Date().toISOString(),
          autoMatchDeltaCents: candidate.delta,
          autoMatchRentCents: candidate.rentCents,
          ...(history.length ? { history } : {}),
        };
        captured.push({ txnId: txn.id, b: b.id, f: f.id, u: u.id, ym: candidate.ym,
          rec: JSON.parse(JSON.stringify(u.payments[candidate.ym])) });
        appliedNow++;
        // Activity-trail (Tony 2026-05-28). Push в u.outreach[] чтобы Unit
        // Activity tab показал auto-apply event рядом с manual-payment
        // событиями. Audit collection write уже происходит ниже в batch
        // (line ~6266) — здесь только outreach. Idempotency через
        // existing-check выше + дополнительный scan по bankTxnId на случай
        // если cron перезапустился после partial commit'а.
        u.outreach = u.outreach || [];
        const hasPriorOutreach = u.outreach.some(
          e => e && e.kind === 'payment' && e.bankTxnId === txn.id
        );
        if (!hasPriorOutreach) {
          u.outreach.push({
            ts: new Date().toISOString(),
            kind: 'payment',
            note: `Bank payment auto-applied · ${candidate.ym} rent · $${amountDollars.toLocaleString()} · ${paidVia} (txn ${(txn.description || '').slice(0, 40)})`,
            by: 'auto-match',
            byEmail: null,
            ym: candidate.ym,
            amount: amountDollars,
            bankTxnId: txn.id,
            bankAccountId: txn.accountId || null,
            paidVia,
            autoApplied: true,
          });
          while (u.outreach.length > 100) u.outreach.shift();
        }
      }
      // Weekly counter для UI badge «Auto-applied N this week».
      if (!s.autoApplyStats) s.autoApplyStats = { totalApplied: 0, last7d: [] };
      s.autoApplyStats.totalApplied = (s.autoApplyStats.totalApplied || 0) + appliedNow;
      s.autoApplyStats.last7d = s.autoApplyStats.last7d || [];
      if (appliedNow) s.autoApplyStats.last7d.push({ at: new Date().toISOString(), count: appliedNow });
      const cutoff = Date.now() - 7 * 86400 * 1000;
      s.autoApplyStats.last7d = s.autoApplyStats.last7d.filter(e => new Date(e.at).getTime() > cutoff);
    });
  }

  // 4a. Ledger write (Entry 81) — transactional, refuses to overwrite a
  // month another source already recorded as paid. A failed/refused write
  // leaves the bank txn unconfirmed (retried next poll; the heal path picks
  // it up once the rec is in the ledger) and its outreach line is removed.
  const durable = new Set(alreadyRecorded);
  const failed = [];
  for (const p of captured) {
    if (!ledgerRequired) { durable.add(p.txnId); continue; }
    try {
      const r = await _writeAutoApplyLedgerV2(p.b, p.f, p.u, p.ym, p.rec, p.txnId);
      if (r === 'conflict') {
        logger.warn(`[auto-apply] ${p.b}/${p.u}/${p.ym} already paid by another source — txn ${p.txnId} left for manual review`);
        failed.push(p);
      } else {
        durable.add(p.txnId);
      }
    } catch (e) {
      logger.error(`[auto-apply] ledger write FAILED ${p.b}/${p.u}/${p.ym} txn ${p.txnId} — bank txn left unconfirmed for retry: ${e.message}`);
      failed.push(p);
    }
  }
  if (failed.length) {
    try {
      const failedIds = new Set(failed.map(p => p.txnId));
      await mutateWorkspaceState((s) => {
        for (const p of failed) {
          const b = (s.buildings || []).find(x => x.id === p.b);
          const f = b?.floors?.find(x => x.id === p.f);
          const u = f?.units?.find(x => x.id === p.u);
          if (!u) continue;
          if (Array.isArray(u.outreach)) {
            u.outreach = u.outreach.filter(e => !(e && e.autoApplied && failedIds.has(e.bankTxnId)));
          }
          const rec = u.payments?.[p.ym];
          if (rec && rec.autoApplied && rec.bankTxnId === p.txnId) delete u.payments[p.ym];
        }
      });
    } catch (e) {
      logger.error(`[auto-apply] compensating cleanup failed: ${e.message}`);
    }
  }
  const confirmedApplies = applies.filter(a => durable.has(a.txn.id));

  // 4b. Heals — rec already in the ledger for this txn (see step 3). One
  // transaction per heal, check-only: the txn must still be unmatched/
  // suggested and not undone, and (ledger mode) the ledger doc must still
  // hold a PAID rec for this txn — never re-written from our snapshot (an
  // undo/delete that landed mid-poll must win).
  const auditCol = db.collection(`workspaces/${WORKSPACE_ID}/audit`);
  let healed = 0;
  for (const h of heals) {
    const { b, f, u, ym, rec } = h.held;
    const auto = !!rec.autoApplied;
    try {
      const ok = await db.runTransaction(async (tx) => {
        const tSnap = await tx.get(h.docRef);
        const t = tSnap.exists ? (tSnap.data() || {}) : null;
        if (!t || !['unmatched', 'suggested'].includes(t.matchState) || t.autoApplied === false) return false;
        if (ledgerRequired) {
          const lSnap = await tx.get(db.doc(`workspaces/${WORKSPACE_ID}/payments/${b.id}__${u.id}__${ym}`));
          const cur = lSnap.exists ? ((lSnap.data() || {}).rec || null) : null;
          if (!cur || cur.bankTxnId !== h.txn.id || cur.status !== 'paid') return false;
        }
        tx.set(h.docRef, {
          matchState: 'confirmed',
          confirmedAt: admin.firestore.FieldValue.serverTimestamp(),
          confirmedBy: auto ? 'auto-match' : (rec.confirmedBy || 'ledger-heal'),
          ...(auto ? { autoApplied: true, autoApplyTargetUnitId: u.id, autoApplyTargetYm: ym } : {}),
        }, { merge: true });
        if (auto) {
          tx.set(auditCol.doc(), {
            action: 'payment.auto-applied',
            ts: admin.firestore.FieldValue.serverTimestamp(),
            actor: 'auto-match',
            bankTxnId: h.txn.id,
            bankAmount: h.txn.amount,
            bankDescription: (h.txn.description || '').slice(0, 200),
            bankAccountId: h.txn.accountId || null,
            unitId: u.id, buildingId: b.id, floorId: f.id, ym,
            deltaCents: rec.autoMatchDeltaCents ?? null,
            rentCents: rec.autoMatchRentCents ?? null,
            healed: true,
          });
        }
        return true;
      });
      if (ok) healed++;
    } catch (e) {
      logger.error(`[auto-apply] heal FAILED txn ${h.txn.id} (${b.id}/${u.id}/${ym}): ${e.message}`);
    }
  }

  // 5. Batch: mark bank txns confirmed + audit log.
  const toConfirm = confirmedApplies.map(a => ({ ...a, auditAction: 'payment.auto-applied', confirmedBy: 'auto-match' }));
  const BATCH_SIZE = 100;
  for (let i = 0; i < toConfirm.length; i += BATCH_SIZE) {
    const batch = db.batch();
    const slice = toConfirm.slice(i, i + BATCH_SIZE);
    for (const { docRef, txn, candidate, auditAction, confirmedBy } of slice) {
      batch.set(docRef, {
        matchState: 'confirmed',
        confirmedAt: admin.firestore.FieldValue.serverTimestamp(),
        confirmedBy,
        ...(auditAction ? {
          autoApplied: true,
          autoApplyTargetUnitId: candidate.u.id,
          autoApplyTargetYm: candidate.ym,
        } : {}),
      }, { merge: true });
      if (!auditAction) continue;
      batch.set(auditCol.doc(), {
        action: auditAction,
        ts: admin.firestore.FieldValue.serverTimestamp(),
        actor: 'auto-match',
        bankTxnId: txn.id,
        bankAmount: txn.amount,
        bankDescription: (txn.description || '').slice(0, 200),
        bankAccountId: txn.accountId || null,
        unitId: candidate.u.id,
        buildingId: candidate.b.id,
        floorId: candidate.f.id,
        ym: candidate.ym,
        deltaCents: candidate.delta,
        rentCents: candidate.rentCents,
      });
    }
    await batch.commit();
  }

  const ledgerWriteFailed = failed.length;
  logger.info(`[auto-apply] fcAccountId=${fcAccountId}: applied=${confirmedApplies.length}/${applies.length} healed=${healed}/${heals.length} ledgerWriteFailed=${ledgerWriteFailed} skipped=${skipped} past=${deferredCounts['past-month-needs-manual']} future=${deferredCounts['future-month-needs-manual']} methodMismatch=${deferredCounts['method-mismatch']} candidates=${snap.size}`);
  return {
    ...emptyResult(),
    applied: confirmedApplies.length,
    healed,
    ledgerWriteFailed,
  };
}

// Read auto-applied history from audit log for UI panel.
// Returns:
//   - applied: список applied events (newest-first), each with undone status
//   - pending: список deferred candidates из bankTransactions, которые
//              cron нашёл but blocked by safety gates (past/future/method).
//              Оператор может одобрить их вручную через MPM.
exports.listAutoAppliedHistory = onCall(
  {timeoutSeconds: 30, memory: '256MiB'},
  async (req) => {
    await requireEditor(req.auth);
    const limit = Math.min(+req.data?.limit || 50, 500);
    const includeUndone = req.data?.includeUndone !== false; // default true
    const auditCol = db.collection(`workspaces/${WORKSPACE_ID}/audit`);
    const bankCol = db.collection(`workspaces/${WORKSPACE_ID}/bankTransactions`);
    // Three queries: applies + undos + pending. Pending — это deferred
    // candidates from auto-apply where matchSource starts with 'auto-
    // apply-' AND matchState='suggested'. Получаем все 'suggested' и
    // фильтруем in-memory (matchSource is not indexed; small set OK).
    const [appliesSnap, undosSnap, suggestedSnap] = await Promise.all([
      auditCol.where('action', '==', 'payment.auto-applied')
              .orderBy('ts', 'desc').limit(limit).get(),
      includeUndone
        ? auditCol.where('action', '==', 'payment.auto-applied.undo')
                  .orderBy('ts', 'desc').limit(limit).get()
        : Promise.resolve({ docs: [] }),
      bankCol.where('matchState', '==', 'suggested').get(),
    ]);
    // Pending — filter to auto-apply deferred only.
    const pending = [];
    suggestedSnap.forEach(d => {
      const t = d.data();
      if (!t.matchSource || !String(t.matchSource).startsWith('auto-apply-')) return;
      pending.push({
        id: d.id,
        bankTxnId: d.id,
        bankAmount: t.amount,
        bankDescription: t.description || '',
        bankAccountId: t.accountId || null,
        transactedAt: t.transactedAt
          ? new Date(t.transactedAt * 1000).toISOString()
          : null,
        unitId: t.matchedUnitId || null,
        buildingId: t.matchedBuildingId || null,
        floorId: t.matchedFloorId || null,
        ym: t.matchedYm || null,
        matchSource: t.matchSource,
        autoApplyBlockedReason: t.autoApplyBlockedReason || null,
        primaryMethod: t.primaryMethod || null,
        incomingMethod: t.incomingMethod || null,
      });
    });
    // Sort pending: newest transactedAt first.
    pending.sort((a, z) => {
      const at = a.transactedAt ? new Date(a.transactedAt).getTime() : 0;
      const zt = z.transactedAt ? new Date(z.transactedAt).getTime() : 0;
      return zt - at;
    });
    // Map undo events by bankTxnId. Multiple undos per bankTxnId
    // могут существовать если cycle (apply → undo → re-apply → undo).
    // Сохраняем ARRAY of undos, потом для каждого apply мэтчим самый
    // ранний undo с ts > apply.ts.
    const undoesByTxn = {};
    undosSnap.docs.forEach(d => {
      const u = d.data();
      if (!u.bankTxnId) return;
      const tsMs = u.ts && u.ts.toMillis ? u.ts.toMillis()
                 : (u.ts && u.ts.toDate ? u.ts.toDate().getTime() : 0);
      if (!undoesByTxn[u.bankTxnId]) undoesByTxn[u.bankTxnId] = [];
      undoesByTxn[u.bankTxnId].push({
        tsMs,
        actor: u.actor || null,
      });
    });
    // Sort undos ascending для каждого bankTxnId (oldest first), чтобы
    // легко найти "первый undo после данного apply".
    Object.values(undoesByTxn).forEach(arr => arr.sort((a, b) => a.tsMs - b.tsMs));
    let actuallyUndoneCount = 0;
    const items = appliesSnap.docs.map(d => {
      const e = d.data();
      const tsMs = e.ts && e.ts.toMillis ? e.ts.toMillis()
                 : (e.ts && e.ts.toDate ? e.ts.toDate().getTime() : 0);
      const ts = tsMs ? new Date(tsMs).toISOString() : null;
      // Find first undo with ts > this apply's ts. If found, this apply
      // was undone. Если нет — apply ЖИВ (даже если есть undo, он мог
      // быть для предыдущего apply того же bankTxnId).
      let undo = null;
      const undosForTxn = e.bankTxnId ? (undoesByTxn[e.bankTxnId] || []) : [];
      for (const u of undosForTxn) {
        if (u.tsMs > tsMs) { undo = u; break; }
      }
      if (undo) actuallyUndoneCount++;
      return {
        id: d.id,
        ts,
        unitId: e.unitId,
        buildingId: e.buildingId,
        floorId: e.floorId,
        ym: e.ym,
        bankTxnId: e.bankTxnId,
        bankAmount: e.bankAmount,
        bankDescription: e.bankDescription,
        bankAccountId: e.bankAccountId,
        deltaCents: e.deltaCents,
        rentCents: e.rentCents,
        undone: !!undo,
        undoneAt: undo ? new Date(undo.tsMs).toISOString() : null,
        undoneBy: undo?.actor || null,
      };
    });
    return {
      items,
      count: items.length,
      totalUndone: actuallyUndoneCount,
      pending,
      pendingCount: pending.length,
    };
  }
);

// Operator manual undo — callable из клиента «↶ Undo auto-apply».
// Откатывает u.payments[ym] → удаляет запись, ставит bank txn обратно
// в 'suggested', пишет audit.
exports.undoAutoAppliedPayment = onCall(
  {timeoutSeconds: 30, memory: '256MiB'},
  async (req) => {
    const {email, role} = await requireEditor(req.auth);
    const { buildingId, floorId, unitId, ym } = req.data || {};
    if (!buildingId || !floorId || !unitId || !ym) {
      throw new HttpsError('invalid-argument', 'buildingId+floorId+unitId+ym required');
    }
    let undone = false;
    let bankTxnId = null;
    let ledgerRequired = false;
    await mutateWorkspaceState((s) => {
      undone = false; bankTxnId = null;          // txn-retry safety
      ledgerRequired = _ledgerIsCollectionCF(s);  // Entry 81: same snapshot, no fail-open read
      const b = (s.buildings || []).find(x => x.id === buildingId);
      const f = b?.floors?.find(x => x.id === floorId);
      const u = f?.units?.find(x => x.id === unitId);
      if (!u) return;
      const p = u.payments?.[ym];
      if (!p) return;
      if (!p.autoApplied) {
        throw new HttpsError('failed-precondition', 'Payment was not auto-applied — use regular unmark instead');
      }
      bankTxnId = p.bankTxnId || null;
      delete u.payments[ym];
      undone = true;
    });
    // Entry 81: the ledger delete, the bank-txn release and the audit row are
    // ONE atomic batch. Separately, a failure between them left either a paid
    // rec with a released txn (re-match = double record) or a confirmed txn
    // with no rec that a retry could no longer find. On failure nothing has
    // changed in the ledger and the operator can simply retry.
    if (undone && (ledgerRequired || bankTxnId)) {
      const batch = db.batch();
      if (ledgerRequired) {
        batch.delete(db.doc(`workspaces/${WORKSPACE_ID}/payments/${buildingId}__${unitId}__${ym}`));
      }
      if (bankTxnId) {
        // Bank txn → suggested (operator может re-match вручную); autoApplied:false
        // keeps auto-apply from re-booking it.
        batch.set(db.doc(`workspaces/${WORKSPACE_ID}/bankTransactions/${bankTxnId}`), {
          matchState: 'suggested',
          confirmedAt: null,
          confirmedBy: null,
          autoApplied: false,
        }, { merge: true });
        batch.set(db.collection(`workspaces/${WORKSPACE_ID}/audit`).doc(), {
          action: 'payment.auto-applied.undo',
          ts: admin.firestore.FieldValue.serverTimestamp(),
          actor: email,
          actorRole: role,
          bankTxnId,
          unitId, buildingId, floorId, ym,
        });
      }
      try {
        await batch.commit();
      } catch (e) {
        logger.error(`[undo-auto-apply] ${buildingId}/${unitId}/${ym}: ${e.message}`);
        throw new HttpsError('unavailable', 'Could not undo — nothing was changed in the ledger. Try again.');
      }
    }
    return { undone, bankTxnId };
  }
);

// Re-run the matcher across all unmatched/suggested transactions.
// Called by the operator after editing tenants (e.g. fixing a typo
// in company name) so old transactions get a fresh chance.
exports.runBankFeedMatcher = onCall(
  {timeoutSeconds: 120, memory: '512MiB'},
  async (req) => {
    await requireEditor(req.auth);
    const state = await readWorkspaceState();
    const col = db.collection(`workspaces/${WORKSPACE_ID}/bankTransactions`);
    const snap = await col
      .where('matchState', 'in', ['unmatched', 'suggested'])
      .get();
    let updated = 0, suggested = 0;
    const batch = db.batch();
    for (const d of snap.docs) {
      const txn = d.data();
      const m = _matchTransaction(state, txn);
      if (m) {
        batch.set(d.ref, {
          ...m,
          matchState: 'suggested',
          matcherRunAt: admin.firestore.FieldValue.serverTimestamp(),
        }, { merge: true });
        suggested++;
      } else if (txn.matchState === 'suggested') {
        // Was suggested before but no longer matches anyone → revert.
        batch.set(d.ref, {
          matchState: 'unmatched',
          matchedTenantId: null,
          matchedUnitId: null,
          matchedYm: null,
          matchScore: null,
          suggestedRent: null,
        }, { merge: true });
      }
      updated++;
    }
    if (updated) await batch.commit();
    logger.info(`[bank-feed] matcher ran: ${updated} txns reviewed, ${suggested} suggestions`);
    return { reviewed: updated, suggested };
  }
);

// Lightweight read for the Bank Activity panel.
exports.listBankTransactions = onCall(
  {timeoutSeconds: 30, memory: '256MiB'},
  async (req) => {
    await requireEditor(req.auth);
    const filter = req.data?.filter || 'pending';   // 'pending' | 'all' | 'confirmed' | 'dismissed'
    // Cap at 2000 — operator wants to see at least 12 months of activity in
    // one shot, and a busy property's monthly volume can easily exceed 100
    // transactions, so the original 500 cap was clipping ~half the year off
    // the queue. Firestore's where('in') + sort-in-JS approach scales fine
    // up to a few thousand docs (workspace's bank-txn collection is bounded).
    const limit = Math.min(+req.data?.limit || 200, 2000);
    const col = db.collection(`workspaces/${WORKSPACE_ID}/bankTransactions`);
    let q = col;
    if (filter === 'pending') {
      q = q.where('matchState', 'in', ['unmatched', 'suggested']);
    } else if (filter === 'confirmed') {
      q = q.where('matchState', '==', 'confirmed');
    } else if (filter === 'dismissed') {
      q = q.where('matchState', '==', 'dismissed');
    }
    // Sort + limit in JS to avoid composite-index requirements.
    const snap = await q.get();
    const items = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    items.sort((a, b) => (b.transactedAt || 0) - (a.transactedAt || 0));
    return { items: items.slice(0, limit) };
  }
);

// Suggest bank transactions to attach to a specific lease/month inside the
// "Record Manual Payment" modal. Filters server-side so the modal pulls a
// short list of plausible matches instead of all 300+ pending rows.
//
// Inputs (req.data):
//   ym                 'YYYY-MM' — the billing month the operator picked
//   amountCents        target amount in cents (the modal's expected rent)
//   amountTolerancePct ±N% window around amountCents (default 15)
//   dateRangeDays      ±N days window around the billing month (default 30)
//   accountIds         optional whitelist of bank-account ids; empty = all
//   includeStates      ['unmatched','suggested'] by default — operator
//                      almost never wants 'confirmed' here, but allow override
//   limit              up to 25
//
// Output: { items: [...txns sorted by amount-distance then date-distance] }
exports.listBankTransactionsForUnit = onCall(
  {timeoutSeconds: 30, memory: '256MiB'},
  async (req) => {
    await requireEditor(req.auth);
    const ym = String(req.data?.ym || '');
    if (!/^\d{4}-\d{2}$/.test(ym)) {
      throw new HttpsError('invalid-argument', 'ym (YYYY-MM) required');
    }
    const targetCents = +req.data?.amountCents || 0;
    const tolPct = Math.max(0, Math.min(100, +req.data?.amountTolerancePct || 15));
    // includeAllStates=true (передаётся из Browse-all-transactions модалки)
    // снимает все «продуктовые» фильтры — оператор хочет видеть АБСОЛЮТНО
    // всё на счёте, чтобы вручную сматчить то, что автомат пропустил.
    // В этом режиме поднимаем cap'ы на range/limit и отключаем
    // matchState/debit/amount фильтры. Дефолты для inline-suggestions
    // (узкие лимиты 25/120d) сохраняются для всех остальных вызовов.
    const includeAllStates = !!req.data?.includeAllStates;
    const rangeDays = includeAllStates
      ? Math.max(1, Math.min(800, +req.data?.dateRangeDays || 90))
      : Math.max(1, Math.min(120, +req.data?.dateRangeDays || 30));
    const accountIds = Array.isArray(req.data?.accountIds) ? req.data.accountIds.filter(Boolean) : [];
    const includeStates = Array.isArray(req.data?.includeStates) && req.data.includeStates.length
      ? req.data.includeStates : ['unmatched', 'suggested'];
    const limit = includeAllStates
      ? Math.max(1, Math.min(500, +req.data?.limit || 100))
      : Math.max(1, Math.min(25, +req.data?.limit || 10));

    // Compute the date window: month-of-ym ± rangeDays. Anchored at the
    // start of `ym` and the end of `ym` so a January query gets December
    // 15 → February 14 by default (covers "rent paid early" + "paid late").
    const monthStart = Math.floor(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7) - 1, 1) / 1000);
    const monthEnd = Math.floor(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7), 1) / 1000) - 1;
    const fromUnix = monthStart - rangeDays * 86400;
    const toUnix = monthEnd + rangeDays * 86400;

    const col = db.collection(`workspaces/${WORKSPACE_ID}/bankTransactions`);
    // В browse-режиме НЕ фильтруем по matchState — оператор хочет видеть
    // даже уже подтверждённые/смэтченные строки. Иначе — узкая выборка.
    const snap = includeAllStates
      ? await col.get()
      : await col.where('matchState', 'in', includeStates).get();

    const tolCents = targetCents > 0 ? Math.max(2000, Math.round(targetCents * tolPct / 100)) : Infinity;
    const rows = [];
    for (const d of snap.docs) {
      const t = d.data();
      // В browse-режиме показываем дебиты тоже — оператор просил «все
      // транзакции». В suggestion-режиме — только credits (rent = credit).
      if (!includeAllStates && !(+t.amount > 0)) continue;
      // Account whitelist (when provided).
      if (accountIds.length && !accountIds.includes(t.accountId)) continue;
      // Date window — skip transactions with no transactedAt rather than
      // include-and-confuse-the-operator.
      if (!t.transactedAt || t.transactedAt < fromUnix || t.transactedAt > toUnix) continue;
      // Amount window — пропускаем только в suggestion-режиме. В browse
      // tolPct приходит =100 от клиента, так что эффективно тоже отключено.
      if (!includeAllStates && targetCents > 0 && Math.abs(+t.amount - targetCents) > tolCents) continue;
      rows.push({ id: d.id, ...t });
    }

    // Rank: closest amount first, then closest to the middle of the month.
    const monthMid = (monthStart + monthEnd) / 2;
    rows.sort((a, b) => {
      const aAmt = targetCents > 0 ? Math.abs(+a.amount - targetCents) : 0;
      const bAmt = targetCents > 0 ? Math.abs(+b.amount - targetCents) : 0;
      if (aAmt !== bAmt) return aAmt - bAmt;
      const aDt = Math.abs((a.transactedAt || 0) - monthMid);
      const bDt = Math.abs((b.transactedAt || 0) - monthMid);
      return aDt - bDt;
    });
    return { items: rows.slice(0, limit) };
  }
);

// =========================================================================
// Lightweight bank-sync health summary (Tony 2026-05-28, FIXES_LOG Entry 32)
// =========================================================================
// Возвращает newestUnix = transacted_at самой свежей кэшированной
// транзакции (по всем accountId, всем matchState, всем суммам).
// Используется клиентским `_checkBankSyncHealth` для расчёта daysStale
// и решения показывать ли red banner «Bank sync is N days behind».
//
// Раньше клиент звал `listBankTransactionsForUnit` с дефолтами, и тот
// фильтровал по matchState ∈ {unmatched, suggested}, по credit-only,
// сортировал по «closest to amount» (не по дате) и обрезал limit=5.
// После того как auto-apply auto-confirmed часть новых транзакций,
// они выпадали из выборки → health-check видел старую дату → banner
// не исчезал даже после удачного poll'а.
//
// Этот CF делает простой `orderBy('transactedAt','desc').limit(1)` —
// один документ из Firestore (single-field index = автоматический,
// composite не нужен). Дёшево и корректно.
// =========================================================================
exports.getBankSyncHealthSummary = onCall(
  {timeoutSeconds: 30, memory: '256MiB'},
  async (req) => {
    await requireEditor(req.auth);
    const col = db.collection(`workspaces/${WORKSPACE_ID}/bankTransactions`);
    const snap = await col.orderBy('transactedAt', 'desc').limit(1).get();
    if (snap.empty) return { newestUnix: 0 };
    const t = snap.docs[0].data() || {};
    return { newestUnix: +t.transactedAt || 0 };
  }
);

// =========================================================================
// Cleanup orphan bank transactions (Tony 2026-05-21 phantom incident)
// =========================================================================
// КРИТИЧЕСКАЯ ФИНАНСОВАЯ КОМАНДА. После reconnect'а банка (Stripe
// Financial Connections выдает новый fc_account_id) backfill пуллит
// историю депозитов с НОВЫМИ Stripe transaction IDs, но docs от
// disconnected account остаются в `bankTransactions` — server-side
// dedupe только по `t.id` не ловит их. Operator видит DOUBLE rows
// одного реального депозита (Tony incident 2026-05-21: 4/20 + 4/21
// для одного $13,318.33).
//
// Эта функция удаляет ВСЕ docs из `bankTransactions` чьи accountId
// нет в state.bankConnections.active. Каждое удаление пишет audit
// entry в workspaces/{ws}/audit с полным snapshot'ом удалённого doc'а
// чтобы можно было recover'ить если что.
//
// Inputs:
//   dryRun: bool (default true) — если true, ничего не удаляет, только
//     возвращает список того что бы удалилось.
// Output:
//   { activeAccountIds, orphanAccountIds, deleted, kept, sampleOrphan }
// =========================================================================
exports.cleanupOrphanBankTransactions = onCall(
  {timeoutSeconds: 300, memory: '512MiB'},
  async (req) => {
    const {role, email} = await requireEditor(req.auth);
    // Только root-admin может делать financial cleanup.
    if (!await _isRootAdmin(email)) {
      throw new HttpsError('permission-denied', 'Root admin only — financial cleanup is destructive');
    }
    const dryRun = req.data?.dryRun !== false;  // default true (safety)
    // Targeting:
    //   targetAccountIds: string[] — если задан, удаляем ТОЛЬКО эти
    //     accountId'ы (точный whitelist). Это самый безопасный режим —
    //     оператор явно указывает что нукать. Используется в обычном
    //     workflow.
    //   targetPrefix: string — fallback (например 'fca_'), удаляет все
    //     accountId'ы не в active которые начинаются с этого префикса.
    //     ВАЖНО: 'import:*' (CSV) НИКОГДА не удаляются автоматически —
    //     это операторская data, не Stripe FC orphans.
    const targetAccountIds = Array.isArray(req.data?.targetAccountIds)
      ? req.data.targetAccountIds.filter(Boolean)
      : null;
    const targetPrefix = typeof req.data?.targetPrefix === 'string'
      ? req.data.targetPrefix
      : 'fca_';  // безопасный default — только Stripe FC

    // 1. Resolve active accountIds from state.
    const state = await readWorkspaceState();
    const activeAccountIds = new Set(
      (state.bankConnections || [])
        .filter(c => c.status === 'active' && c.stripeFcAccountId)
        .map(c => c.stripeFcAccountId)
    );

    // 2. Scan all bankTransactions.
    const col = db.collection(`workspaces/${WORKSPACE_ID}/bankTransactions`);
    const snap = await col.get();
    const orphanDocs = [];
    const orphanAccountIds = new Set();
    let kept = 0;
    snap.forEach(d => {
      const t = d.data();
      const acct = t.accountId || null;
      if (!acct || activeAccountIds.has(acct)) {
        kept++;
        return;
      }
      // Безопасность: либо whitelist режим, либо prefix-режим.
      // Whitelist выигрывает если задан (operator явно указал что нукать).
      const matchesWhitelist = targetAccountIds && targetAccountIds.includes(acct);
      const matchesPrefix = !targetAccountIds && targetPrefix && acct.startsWith(targetPrefix);
      if (!matchesWhitelist && !matchesPrefix) {
        kept++;
        return;
      }
      orphanDocs.push({ docId: d.id, ...t });
      orphanAccountIds.add(acct);
    });

    if (dryRun) {
      return {
        dryRun: true,
        activeAccountIds: Array.from(activeAccountIds),
        orphanAccountIds: Array.from(orphanAccountIds),
        wouldDelete: orphanDocs.length,
        wouldKeep: kept,
        sampleOrphan: orphanDocs.slice(0, 3).map(t => ({
          docId: t.docId, accountId: t.accountId, amount: t.amount,
          description: (t.description || '').slice(0, 60),
          transactedAt: t.transactedAt,
        })),
      };
    }

    // 3. Actually delete + audit. Batched by 100 (Firestore cap 500).
    const auditCol = db.collection(`workspaces/${WORKSPACE_ID}/audit`);
    let deleted = 0;
    const BATCH_SIZE = 100;
    for (let i = 0; i < orphanDocs.length; i += BATCH_SIZE) {
      const batch = db.batch();
      const slice = orphanDocs.slice(i, i + BATCH_SIZE);
      for (const t of slice) {
        batch.delete(col.doc(t.docId));
        batch.set(auditCol.doc(), {
          action: 'bank.txn.orphan-cleanup',
          ts: admin.firestore.FieldValue.serverTimestamp(),
          actor: email,
          actorRole: role,
          deletedDocId: t.docId,
          deletedDoc: {
            accountId: t.accountId || null,
            amount: t.amount || null,
            description: (t.description || '').slice(0, 200),
            transactedAt: t.transactedAt || null,
            status: t.status || null,
            matchState: t.matchState || null,
            seenAt: t.seenAt || null,
          },
          reason: 'accountId not in state.bankConnections.active (orphan after Stripe FC reconnect)',
        });
      }
      await batch.commit();
      deleted += slice.length;
    }

    return {
      dryRun: false,
      activeAccountIds: Array.from(activeAccountIds),
      orphanAccountIds: Array.from(orphanAccountIds),
      deleted,
      kept,
    };
  }
);

// Operator-supplied bank statements (CSV / XLSX / OFX / QFX / QBO).
// Used when Stripe Financial Connections + the bank only expose ~90 days
// of history but the operator needs older months (Capital One typically
// caps at 90d via Stripe FC). Items are written into the same
// bankTransactions collection as Stripe-pulled rows so the matcher,
// "Bank Activity" panel, and "Record Manual Payment" suggestions all
// pick them up uniformly.
//
// Inputs (req.data):
//   items: [{ date: 'YYYY-MM-DD', amountCents: number (negative=debit),
//             description: string, externalId?: string }]
//   sourceLabel: string (e.g. "Capital One CSV - 2026-05-03 12:34")
//                — becomes accountId 'import:csv:<sourceLabel>' so
//                  imported rows are visually distinguishable from Stripe
//   runMatcher: bool — run inline matcher over each new credit row
//   accountTag?: string — short label (e.g. 'Capital One …5709') for UI
//
// Dedup: each row gets a deterministic doc-id of
//   imp_<first 16 hex chars of sha1(date|amountCents|description)>
// so re-importing the same statement is a no-op (Firestore merge:true
// replays the same id, count surfaces in `skipped`).
exports.importBankTransactions = onCall(
  {timeoutSeconds: 120, memory: '512MiB'},
  async (req) => {
    await requireEditor(req.auth);
    const items = Array.isArray(req.data?.items) ? req.data.items : [];
    if (!items.length) {
      throw new HttpsError('invalid-argument', 'items[] is required');
    }
    if (items.length > 5000) {
      throw new HttpsError('invalid-argument', 'max 5000 rows per import');
    }
    const sourceLabel = String(req.data?.sourceLabel || 'manual-import').slice(0, 120);
    const accountTag = String(req.data?.accountTag || '').slice(0, 80);
    const runMatcher = req.data?.runMatcher !== false;            // default true
    const accountId = `import:${sourceLabel.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 100)}`;

    const crypto = require('crypto');
    const state = runMatcher ? await readWorkspaceState() : null;
    const col = db.collection(`workspaces/${WORKSPACE_ID}/bankTransactions`);

    // Day-clamp: any date already covered by an existing transaction (Stripe
    // pull or earlier import) is treated as "fully accounted for" and rows
    // for that day get dropped from this import. Operator's call: they don't
    // want overlap with Stripe's window double-counted just because the
    // descriptions differ. Pull the distinct date set once up front.
    const existingDates = new Set();
    {
      const snap = await col.select('transactedAt').get();
      for (const d of snap.docs) {
        const ts = d.get('transactedAt');
        if (!ts) continue;
        existingDates.add(new Date(ts * 1000).toISOString().slice(0, 10));
      }
    }

    let scanned = 0, written = 0, skipped = 0, suggested = 0, malformed = 0, clamped = 0;
    let batch = db.batch();
    let inBatch = 0;
    const seenIds = new Set();   // intra-batch dedup

    for (const raw of items) {
      scanned++;
      const date = String(raw?.date || '').trim();
      const desc = String(raw?.description || '').trim();
      const amt = Math.round(+raw?.amountCents);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(amt) || amt === 0) {
        malformed++;
        continue;
      }
      // Day-clamp: skip if any existing transaction (Stripe or imported)
      // already covers this day.
      if (existingDates.has(date)) { clamped++; continue; }

      const transactedAt = Math.floor(new Date(date + 'T12:00:00Z').getTime() / 1000);
      if (!Number.isFinite(transactedAt)) { malformed++; continue; }

      const hashSrc = `${date}|${amt}|${desc.toLowerCase()}`;
      const hash = crypto.createHash('sha1').update(hashSrc).digest('hex').slice(0, 16);
      const docId = `imp_${hash}`;
      if (seenIds.has(docId)) { skipped++; continue; }    // dup within file
      seenIds.add(docId);

      // Pre-check existing by id — catches the rare case where a row's day
      // wasn't covered yet but it duplicates a previously-imported hash.
      const existing = await col.doc(docId).get();
      if (existing.exists) { skipped++; continue; }

      const baseDoc = {
        id: docId,
        accountId,
        accountTag: accountTag || null,
        amount: amt,
        currency: 'usd',
        description: desc || '(imported)',
        transactedAt,
        statusTransitions: null,
        status: 'posted',
        seenAt: admin.firestore.FieldValue.serverTimestamp(),
        importedAt: admin.firestore.FieldValue.serverTimestamp(),
        importedBy: req.auth?.uid || null,
        importSource: sourceLabel,
        matchState: 'unmatched',
        matchedTenantId: null,
        matchedUnitId: null,
        matchedYm: null,
        checkImageUrl: null,
      };

      if (runMatcher && state) {
        const m = _matchTransaction(state, baseDoc);
        if (m) {
          Object.assign(baseDoc, m, { matchState: 'suggested' });
          suggested++;
        }
      }

      batch.set(col.doc(docId), baseDoc, { merge: true });
      written++;
      inBatch++;
      // Firestore caps writes at 500 per batch — flush at 400 to stay safe.
      if (inBatch >= 400) {
        await batch.commit();
        batch = db.batch();
        inBatch = 0;
      }
    }
    if (inBatch > 0) await batch.commit();

    logger.info(`[bank-feed] import "${sourceLabel}": scanned=${scanned} written=${written} skipped=${skipped} clamped=${clamped} suggested=${suggested} malformed=${malformed}`);
    return { scanned, written, skipped, clamped, suggested, malformed };
  }
);

// Confirm a suggested match (or apply an operator override). Optionally
// records the rent payment in state.
exports.confirmBankMatch = onCall(
  {timeoutSeconds: 60, memory: '256MiB'},
  async (req) => {
    await requireEditor(req.auth);
    const txnId = String(req.data?.txnId || '');
    const unitId = String(req.data?.unitId || '');
    const ym = String(req.data?.ym || '');
    // Entry 85: optional buildingId — suite numbers repeat across buildings
    // and the unit lookup below otherwise takes the FIRST match.
    const buildingIdIn = req.data?.buildingId ? String(req.data.buildingId) : null;
    const isDeposit = ym === 'deposit';
    const recordPayment = req.data?.recordPayment !== false;   // default true
    if (!txnId || !unitId || !(isDeposit || /^\d{4}-\d{2}$/.test(ym))) {
      throw new HttpsError('invalid-argument', 'txnId, unitId, ym (YYYY-MM or "deposit") required');
    }
    const ref = db.doc(`workspaces/${WORKSPACE_ID}/bankTransactions/${txnId}`);
    const snap = await ref.get();
    if (!snap.exists) throw new HttpsError('not-found', 'transaction not found');
    const txn = snap.data();
    const operatorEmail = (req.auth?.token?.email || '').toLowerCase();

    // Захватываем buildingId/floorId внутри mutate для последующего v2-mirror
    // (исходный цикл искал юнит ТОЛЬКО по unitId — building/floor не были в
    // области видимости снаружи). Сбрасываем в начале каждой попытки txn —
    // Firestore транзакции могут повториться при contention.
    // Entry 70 / audit P0 2026-07-03: сам rec тоже захватываем внутри mutate —
    // post-mutate re-read под strip рехидрировался из ещё-не-обновлённой
    // коллекции и молча зеркалил старый rec (или пропускал зеркало).
    // Entry 85: ledger gate from the SAME snapshot (never a separate read that
    // can fail open) and the ledger write happens BEFORE the txn is confirmed
    // and throws on failure (§0.2 rule 5) — a confirmed txn with no ledger
    // record is a silently lost payment.
    let capturedB = null;
    let capturedF = null;
    let capturedRec = null;
    let ledgerRequired = false;
    if (recordPayment) {
      await mutateWorkspaceState((s) => {
        capturedB = null; capturedF = null; capturedRec = null;
        ledgerRequired = _ledgerIsCollectionCF(s);
        outer: for (const b of s.buildings || []) {
          if (buildingIdIn && b.id !== buildingIdIn) continue;
          for (const f of b.floors || []) {
            for (const u of f.units || []) {
              if (u.id !== unitId) continue;
              capturedB = b.id;
              capturedF = f.id;
              u.payments = u.payments || {};
              const existing = u.payments[ym] || {};
              const paidAtIso = new Date(txn.transactedAt ? txn.transactedAt * 1000 : Date.now()).toISOString();
              if (isDeposit) {
                // A deposit received by bank transfer: a clean record; whatever
                // stood there (e.g. a deposit carried from another suite) goes
                // into history, never silently merged into the new one.
                const history = Array.isArray(existing.history) ? existing.history.slice() : [];
                if (Object.keys(existing).length) {
                  history.push({
                    ts: new Date().toISOString(), status: existing.status || null, amount: existing.amount || 0,
                    paidVia: existing.paidVia || null, note: existing.note || null, replacedReason: 'bank-deposit-confirmed',
                  });
                  while (history.length > 10) history.shift();
                }
                u.payments.deposit = {
                  status: 'paid',
                  amount: Math.abs(txn.amount) / 100,
                  paidAt: paidAtIso,
                  paidVia: 'bank',
                  source: 'bank-feed',
                  bankTxnId: txnId,
                  confirmedBy: operatorEmail,
                  ...(history.length ? { history } : {}),
                };
                // Keep the deposit stamp consistent, unless it points at a real
                // Stripe invoice (that one must be voided/settled in Stripe).
                u.stripe = u.stripe || {};
                if (!u.stripe.depositInvoice || !u.stripe.depositInvoice.invoiceId) {
                  u.stripe.depositInvoice = {
                    status: 'paid', amount: Math.abs(txn.amount) / 100,
                    paidAt: txn.transactedAt ? txn.transactedAt * 1000 : Date.now(),
                    paidVia: 'bank', bankTxnId: txnId,
                  };
                }
              } else {
                u.payments[ym] = {
                  ...existing,
                  status: 'paid',
                  paidAt: paidAtIso,
                  amount: Math.abs(txn.amount) / 100,
                  source: 'bank-feed',
                  bankTxnId: txnId,
                  confirmedBy: operatorEmail,
                };
              }
              // Entry 70: захват свежезаписанного rec для зеркала после commit'а.
              capturedRec = JSON.parse(JSON.stringify(u.payments[ym]));
              break outer;
            }
          }
        }
      });
      if (!capturedB || !capturedRec) {
        throw new HttpsError('not-found', `Unit ${buildingIdIn ? buildingIdIn + '/' : ''}${unitId} not found — nothing recorded`);
      }
      // Phase 1 dual-write — зеркалим bank-confirmed payment в v2-коллекцию.
      if (ledgerRequired) {
        try {
          await _writePaymentV2(capturedB, capturedF, unitId, ym, capturedRec);
        } catch (e) {
          logger.error(`[mirror-v2:bank-feed] ${capturedB}/${unitId}/${ym}: ${e.message}`);
          throw new HttpsError('unavailable', 'Could not record the payment in the ledger — the bank transaction was left unconfirmed. Try again.');
        }
      }
    }

    await ref.set({
      matchState: 'confirmed',
      matchedUnitId: unitId,
      matchedTenantId: unitId,
      matchedYm: ym,
      ...(capturedB ? { matchedBuildingId: capturedB } : {}),
      confirmedAt: admin.firestore.FieldValue.serverTimestamp(),
      confirmedBy: operatorEmail,
    }, { merge: true });

    logger.info(`[bank-feed] confirmed txn ${txnId} → unit ${capturedB || '?'}/${unitId} ym ${ym} (paymentRecorded=${recordPayment})`);
    return { ok: true, buildingId: capturedB, floorId: capturedF };
  }
);

// Operator marks transaction as not-a-rent-payment (refund, transfer,
// vendor payment, etc.). It stops appearing in the pending list.
exports.dismissBankMatch = onCall(
  {timeoutSeconds: 30},
  async (req) => {
    await requireEditor(req.auth);
    const txnId = String(req.data?.txnId || '');
    if (!txnId) throw new HttpsError('invalid-argument', 'txnId required');
    const ref = db.doc(`workspaces/${WORKSPACE_ID}/bankTransactions/${txnId}`);
    const operatorEmail = (req.auth?.token?.email || '').toLowerCase();
    await ref.set({
      matchState: 'dismissed',
      dismissedAt: admin.firestore.FieldValue.serverTimestamp(),
      dismissedBy: operatorEmail,
    }, { merge: true });
    return { ok: true };
  }
);

// ============================================================================
// DocuSign JWT-grant proxy (FIXES_LOG Entry 20 — 2026-05-17)
// ============================================================================
// Replaces the browser OAuth + localStorage-tokens flow. JWT private key lives
// in Secret Manager; browser NEVER sees raw tokens. Solves:
//   1. Manager permission bug: previously only admin could read tokens from
//      Firestore /workspaces/{id}/integrations/docusign (firestore.rules:256).
//      Managers got "DocuSign not connected" toast. Now manager invokes CF;
//      CF holds tokens server-side; rules don't gate it.
//   2. 30-day re-authorize bug: Auth Code refresh tokens expired after 30
//      days. JWT grant has consent_for_life — server mints fresh access
//      tokens via signed JWT assertions, no human in the loop.
//
// Config doc at workspaces/{id}/integrations/docusign:
//   { integrationKey, userId, apiAccountId, baseUri, oauthHost, env,
//     authMode: 'jwt', consentedAt, consentedBy }
// Audit log at workspaces/{id}/docusign_log/{autoId}.

const DOCUSIGN_PRIVATE_KEY = defineSecret('DOCUSIGN_PRIVATE_KEY');

// In-memory access-token cache (per CF instance). DocuSign JWT access tokens
// live for 1 hour by default. We refresh 60s early to avoid mid-call expiry.
let _dsTokenCache = null;

async function _dsLoadConfig() {
  const snap = await db.doc(`workspaces/${WORKSPACE_ID}/integrations/docusign`).get();
  if (!snap.exists) {
    throw new HttpsError('failed-precondition',
      'DocuSign config missing — admin must run /init DocuSign JWT setup');
  }
  const cfg = snap.data() || {};
  if (cfg.authMode !== 'jwt') {
    throw new HttpsError('failed-precondition',
      `DocuSign config authMode is "${cfg.authMode || '(unset)'}", expected "jwt".`);
  }
  if (!cfg.integrationKey || !cfg.userId || !cfg.baseUri || !cfg.oauthHost) {
    throw new HttpsError('failed-precondition',
      'DocuSign config incomplete (need integrationKey, userId, baseUri, oauthHost)');
  }
  if (!cfg.apiAccountId && !cfg.accountId) {
    throw new HttpsError('failed-precondition',
      'DocuSign config missing accountId / apiAccountId');
  }
  return cfg;
}

async function _dsGetAccessToken() {
  if (_dsTokenCache && _dsTokenCache.expiresAt > Date.now() + 60_000) {
    return _dsTokenCache;
  }
  const jwt = require('jsonwebtoken');
  const cfg = await _dsLoadConfig();
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: cfg.integrationKey,
    sub: cfg.userId,
    iat: now,
    exp: now + 3600,  // JWT lifetime; DocuSign accepts up to 1 hour
    aud: cfg.oauthHost,  // 'account.docusign.com' for prod, 'account-d.docusign.com' for demo
    scope: 'signature impersonation',
  };
  const privateKey = DOCUSIGN_PRIVATE_KEY.value();
  const assertion = jwt.sign(payload, privateKey, { algorithm: 'RS256' });
  const tokenUrl = `https://${cfg.oauthHost}/oauth/token`;
  const res = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString(),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    logger.error('[docusign:jwt] token exchange failed', { status: res.status, body: txt.slice(0, 500) });
    // Most common cause: consent_required → admin needs to re-run the consent URL.
    if (txt.includes('consent_required')) {
      throw new HttpsError('failed-precondition',
        'DocuSign JWT consent expired — admin must re-grant access via /consent URL');
    }
    throw new HttpsError('internal', `DocuSign JWT token exchange failed (${res.status})`);
  }
  const data = await res.json();
  _dsTokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + ((data.expires_in || 3600) - 60) * 1000,
    baseUri: cfg.baseUri,
    accountId: cfg.apiAccountId || cfg.accountId,
    cfg,
  };
  return _dsTokenCache;
}

// Bypasses Firestore rules — admin SDK call. Verifies caller's workspace role
// for the CF entry point, NOT the underlying API call.
async function _dsAssertCanSendLeases(authContext) {
  if (!authContext || !authContext.uid) {
    throw new HttpsError('unauthenticated', 'Sign in to send leases');
  }
  const snap = await db.doc(`workspaces/${WORKSPACE_ID}/members/${authContext.uid}`).get();
  if (!snap.exists) {
    throw new HttpsError('permission-denied', 'Not a workspace member');
  }
  const m = snap.data() || {};
  if (m.archived) {
    throw new HttpsError('permission-denied', 'Account archived');
  }
  if (m.role !== 'admin' && m.role !== 'manager') {
    throw new HttpsError('permission-denied', `Role "${m.role || 'viewer'}" cannot send leases`);
  }
  return { uid: authContext.uid, email: m.email || authContext.token?.email || null, role: m.role };
}

// Generic DocuSign REST relay. Handles auth header injection + error mapping.
async function _dsApi(path, options = {}) {
  const t = await _dsGetAccessToken();
  const url = `${t.baseUri}/restapi/v2.1/accounts/${t.accountId}${path}`;
  const headers = Object.assign({}, options.headers || {});
  headers['Authorization'] = `Bearer ${t.token}`;
  if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, { method: options.method || 'GET', headers, body: options.body });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    logger.error('[docusign:api] failed', { path, status: res.status, body: txt.slice(0, 1000) });
    throw new HttpsError('internal', `DocuSign API ${path} failed (${res.status}): ${txt.slice(0, 300)}`);
  }
  return res;
}

async function _dsAudit(action, callerInfo, extra) {
  try {
    await db.collection(`workspaces/${WORKSPACE_ID}/docusign_log`).add({
      action,
      callerUid: callerInfo.uid,
      callerEmail: callerInfo.email || null,
      callerRole: callerInfo.role || null,
      at: admin.firestore.FieldValue.serverTimestamp(),
      ...(extra || {}),
    });
  } catch (e) { logger.warn('[docusign:audit] log write failed', e); }
}

// Send envelope. Client builds the full DocuSign payload (template body OR
// inline HTML + recipients/tabs/notification/emailSettings) — CF relays it.
//
// Server-authoritative state write (FIXES_LOG Entry 22, 2026-05-18):
// After DocuSign success, CF ALSO writes the envelope record into
// state.buildings[bid].floors[fid].units[uid].leaseEnvelopes via a
// Firestore transaction. Client used to push it after the CF call, but
// follower tabs (Web Locks FIXES_LOG Entry 16) skip Firestore writes —
// envelope went out, email arrived, but state never reflected it (Suite
// 403, Drew/manager, 2026-05-18 02:27 UTC was the first observed loss).
// Now the write rides on the SERVER side via admin SDK so it can't be
// blocked by tab leadership rules.
/**
 * Проверка и нормализация заявки на аренду от клиента.
 * Возвращает null, если аренду заводить не просили. Бросает — если просили,
 * но данные негодные: молча проглотить нельзя, оператор решит что всё записано.
 *
 * Числа и даты проверяем строго: это деньги и срок договора, а клиент —
 * телефон в чужом офисе, где легко промахнуться по клавиатуре.
 */
function _dsSanitizeTenancy(t) {
  if (t == null) return null;
  if (typeof t !== 'object') throw new HttpsError('invalid-argument', 'tenancy must be an object');
  const str = (v, max, name) => {
    const x = String(v == null ? '' : v).trim();
    if (x.length > max) throw new HttpsError('invalid-argument', `tenancy.${name} is too long`);
    return x;
  };
  const iso = (v, name) => {
    const x = String(v == null ? '' : v).trim();
    if (!x) return '';
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(x);
    // Сверяем обратно по компонентам: new Date('2026-02-31') движок глотает и
    // тихо сдвигает на 3 марта. Срок договора от такой даты поедет молча.
    const d = m && new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    const roundTrips = d && !isNaN(d.getTime())
      && d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
    if (!roundTrips) throw new HttpsError('invalid-argument', `tenancy.${name} must be a real date, YYYY-MM-DD`);
    return x;
  };
  const money = (v, name) => {
    if (v == null || v === '') return 0;
    const n = +v;
    if (!Number.isFinite(n) || n < 0 || n > 10000000) {
      throw new HttpsError('invalid-argument', `tenancy.${name} is out of range`);
    }
    return Math.round(n * 100) / 100;
  };
  // Entry 96: те же нормализаторы, что на десктопе при Save (Entry 95) и в m/ui/lease.js —
  // общий модуль functions/lib/contact.js. Сервер — последний рубеж: «ZEV GLUCK» → «Zev Gluck»
  // (Title Case только для «кричащих» значений, McDonald остаётся), «ZGLUCK@VIVOHC .COM» →
  // «zgluck@vivohc.com» (пробел у точки/@ — опечатка; прочие пробелы и «проза» → отказ),
  // «(347) 563-7418» → «347-563-7418». Лимиты длины — по сырому вводу, как раньше.
  const tenant = _contact.normPersonName(str(t.tenant, 200, 'tenant'));
  const company = _contact.normCompanyName(str(t.company, 200, 'company'));
  if (!tenant && !company) throw new HttpsError('invalid-argument', 'tenancy needs a tenant name or company');
  const email = _contact.normEmail(str(t.email, 254, 'email')).email;
  if (email && !_contact.emailLooksValid(email)) {
    throw new HttpsError('invalid-argument', 'tenancy.email is not a valid address');
  }
  // Гард «email вместо имени» (аудит 2026-08-16): email в tenant/company уезжал
  // в DocuSign recipientName и дальше в клиентские интерфейсы. Имя — в имя,
  // адрес — в tenancy.email. Бросаем, а не чиним молча: оператор должен видеть,
  // куда что вводить (та же политика, что у остальных проверок этой функции).
  const emailish = /[^\s@]+@[^\s@]+\.[^\s@]+/;
  if (emailish.test(tenant) || emailish.test(company)) {
    throw new HttpsError('invalid-argument',
      'tenancy.tenant/company looks like an email address — put the NAME in the name field, the address goes in tenancy.email');
  }
  const leaseStart = iso(t.leaseStart, 'leaseStart');
  const leaseEnd = iso(t.leaseEnd, 'leaseEnd');
  if (leaseStart && leaseEnd && leaseEnd < leaseStart) {
    throw new HttpsError('invalid-argument', 'tenancy.leaseEnd is before leaseStart');
  }
  // Фото документов (права с телефона): ТОЛЬКО ссылки на наш Storage.
  // Путь обязан лежать в workspaces/<ws>/tenantDocs/ — чужой путь/URL отсекается.
  const docs = [];
  if (Array.isArray(t.tenantDocs)) {
    if (t.tenantDocs.length > 4) throw new HttpsError('invalid-argument', 'too many tenantDocs');
    for (const d of t.tenantDocs) {
      if (!d || typeof d !== 'object') continue;
      const storagePath = str(d.storagePath, 220, 'tenantDocs.storagePath');
      const url = str(d.url, 600, 'tenantDocs.url');
      if (!/^workspaces\/[A-Za-z0-9_-]+\/tenantDocs\/[A-Za-z0-9._-]+$/.test(storagePath)) {
        throw new HttpsError('invalid-argument', 'tenantDocs.storagePath is outside tenantDocs/');
      }
      if (!/^https:\/\/firebasestorage\.googleapis\.com\//.test(url)) {
        throw new HttpsError('invalid-argument', 'tenantDocs.url is not Firebase Storage');
      }
      const kind = str(d.kind, 20, 'tenantDocs.kind');
      if (!['dl-front', 'dl-back', 'doc'].includes(kind)) throw new HttpsError('invalid-argument', 'tenantDocs.kind');
      const size = +d.size || 0;
      if (size < 0 || size > 25 * 1024 * 1024) throw new HttpsError('invalid-argument', 'tenantDocs.size');
      docs.push({ kind, url, storagePath, fileName: str(d.fileName, 90, 'tenantDocs.fileName'),
        mime: str(d.mime, 60, 'tenantDocs.mime') || 'image/jpeg', size, addedAt: Date.now() });
    }
  }
  // (docs собраны выше)
  return {
    tenant, company, email,
    tel: _contact.normPhone(str(t.tel, 40, 'tel')),
    leaseStart, leaseEnd,
    contractRent: money(t.contractRent, 'contractRent'),
    deposit: money(t.deposit, 'deposit'),
    tenantDocs: docs,
  };
}

exports.dsSendEnvelope = onCall(
  { secrets: [DOCUSIGN_PRIVATE_KEY], timeoutSeconds: 90 },
  async (request) => {
    const caller = await _dsAssertCanSendLeases(request.auth);
    const { payload, recipientEmail, unitId, buildingId, floorId, envelopeMeta, tenancy } = request.data || {};
    if (!payload || typeof payload !== 'object') {
      throw new HttpsError('invalid-argument', 'payload (envelope body) required');
    }
    if (!recipientEmail) {
      throw new HttpsError('invalid-argument', 'recipientEmail required for audit');
    }
    if (!unitId || !buildingId || !floorId) {
      throw new HttpsError('invalid-argument', 'unitId + buildingId + floorId required for server-authoritative state write');
    }

    // Гард NEW- (прод-аудит 2026-08-16, п.7): placeholder-id юнита не должен
    // попасть в договор DocuSign и в серверную запись аренды.
    if (/^NEW-/.test(String(unitId).trim())) {
      throw new HttpsError('invalid-argument',
        `Unit "${unitId}" is an unsaved placeholder (NEW-…). Give the suite its real number in the editor before sending a lease.`);
    }
    // Мобильный клиент не может писать документ здания (_savedRev-гард), а
    // отправка договора без заведения аренды оставляла юнит свободным: счёт
    // выставить не по кому. Поэтому аренда создаётся ЗДЕСЬ, в той же
    // транзакции, что и запись конверта — половинчатого состояния не будет.
    const safeTenancy = _dsSanitizeTenancy(tenancy);
    // Проверяем занятость ДО обращения к DocuSign. Гард внутри транзакции
    // остаётся (гонка возможна), но без этой проверки конверт уже улетел бы
    // арендатору, а вызов упал — договор на руках, аренды нет, объяснить
    // нечем. Дешевле один лишний чтение состояния.
    if (safeTenancy) {
      try {
        const pre = findUnit(await readWorkspaceState(), { buildingId, floorId, unitId });
        const pu = pre && pre.unit;
        if (pu && (pu.status === 'occupied' || String(pu.tenant || '').trim() || String(pu.company || '').trim())) {
          throw new HttpsError('failed-precondition',
            `Suite ${unitId} already has a tenant. A new lease needs a vacant unit — use the full version for a renewal.`);
        }
      } catch (e) {
        if (e instanceof HttpsError) throw e;
        logger.warn('[docusign:tenancy-precheck] state read failed, relying on the in-transaction guard', { unitId, error: e.message });
      }
    }
    const res = await _dsApi('/envelopes', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const data = await res.json();

    // Build the envelope record that will land in u.leaseEnvelopes. Client
    // may supply additional metadata via envelopeMeta (leaseStart, leaseEnd,
    // rent, mode, recipientName, subject, templateId). Server-authoritative
    // fields (envelopeId, status, sentAt, sentBy) always win.
    const nowIso = new Date().toISOString();
    const envelopeRecord = {
      // Server-authoritative
      envelopeId: data.envelopeId,
      status: data.status || 'sent',
      createdAt: nowIso,
      sentAt: nowIso,
      lastChecked: nowIso,
      sentBy: caller.email || caller.uid,
      sentByUid: caller.uid,
      recipientEmail,
      // Client-supplied (may be undefined)
      recipientName:  (envelopeMeta && envelopeMeta.recipientName)  || null,
      subject:        (envelopeMeta && envelopeMeta.subject)        || payload.emailSubject || null,
      templateId:     (envelopeMeta && envelopeMeta.templateId)     || payload.templateId || null,
      mode:           (envelopeMeta && envelopeMeta.mode)           || (payload.templateId ? 'template' : 'inline'),
      leaseStart:     (envelopeMeta && envelopeMeta.leaseStart)     || null,
      leaseEnd:       (envelopeMeta && envelopeMeta.leaseEnd)       || null,
      rent:           (envelopeMeta && envelopeMeta.rent != null) ? +envelopeMeta.rent : 0,
    };

    // Transactional state push via the shared strip-aware helper.
    // mutateWorkspaceState unwraps the {_rev,...,state:{...}} envelope,
    // rehydrates buildings from the collection when the buildings strip
    // is on, bumps _rev, and mirrors changed buildings back. The previous
    // inline transaction did none of that, so on the wrapped production
    // doc it always threw 'building not found' and the write silently
    // no-oped — clients ran on the local-push fallback since Entry 22.
    let writeOk = false;
    try {
      await mutateWorkspaceState((state) => {
        const found = findUnit(state, { buildingId, floorId, unitId });
        if (!found) throw new Error(`unit ${buildingId}/${floorId}/${unitId} not found in state`);
        const u = found.unit;

        // Idempotency — if we already wrote this envelope (e.g. retry from
        // the same caller), skip. Caller's audit log entry already exists.
        u.leaseEnvelopes = Array.isArray(u.leaseEnvelopes) ? u.leaseEnvelopes : [];
        const dup = u.leaseEnvelopes.find(e => e && (e.envelopeId === data.envelopeId || e.id === data.envelopeId));
        if (dup) return;

        u.leaseEnvelopes.push(envelopeRecord);
        u.currentLeaseEnvelopeId = data.envelopeId;

        // Массив истории создаём ДО обеих записей ниже: на юните без outreach
        // push() уронил бы всю транзакцию, и договор ушёл бы без записи.
        u.outreach = Array.isArray(u.outreach) ? u.outreach : [];

        // --- заведение аренды (только по явной заявке клиента) ---------------
        // ТОЛЬКО на свободный юнит. Живую аренду не перезаписываем никогда:
        // это стёрло бы арендатора, срок и договорную ставку — то есть деньги.
        // Проверка занятости — как на десктопе (MONO:126457): статус ИЛИ
        // непустой tenant/company.
        if (safeTenancy) {
          const busy = u.status === 'occupied' || !!(String(u.tenant || '').trim() || String(u.company || '').trim());
          if (busy) {
            throw new HttpsError('failed-precondition',
              `unit ${unitId} already has a tenant — a new lease needs a vacant unit`);
          }
          u.tenant = safeTenancy.tenant;
          if (safeTenancy.company) u.company = safeTenancy.company;
          if (safeTenancy.email) u.email = safeTenancy.email;
          if (safeTenancy.tel) u.tel = safeTenancy.tel;
          if (safeTenancy.leaseStart) u.leaseStart = safeTenancy.leaseStart;
          if (safeTenancy.leaseEnd) u.leaseEnd = safeTenancy.leaseEnd;
          // contractRent — договорная ставка (MONEY RULE: она бьёт проформу
          // u.rent, которую менять нельзя: это запрашиваемая цена юнита).
          if (safeTenancy.contractRent > 0) u.contractRent = safeTenancy.contractRent;
          if (safeTenancy.deposit > 0) u.deposit = safeTenancy.deposit;
          // Фото документов (права с телефона) — к юниту, в тот же массив,
          // который читает панель Files десктопа и скрепка у имени.
          if (Array.isArray(safeTenancy.tenantDocs) && safeTenancy.tenantDocs.length) {
            u.tenantDocs = (Array.isArray(u.tenantDocs) ? u.tenantDocs : [])
              .concat(safeTenancy.tenantDocs.map((d) => Object.assign({}, d, {
                addedBy: (caller && caller.email) || null,
              })));
          }
          // Пересчёт производной ставки $/ft²/yr (аудит 2026-08-16): запись
          // contractRent без пересчёта оставляла stale rate (формула — как в
          // монолите :75747: monthly*12/sqft, contract бьёт proforma u.rent).
          {
            const monthly = +u.contractRent || +u.rent || 0;
            const sqft = +u.sqft || 0;
            if (monthly > 0 && sqft > 0) u.rate = +(monthly * 12 / sqft).toFixed(2);
          }
          u.status = 'occupied';
          u.outreach.push({
            ts: nowIso,
            kind: 'lease',
            note: `Tenancy started from the phone: ${safeTenancy.tenant || safeTenancy.company}`
              + (safeTenancy.leaseStart ? ` · ${safeTenancy.leaseStart}` : '')
              + (safeTenancy.contractRent > 0 ? ` · $${safeTenancy.contractRent}/mo` : ''),
            by: caller.email || caller.uid,
            byEmail: caller.email || null,
            envelopeId: data.envelopeId,
          });
        }

        // Outreach trail so the Activity Log on the unit panel reflects
        // this send. {kind, note, by} is the shape every client renderer
        // reads (recordOutreach / drawer / Activity Log) — mirror the
        // discount-ledger writer above, including the 100-entry cap.
        u.outreach.push({
          ts: nowIso,
          kind: 'lease',
          note: `DocuSign lease sent to ${recipientEmail} (envelope ${data.envelopeId.slice(0, 8)}…)`,
          by: caller.email || caller.uid,
          byEmail: caller.email || null,
          envelopeId: data.envelopeId,
          recipientEmail,
        });
        while (u.outreach.length > 100) u.outreach.shift();
      // rethrowMirrorFailure — под strip запись живёт в зеркале коллекции;
      // упавший mirror без этого флага вернул бы writeOk=true при реально
      // потерянной записи, и клиентский fallback-push не включился бы.
      }, { rethrowMirrorFailure: true });
      writeOk = true;
    } catch (e) {
      logger.error('[docusign:state-write] failed', { envelopeId: data.envelopeId, unitId, error: e.message });
      // DocuSign envelope is created, audit log gets the failure too — operator
      // can reconcile via _dsReconcileEnvelopes on the client. We do NOT throw
      // here because the envelope physically went out (email reaching tenant);
      // throwing would mislead the operator into thinking nothing happened.
    }

    // Аудит 2026-07-16 (functions-audit): server-authoritative flat-doc бэкап
    // envelope-записи. Раньше при сбое building-зеркала запись не жила НИГДЕ
    // на сервере (под strip коллекция зданий — единственный дом leaseEnvelopes),
    // а bumped _rev тут же затирал клиентскую копию → «лиза ушла, но юнита
    // envelope нет» → повторная отправка → тенант получал ДВА договора. Этот
    // плоский док (idempotent по envelopeId, вне транзакции состояния) даёт
    // _dsReconcileEnvelopes серверный источник для восстановления даже когда
    // зеркало упало и запись потерялась из зданий. Best-effort — не валит send.
    try {
      await db.doc(`workspaces/${WORKSPACE_ID}/docusign_envelopes/${data.envelopeId}`).set({
        _schema: 'v1',
        envelopeId: data.envelopeId,
        buildingId, floorId, unitId,
        record: envelopeRecord,
        stateWriteOk: writeOk,
        _writtenAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    } catch (e2) {
      logger.warn(`[docusign:flat-doc] ${data.envelopeId}: ${e2.message}`);
    }

    await _dsAudit('send', caller, {
      envelopeId: data.envelopeId,
      recipientEmail,
      status: data.status || null,
      hasTemplateId: !!payload.templateId,
      unitId, buildingId, floorId,
      stateWriteOk: writeOk,
    });

    return {
      envelopeId: data.envelopeId,
      status: data.status || 'sent',
      statusDateTime: data.statusDateTime,
      envelopeRecord,
      stateWriteOk: writeOk,
    };
  }
);

// Read envelope (status polling, recipient info, last-checked, etc.).
exports.dsGetEnvelope = onCall(
  { secrets: [DOCUSIGN_PRIVATE_KEY], timeoutSeconds: 30 },
  async (request) => {
    await _dsAssertCanSendLeases(request.auth);
    const { envelopeId } = request.data || {};
    if (!envelopeId) throw new HttpsError('invalid-argument', 'envelopeId required');
    const res = await _dsApi(`/envelopes/${encodeURIComponent(envelopeId)}?include=recipients`);
    return await res.json();
  }
);

// Batch-status — fetch many envelopes by id. Used by lease polling tracker
// to avoid N HTTP round-trips for N envelopes. DocuSign's /envelopes
// endpoint with envelope_ids query supports up to 1000 ids per request.
exports.dsListEnvelopes = onCall(
  { secrets: [DOCUSIGN_PRIVATE_KEY], timeoutSeconds: 60 },
  async (request) => {
    await _dsAssertCanSendLeases(request.auth);
    const { envelopeIds, fromDate } = request.data || {};
    if (!Array.isArray(envelopeIds) || envelopeIds.length === 0) {
      throw new HttpsError('invalid-argument', 'envelopeIds (non-empty array) required');
    }
    const qs = new URLSearchParams({
      envelope_ids: envelopeIds.join(','),
      from_date: fromDate || '2024-01-01',
      include: 'recipients',
    });
    const res = await _dsApi(`/envelopes?${qs.toString()}`);
    const data = await res.json();
    return { envelopes: data.envelopes || [] };
  }
);

// Re-email the signing notification to the recipient.
exports.dsResend = onCall(
  { secrets: [DOCUSIGN_PRIVATE_KEY], timeoutSeconds: 30 },
  async (request) => {
    const caller = await _dsAssertCanSendLeases(request.auth);
    const { envelopeId } = request.data || {};
    if (!envelopeId) throw new HttpsError('invalid-argument', 'envelopeId required');
    await _dsApi(`/envelopes/${encodeURIComponent(envelopeId)}?resend_envelope=true`, {
      method: 'PUT',
      body: JSON.stringify({ status: 'sent' }),
    });
    await _dsAudit('resend', caller, { envelopeId });
    return { ok: true };
  }
);

// Void (cancel) a pending envelope.
exports.dsVoid = onCall(
  { secrets: [DOCUSIGN_PRIVATE_KEY], timeoutSeconds: 30 },
  async (request) => {
    const caller = await _dsAssertCanSendLeases(request.auth);
    const { envelopeId, reason } = request.data || {};
    if (!envelopeId) throw new HttpsError('invalid-argument', 'envelopeId required');
    await _dsApi(`/envelopes/${encodeURIComponent(envelopeId)}`, {
      method: 'PUT',
      body: JSON.stringify({ status: 'voided', voidedReason: reason || 'Cancelled by operator' }),
    });
    await _dsAudit('void', caller, { envelopeId, reason: reason || null });
    return { ok: true };
  }
);

// List the templates available in this DocuSign account.
exports.dsListTemplates = onCall(
  { secrets: [DOCUSIGN_PRIVATE_KEY], timeoutSeconds: 30 },
  async (request) => {
    await _dsAssertCanSendLeases(request.auth);
    const res = await _dsApi('/templates?count=100');
    const data = await res.json();
    return { templates: data.envelopeTemplates || [], total: +data.totalSetSize || 0 };
  }
);

// Fetch the combined signed PDF for an envelope. Returned as base64 so the
// client can either preview or upload to Cloud Storage for archival.
exports.dsDownloadCombinedPdf = onCall(
  { secrets: [DOCUSIGN_PRIVATE_KEY], timeoutSeconds: 60, memory: '1GiB' },
  async (request) => {
    const caller = await _dsAssertCanSendLeases(request.auth);
    const { envelopeId } = request.data || {};
    if (!envelopeId) throw new HttpsError('invalid-argument', 'envelopeId required');
    const res = await _dsApi(`/envelopes/${encodeURIComponent(envelopeId)}/documents/combined`);
    const buffer = Buffer.from(await res.arrayBuffer());
    await _dsAudit('download', caller, { envelopeId, sizeKb: Math.round(buffer.length / 1024) });
    return { pdfBase64: buffer.toString('base64'), mimeType: 'application/pdf', sizeBytes: buffer.length };
  }
);

// ============================================================================
// Signing link — «Copy signing link» на карточке договора (2026-10-16, FIXES_LOG Entry 92)
// ============================================================================
// Зачем: арендатор говорит «письмо от DocuSign не пришло» (спам, опечатка,
// корпоративный фильтр). Оператору нужна ссылка, которую он отправит САМ —
// своим письмом, в WhatsApp и т.п.
//
// Как: у DocuSign нет постоянной ссылки на подпись для email-подписанта.
// Есть только «встроенная подпись» (createRecipientView) — одноразовый URL
// на 5 минут, и только для подписанта с clientUserId. Поэтому:
//   1. dsCreateSigningLink (admin/manager): по запросу оператора переводит
//      подписанта конверта во «встроенного» — ставит clientUserId +
//      embeddedRecipientStartURL='SIGN_AT_DOCUSIGN'. С этим флагом ссылка из
//      уже отправленного письма DocuSign продолжает работать, Resend шлёт
//      письмо как раньше. ЦЕНА (документировано DocuSign): автонапоминания и
//      предупреждения об истечении этому подписанту больше не идут, а копию
//      подписанного договора DocuSign шлёт встроенным подписантам только при
//      включённой настройке аккаунта — оператор видит это в окне до создания.
//      В PUT НЕ передаём email/name: любой переданный email DocuSign считает
//      НОВЫМ адресом — шлёт «исправленное» письмо и гасит старую ссылку.
//      Затем — пробный createRecipientView: ссылку отдаём, только если DocuSign
//      реально готов открыть подпись (иначе оператор разослал бы мёртвую).
//      И выпускаем НАШУ постоянную ссылку /sign.html?t=<token>. Токен — 32
//      случайных байта; в Firestore только его SHA-256 (docusign_sign_links/
//      {sha256}; правил для коллекции нет → клиентам она закрыта).
//   2. dsSigningLinkSession (ПУБЛИЧНАЯ, без входа): sign.html присылает токен.
//      'peek' — только Firestore (DocuSign не дёргаем: публичный вызов не
//      должен тратить лимиты API аккаунта); 'open' — живой статус конверта +
//      свежий одноразовый URL подписи. Подписанный / аннулированный / истёкший
//      конверт гасит ссылку сам; узнав об этом, помечаем ссылку (deadStatus).
//
// Ссылка = право подписать за арендатора, поэтому: выдаём только тем, кто
// может отправлять договоры; публичная функция не отдаёт наружу ни текстов
// ошибок DocuSign, ни email; на каждую ссылку — лимит вызовов в час.
const DS_SIGN_LINK_BASE = 'https://suitesforall.web.app/sign.html';
const DS_SIGN_LINK_TTL_DAYS = 90;          // верхняя граница; конверт истекает раньше
const DS_SIGN_LINK_MAX_CALLS_PER_HOUR = 40; // peek + open на визит; с запасом
const DS_ENVELOPE_ID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DS_SIGN_TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;
// 'replaced' — подписанта в конверте исправили на другой адрес (см. 'open').
const DS_SIGN_TERMINAL = new Set(['completed', 'declined', 'voided', 'deleted', 'expired', 'replaced']);

function _dsSignLinkHash(token) {
  return require('crypto').createHash('sha256').update(String(token)).digest('hex');
}

// Подписант, которому сейчас «ход»: наименьший routingOrder среди тех, кто
// ещё не подписал/не отказался. У наших договоров подписант один (id '1').
// 'autoresponded' (письмо отскочило) — НЕ исключаем: ровно этот случай
// («письмо не пришло») ссылка и закрывает.
function _dsPendingSigner(env) {
  const signers = (env && env.recipients && Array.isArray(env.recipients.signers)) ? env.recipients.signers : [];
  const open = signers.filter((s) => s && !['completed', 'signed', 'declined'].includes(String(s.status || '').toLowerCase()));
  open.sort((a, b) => (+a.routingOrder || 0) - (+b.routingOrder || 0));
  return open[0] || null;
}

// Одноразовый URL встроенной подписи (живёт 5 минут, один вход). email /
// userName / clientUserId обязаны совпасть с получателем ДОСЛОВНО — берём их
// из только что прочитанного конверта, не из своей копии.
async function _dsRecipientViewUrl(envelopeId, signer, returnUrl) {
  const res = await _dsApi(`/envelopes/${encodeURIComponent(envelopeId)}/views/recipient`, {
    method: 'POST',
    body: JSON.stringify({
      returnUrl,
      authenticationMethod: 'email',
      email: signer.email,
      userName: signer.name,
      clientUserId: signer.clientUserId,
      recipientId: String(signer.recipientId),
    }),
  });
  const view = await res.json().catch(() => ({}));
  if (!view || typeof view.url !== 'string' || !/^https:\/\//.test(view.url)) {
    throw new Error('DocuSign returned no signing URL');
  }
  return view.url;
}

exports.dsCreateSigningLink = onCall(
  { secrets: [DOCUSIGN_PRIVATE_KEY], timeoutSeconds: 60 },
  async (request) => {
    const caller = await _dsAssertCanSendLeases(request.auth);
    const { envelopeId, unitId, buildingId, floorId } = request.data || {};
    if (!envelopeId || !DS_ENVELOPE_ID_RE.test(String(envelopeId))) {
      throw new HttpsError('invalid-argument', 'envelopeId required');
    }
    const envPath = `/envelopes/${encodeURIComponent(envelopeId)}`;
    const env = await (await _dsApi(`${envPath}?include=recipients`)).json();
    const envStatus = String(env.status || '').toLowerCase();
    if (envStatus !== 'sent' && envStatus !== 'delivered') {
      throw new HttpsError('failed-precondition',
        `This envelope is "${envStatus || 'unknown'}" — a signing link only works while it is waiting for a signature.`);
    }
    let signer = _dsPendingSigner(env);
    if (!signer) {
      throw new HttpsError('failed-precondition', 'Nobody on this envelope is waiting to sign.');
    }
    // Почтовый адрес подписанта «отскочил» — DocuSign помечает его autoresponded.
    // Ссылка всё равно рабочая; оператору покажем причину.
    const bounced = String(signer.status || '').toLowerCase() === 'autoresponded';

    // Шаг 1 — перевод во «встроенного» подписанта (один раз на конверт).
    let converted = false;
    if (!signer.clientUserId) {
      // Детерминированный id (≤100 симв.): два оператора, одновременно нажавшие
      // Create, ставят ОДНО значение — иначе второй PUT перезаписал бы первый,
      // и уже разосланная первая ссылка умерла бы (clientUserId mismatch).
      // Секретом id не является: view создаёт только наш сервер с JWT.
      const clientUserId = `sfa-${String(envelopeId).toLowerCase()}-${String(signer.recipientId)}`.slice(0, 100);
      const putRes = await _dsApi(`${envPath}/recipients`, {
        method: 'PUT',
        body: JSON.stringify({
          signers: [{
            recipientId: String(signer.recipientId),
            clientUserId,
            embeddedRecipientStartURL: 'SIGN_AT_DOCUSIGN',
          }],
        }),
      });
      // DocuSign отвечает 200 даже при отказе по конкретному получателю —
      // ошибка лежит в recipientUpdateResults[].errorDetails.
      const putJson = await putRes.json().catch(() => ({}));
      const failed = (putJson.recipientUpdateResults || []).find((r) => r && r.errorDetails
        && r.errorDetails.errorCode && r.errorDetails.errorCode !== 'SUCCESS');
      if (failed) {
        logger.error('[docusign:sign-link] recipient update rejected', { envelopeId, error: failed.errorDetails });
        throw new HttpsError('failed-precondition',
          `DocuSign refused to enable link signing for this envelope (${failed.errorDetails.errorCode}).`);
      }
      // Перечитываем — убеждаемся, что clientUserId реально встал.
      const env2 = await (await _dsApi(`${envPath}?include=recipients`)).json();
      const s2 = ((env2.recipients && env2.recipients.signers) || [])
        .find((s) => String(s.recipientId) === String(signer.recipientId));
      if (!s2 || s2.clientUserId !== clientUserId) {
        logger.error('[docusign:sign-link] clientUserId did not stick', { envelopeId, got: s2 && s2.clientUserId });
        throw new HttpsError('failed-precondition',
          'DocuSign did not allow link signing for this envelope (the signer could not be switched to link signing).');
      }
      signer = s2;
      converted = true;
      await _dsAudit('sign-link-convert', caller, { envelopeId: String(envelopeId), recipientId: String(signer.recipientId) });
    }

    // Шаг 2 — пробный вход: убеждаемся, что DocuSign откроет подпись по ссылке
    // (настройки аккаунта / тариф могут запрещать встроенную подпись). URL не
    // используем — он одноразовый и сам истечёт через 5 минут.
    const token = require('crypto').randomBytes(32).toString('base64url');
    try {
      await _dsRecipientViewUrl(envelopeId, signer, `${DS_SIGN_LINK_BASE}?t=${token}`);
    } catch (e) {
      logger.error('[docusign:sign-link] test recipient view failed', { envelopeId, error: e.message });
      await _dsAudit('sign-link-view-failed', caller, {
        envelopeId: String(envelopeId), converted, error: String(e.message || e).slice(0, 300),
      });
      // Подписант уже переведён (конверсию не откатываем: откат требует
      // передать email → DocuSign шлёт «исправленное» письмо). Говорим прямо.
      const note = (converted || signer.clientUserId)
        ? ' Note: the signer is already switched to link signing, so DocuSign\'s automatic reminders are off for this lease — use Resend if you need one, and send the tenant the signed PDF yourself.'
        : '';
      throw new HttpsError('failed-precondition',
        `DocuSign would not open a signing session for this envelope: ${String(e.message || e).slice(0, 300)}.${note}`);
    }

    // Шаг 3 — наша постоянная ссылка. Храним только хэш токена.
    const linkId = _dsSignLinkHash(token);
    const expiresAtMs = Date.now() + DS_SIGN_LINK_TTL_DAYS * 24 * 3600 * 1000;
    await db.doc(`workspaces/${WORKSPACE_ID}/docusign_sign_links/${linkId}`).set({
      _schema: 'v1',
      envelopeId: String(envelopeId),
      recipientId: String(signer.recipientId),
      clientUserId: signer.clientUserId,
      recipientEmail: signer.email || null,
      recipientName: signer.name || null,
      subject: env.emailSubject || null,
      unitId: unitId ? String(unitId).slice(0, 80) : null,
      buildingId: buildingId ? String(buildingId).slice(0, 80) : null,
      floorId: floorId ? String(floorId).slice(0, 80) : null,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      createdBy: caller.email || caller.uid,
      createdByUid: caller.uid,
      expiresAt: admin.firestore.Timestamp.fromMillis(expiresAtMs),
      revoked: false,
      deadStatus: null,
      opens: 0,
    });
    await _dsAudit('sign-link-create', caller, {
      envelopeId: String(envelopeId), linkId: linkId.slice(0, 12), converted,
      recipientEmail: signer.email || null, unitId: unitId || null, buildingId: buildingId || null,
    });
    return {
      url: `${DS_SIGN_LINK_BASE}?t=${token}`,
      recipientEmail: signer.email || null,
      recipientName: signer.name || null,
      recipientStatus: signer.status || null,
      envelopeStatus: envStatus,
      subject: env.emailSubject || null,
      bounced,
      bounceReason: bounced ? (String(signer.autoRespondedReason || '').slice(0, 300) || null) : null,
      converted,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }
);

// ПУБЛИЧНАЯ функция (без входа) — её зовёт sign.html. Наружу — только status,
// имя, тема письма и одноразовый URL; никаких деталей DocuSign и email.
exports.dsSigningLinkSession = onCall(
  { secrets: [DOCUSIGN_PRIVATE_KEY], timeoutSeconds: 30, maxInstances: 5 },
  async (request) => {
    const { t, action } = request.data || {};
    if (typeof t !== 'string' || !DS_SIGN_TOKEN_RE.test(t)) {
      throw new HttpsError('invalid-argument', 'This signing link is not valid.');
    }
    const act = action === 'open' ? 'open' : 'peek';
    const linkId = _dsSignLinkHash(t);
    const ref = db.doc(`workspaces/${WORKSPACE_ID}/docusign_sign_links/${linkId}`);

    // Проверка ссылки + лимит вызовов — одной транзакцией (окно = час,
    // счётчик на КОНКРЕТНОЙ ссылке: чужой токен не сожжёт лимит другим).
    const now = Date.now();
    const link = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HttpsError('not-found', 'This signing link is not valid.');
      const d = snap.data() || {};
      if (d.revoked) {
        throw new HttpsError('failed-precondition', 'This signing link was turned off. Please contact your property manager.');
      }
      if (d.expiresAt && typeof d.expiresAt.toMillis === 'function' && d.expiresAt.toMillis() < now) {
        throw new HttpsError('failed-precondition', 'This signing link has expired. Please contact your property manager.');
      }
      const winStart = (d.rlWindowStart && typeof d.rlWindowStart.toMillis === 'function') ? d.rlWindowStart.toMillis() : 0;
      const inWindow = now - winStart < 3600 * 1000;
      const count = inWindow ? (+d.rlCount || 0) : 0;
      if (count >= DS_SIGN_LINK_MAX_CALLS_PER_HOUR) {
        throw new HttpsError('resource-exhausted', 'Too many attempts — please wait a few minutes and try again.');
      }
      tx.update(ref, {
        rlWindowStart: inWindow ? d.rlWindowStart : admin.firestore.Timestamp.fromMillis(now),
        rlCount: count + 1,
      });
      return d;
    });

    const firstName = (n) => String(n || '').trim().split(/\s+/)[0] || null;
    // Конверт уже был закрыт при прошлом открытии — DocuSign не спрашиваем.
    if (link.deadStatus && DS_SIGN_TERMINAL.has(link.deadStatus)) {
      return { status: link.deadStatus };
    }
    if (act === 'peek') {
      return { status: 'ready', recipientName: firstName(link.recipientName), subject: link.subject || null };
    }

    // 'open' — живой статус конверта (источник истины) + одноразовый URL.
    const envPath = `/envelopes/${encodeURIComponent(link.envelopeId)}`;
    let env;
    try {
      env = await (await _dsApi(`${envPath}?include=recipients`)).json();
    } catch (e) {
      logger.error('[docusign:sign-link] envelope read failed', { envelopeId: link.envelopeId, error: e.message });
      throw new HttpsError('unavailable', 'The signing service is temporarily unavailable. Please try again in a few minutes.');
    }
    const envStatus = String(env.status || '').toLowerCase();
    const signer = ((env.recipients && env.recipients.signers) || [])
      .find((s) => String(s.recipientId) === String(link.recipientId));
    const signerStatus = String((signer && signer.status) || '').toLowerCase();

    let dead = null;
    if (envStatus === 'completed' || signerStatus === 'completed' || signerStatus === 'signed') dead = 'completed';
    else if (signerStatus === 'declined' || envStatus === 'declined') dead = 'declined';
    else if (envStatus === 'voided' || envStatus === 'deleted' || envStatus === 'expired') dead = envStatus;
    if (dead) {
      try { await ref.update({ deadStatus: dead }); } catch (e) { logger.warn('[docusign:sign-link] deadStatus write failed', e.message); }
      return { status: dead };
    }
    if (envStatus !== 'sent' && envStatus !== 'delivered') {
      throw new HttpsError('failed-precondition', 'This document is not ready for signing right now. Please contact your property manager.');
    }
    // Подписанта поменяли (Correct в DocuSign на другой адрес/человека) —
    // старая ссылка больше не его. clientUserId детерминирован и переживает
    // Correct (а повторный Create ставит тот же id), поэтому сверяем ещё и
    // email, на который ссылку выдали: иначе держатель старой ссылки подписал
    // бы за нового получателя (ревью 2026-10-16). Исправление опечатки в
    // адресе тоже гасит старую ссылку — оператор просто создаёт новую.
    const normEmail = (e) => String(e || '').trim().toLowerCase();
    if (!signer || !signer.clientUserId || signer.clientUserId !== link.clientUserId
        || !link.recipientEmail || normEmail(signer.email) !== normEmail(link.recipientEmail)) {
      try { await ref.update({ deadStatus: 'replaced' }); } catch (e) { logger.warn('[docusign:sign-link] deadStatus write failed', e.message); }
      return { status: 'replaced' };
    }

    let url;
    try {
      url = await _dsRecipientViewUrl(link.envelopeId, signer, `${DS_SIGN_LINK_BASE}?t=${encodeURIComponent(t)}`);
    } catch (e) {
      logger.error('[docusign:sign-link] recipient view failed', { envelopeId: link.envelopeId, error: e.message });
      throw new HttpsError('unavailable', 'The signing service is temporarily unavailable. Please try again in a few minutes.');
    }
    try {
      await ref.update({
        opens: admin.firestore.FieldValue.increment(1),
        lastOpenedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    } catch (e) { logger.warn('[docusign:sign-link] open counter write failed', e.message); }
    await _dsAudit('sign-link-open', { uid: 'public-sign-link', email: null, role: null }, {
      envelopeId: link.envelopeId, linkId: linkId.slice(0, 12),
    });
    return { status: 'ready', url };
  }
);

// One-time bootstrap — write the integration config to Firestore so the
// API functions above can find it. Admin-only. Idempotent: caller can re-run
// to update any field (e.g. rotated user_id, env change, region migration).
exports.dsConfigureJwt = onCall(
  { timeoutSeconds: 10 },
  async (request) => {
    if (!request.auth?.uid) throw new HttpsError('unauthenticated', 'Sign in');
    const snap = await db.doc(`workspaces/${WORKSPACE_ID}/members/${request.auth.uid}`).get();
    const m = snap.exists ? (snap.data() || {}) : {};
    if (m.role !== 'admin') throw new HttpsError('permission-denied', 'Admin only');
    const { integrationKey, userId, accountId, apiAccountId, baseUri, oauthHost, env } = request.data || {};
    if (!integrationKey || !userId || !baseUri || !oauthHost) {
      throw new HttpsError('invalid-argument',
        'integrationKey, userId, baseUri, oauthHost required');
    }
    const doc = {
      integrationKey, userId, accountId: accountId || null,
      apiAccountId: apiAccountId || null,
      baseUri, oauthHost, env: env || 'prod_eu',
      authMode: 'jwt',
      consentedAt: admin.firestore.FieldValue.serverTimestamp(),
      consentedBy: m.email || request.auth.token?.email || null,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    await db.doc(`workspaces/${WORKSPACE_ID}/integrations/docusign`).set(doc, { merge: true });
    // Bust the in-memory cache so the next API call re-reads config.
    _dsTokenCache = null;
    return { ok: true };
  }
);

// =========================================================================
// ===== Gmail ingest (FIXES_LOG Entry 27 — Phase 8) =======================
// Авто-трекинг исходящей почты сотрудников через Gmail API + Pub/Sub.
// Полный модуль вынесен в functions/gmail-ingest.js; здесь только
// re-export, чтобы firebase-functions нашёл их при деплое.
// =========================================================================
const _gmail = require('./gmail-ingest');
exports.onGmailPush             = _gmail.onGmailPush;
exports.bootstrapGmailWatch     = _gmail.bootstrapGmailWatch;
exports.adminBootstrapGmailWatch = _gmail.adminBootstrapGmailWatch;
exports.adminStopGmailWatch     = _gmail.adminStopGmailWatch;

// Phase 15 — daily snapshots for streak + records.
const _snap = require('./daily-snapshots');
exports.runDailySnapshot = _snap.runDailySnapshot;
exports.adminRunSnapshot = _snap.adminRunSnapshot;

// Phase 19 — HubSpot CRM sync (owners, deals, meetings/tours).
// Pulls into state.hubspotData for per-manager analytics in Pulse.
const _hs = require('./hubspot-sync');
exports.hubspotSync = _hs.hubspotSync;
exports.hubspotFullSync = _hs.hubspotFullSync;
exports.hubspotSyncNow = _hs.hubspotSyncNow;
exports.hubspotGetData = _hs.hubspotGetData;

// FPM → HubSpot: подписанные договоры и оплаты в сделки (Contract signed / Payment received).
const _leaseSync = require('./fpm-hubspot-lease-sync');
exports.fpmHubspotLeaseSync = _leaseSync.fpmHubspotLeaseSync;
exports.fpmHubspotLeaseSyncNow = _leaseSync.fpmHubspotLeaseSyncNow;

// HubSpot: first_note_at (Time to first note) + short Created column, every 10 minutes.
const _dealTiming = require('./hubspot-deal-timing');
exports.hubspotDealTiming = _dealTiming.hubspotDealTiming;
exports.hubspotDealTimingNow = _dealTiming.hubspotDealTimingNow;

// Aircall voicemail → HubSpot note with transcript + MP3, every 5 minutes (approved by Tony 2026-11-29).
const _vmNotes = require('./aircall-voicemail-hubspot');
exports.aircallVoicemailToHubspot = _vmNotes.aircallVoicemailToHubspot;
exports.aircallVoicemailToHubspotNow = _vmNotes.aircallVoicemailToHubspotNow;

// suitesforall.com: $50 office reservation via Stripe Checkout (approved by Tony 2026-11-28).
exports.reservationCheckout = require('./reservation-checkout').reservationCheckout;

// Phase 20 — Marketing ingest (Google Ads Scripts / Meta / TikTok bridges).
// HTTPS endpoint that external scripts POST spend/campaign data to. Uses
// shared secret in X-Shared-Secret header for auth. Storage: separate
// /workspaces/{wid}/data/marketing doc (JSON-stringified per-source).
// Companion callable marketingGetData inflates back for Pulse read.
const _mk = require('./marketing-ingest');
exports.marketingIngest = _mk.marketingIngest;
exports.marketingGetData = _mk.marketingGetData;
// Ad-level ingest (Phase H, 2026-05-25) — отдельный HTTPS endpoint, в
// который Google Ads Apps Script POST-ит per-ad данные (creative + daily
// spend / clicks / conversions). Пишет в коллекцию marketing_ads через
// общий UnifiedAd shape (см. marketing-ads-shared.js), параллельно с
// Meta и TikTok ad-level. Auth: тот же X-Shared-Secret что и
// marketingIngest. Источники whitelisted в коде: ['google-ads'].
exports.marketingAdsIngest = _mk.marketingAdsIngest;
// Phase H (2026-05-25) — Google Ads dimension ingest + list (Keywords,
// Search Terms, Geo, Devices). Google Ads Apps Script POST-ит per-dimension
// rows (criterion-id / search-term hash / location-id / device-type +
// per-row daily breakdown) в подколлекции marketing_keywords /
// marketing_search_terms / marketing_geo / marketing_devices.
// Companion callable marketingDimensionList отдаёт страницы для
// Pulse-страниц Keywords / Search Terms / Geo / Devices, отсортированных
// по totals.spend desc. Auth ingest — тот же X-Shared-Secret; list —
// root-admin gate (auth.token.root === true).
exports.marketingDimensionIngest = _mk.marketingDimensionIngest;
exports.marketingDimensionList = _mk.marketingDimensionList;

// Phase 20 (Meta) — server-side Meta Marketing API sync. Discovers all
// ad accounts under the System User and pulls daily-granular insights.
// Settings (which accounts to include) editable via metaSettingsSet
// callable. Scheduled every 60 minutes; manual run via metaAdsSyncNow.
const _meta = require('./meta-ads-sync');
exports.metaAdsSync = _meta.metaAdsSync;
exports.metaAdsSyncNow = _meta.metaAdsSyncNow;
exports.metaSettingsSet = _meta.metaSettingsSet;
// Ad-level (Phase G, 2026-05-25) — pulls per-ad creative + daily insights
// into the marketing_ads subcollection. Powers cross-platform Top-Ads tab
// alongside tiktokAdsAdLevelSyncNow. Token (META_ACCESS_TOKEN) already
// carries ads_read + business_management scopes; no portal change needed.
exports.metaAdsAdLevelSyncNow = _meta.metaAdsAdLevelSyncNow;
// Scheduled (60 min) — auto-обновляет Top Ads без ручного клика.
exports.metaAdsAdLevelSync = _meta.metaAdsAdLevelSync;

// Phase 20 (TikTok) — server-side TikTok Marketing API sync. Same
// architecture as Meta: auto-discover advertisers + daily insights.
// Token from TikTok For Business → Developer → Sandbox app (no review
// needed for sandbox-bound advertisers). Stored as TIKTOK_ACCESS_TOKEN.
const _tiktok = require('./tiktok-ads-sync');
exports.tiktokAdsSync = _tiktok.tiktokAdsSync;
exports.tiktokAdsSyncNow = _tiktok.tiktokAdsSyncNow;
exports.tiktokSettingsSet = _tiktok.tiktokSettingsSet;
// Ad-level (campaign → adgroup → ad → creative tree). Requires the access
// token to carry Ads Management + Creative Management scopes — see
// tiktok-ads-sync.js «AD-LEVEL SYNC» section header for details.
exports.tiktokAdsAdLevelSyncNow = _tiktok.tiktokAdsAdLevelSyncNow;

// Cross-platform Top-Ads list + detail read endpoints (Pulse «Top Ads» tab).
// Backed by the marketing_ads subcollection populated by the per-platform
// ad-level syncs (TikTok now; Meta + Google to come).
const _marketingAdsShared = require('./marketing-ads-shared');
exports.marketingAdsList = _marketingAdsShared.marketingAdsList;
exports.marketingAdGet = _marketingAdsShared.marketingAdGet;

// Phase 20 (GA4) — Google Analytics Data API pull. Service-account
// JWT auth (no user OAuth). Pulls summary KPIs + source/medium +
// landing pages + events + device + geo + daily timeseries. Tokens:
// GA4_PROPERTY_ID + GA4_SERVICE_ACCOUNT_JSON secrets.
const _ga4 = require('./ga4-sync');
exports.ga4Sync = _ga4.ga4Sync;
exports.ga4SyncNow = _ga4.ga4SyncNow;
exports.ga4SyncRange = _ga4.ga4SyncRange;

// Phase 14 — Google Calendar polling. Requires operator to add
// `https://www.googleapis.com/auth/calendar.events.readonly` scope to
// the existing Domain-Wide Delegation entry in Workspace Admin Console.
const _cal = require('./calendar-ingest');
exports.refreshCalendarEvents = _cal.refreshCalendarEvents;
exports.adminRefreshCalendar  = _cal.adminRefreshCalendar;

// Phase 18 — Aircall polling ingest. Pulls calls every 5 min into
// state.callActivity[email]. Requires AIRCALL_API_ID + AIRCALL_API_TOKEN
// secrets (set via firebase functions:secrets:set).
const _aircall = require('./aircall-ingest');
exports.pullAircallStats = _aircall.pullAircallStats;
exports.adminPullAircall = _aircall.adminPullAircall;
exports.syncTenantsToAircall = _aircall.syncTenantsToAircall;
exports.getAircallRecording = _aircall.getAircallRecording;

// Phase 2b (Tony 2026-05-27) — AI lease metadata extraction. Operator
// uploads a lease PDF, clicks «Extract with AI» on the Leases table,
// CF runs pdf-parse + chosen provider (Anthropic / OpenAI / Grok /
// Gemini), persists {signedAt, tenantName, leaseTerm, monthlyRent}
// onto u.leaseDocuments[idx].extracted and backfills u.signed when
// empty. Keys live admin-only at workspaces/{wid}/secrets/aiExtraction.
const _leaseExtract = require('./lease-extract');
exports.extractLeaseSignedDate = _leaseExtract.extractLeaseSignedDate;

// =========================================================================
// SCALING — Phase 1: серверный dual-write платежей (см. SCALING_PLAN.md).
//
// Изолированный Firestore-триггер: срабатывает ПОСЛЕ коммита state-дока и
// зеркалит изменившиеся платежи в плоскую коллекцию
//   workspaces/{wid}/payments/{unitId__ym}
// Почему триггер, а не правка денежных функций: он развязан с путём записи
// денег — НЕ может его заблокировать/сломать (бежит после коммита, в своём
// контексте). Пишет ТОЛЬКО в коллекцию payments, НЕ в state-док → сам себя
// не триггерит (нет петли).
//
// Гейт: zеркалирование работает только когда state.settings.syncV2 === true.
// Пока флаг выключен — мгновенный no-op. Включение флага лишь НАПОЛНЯЕТ
// shadow-коллекцию (что читают клиенты — не меняется), поэтому включать
// безопасно глобально. id и канонический stable-hash совпадают с клиентским
// PaymentsRepo, так что sfaReconcilePayments() остаётся валиден.
const {onDocumentWritten} = require('firebase-functions/v2/firestore');

function _mp_stableStr(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(_mp_stableStr).join(',') + ']';
  return '{' + Object.keys(v).filter(k => v[k] !== undefined).sort()
    .map(k => JSON.stringify(k) + ':' + _mp_stableStr(v[k])).join(',') + '}';
}
function _mp_collect(state) {
  const m = new Map();
  if (!state || !Array.isArray(state.buildings)) return m;
  for (const b of state.buildings)
    for (const f of (b.floors || []))
      for (const u of (f.units || [])) {
        const p = u.payments || {};
        for (const ym of Object.keys(p)) {
          const rec = p[ym];
          m.set(`${u.id}__${ym}`, { bId: b.id, fId: f.id, unitId: u.id, ym, rec, hash: _mp_stableStr(rec) });
        }
      }
  return m;
}

exports.mirrorPaymentsOnStateWrite = onDocumentWritten(
  'workspaces/{wid}/data/{docId}',
  async (event) => {
    // 2026-06-01: HARD-DISABLED per Tony approval (autonomous run #2 Stage
    // 1.5, KNOWN_ISSUES #13). Original design wrote v1-style keys
    // (unitId__ym, no _schema:'v2' marker) + had a delete-by-diff loop —
    // both anti-patterns from SCALING_PLAN_v2.md §0 (rules 1 + 2). The
    // building-aware in-handler mirrors from commit ba68a4d cover every
    // server-side payment write correctly (with _schema:'v2', explicit-
    // event deletes only), so this legacy trigger is now strictly
    // redundant. Early return → it becomes a passive no-op without
    // breaking the Firebase deploy contract (the export stays; the
    // function body is unreachable). After this deploy: operator runs
    // sfaCleanV1OrphanPayments({apply: true}) once to purge the 7
    // accumulated v1 docs, and the next reconcilePaymentsV2Scheduled
    // snapshot shows v1OrphanCount: 0.
    return;
    // ── code below intentionally unreachable ─────────────────────────
    if (event.params.docId !== 'state') return;
    const after = event.data && event.data.after && event.data.after.data();
    if (!after || !after.state) return;
    // Гейт: только при включённом флаге.
    if (!(after.state.settings && after.state.settings.syncV2 === true)) return;

    const before = event.data && event.data.before && event.data.before.data();
    const beforeMap = _mp_collect(before && before.state);
    const afterMap = _mp_collect(after.state);
    const wid = event.params.wid;
    const col = db.collection(`workspaces/${wid}/payments`);

    let batch = db.batch(), ops = 0, upserts = 0, deletes = 0;
    const commits = [];
    const flush = () => { if (ops) { commits.push(batch.commit()); batch = db.batch(); ops = 0; } };

    // Upsert новых / изменившихся.
    for (const [id, v] of afterMap) {
      const prev = beforeMap.get(id);
      if (prev && prev.hash === v.hash) continue; // не менялся
      batch.set(col.doc(id), {
        buildingId: v.bId, floorId: v.fId, unitId: v.unitId, ym: v.ym,
        rec: v.rec, _mirroredAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      upserts++;
      if (++ops >= 450) flush();
    }
    // Удаление исчезнувших.
    for (const [id] of beforeMap) {
      if (!afterMap.has(id)) { batch.delete(col.doc(id)); deletes++; if (++ops >= 450) flush(); }
    }
    flush();
    try { await Promise.all(commits); } catch (e) {
      logger.error('[mirror-payments] batch commit failed', e && e.message);
      return;
    }
    if (upserts || deletes) logger.info(`[mirror-payments] wid=${wid} upserts=${upserts} deletes=${deletes}`);
  }
);

// ─── SCALING — Phase 1 reconcile monitoring (hourly cron) ──────────────────
// Server-side counterpart to the client-side sfaReconcilePaymentsV2(). Runs
// once an hour, compares monolith state.buildings[*]...payments against the
// v2 collection (filtered by _schema:'v2'), writes the result to two docs:
//   - workspaces/{wid}/scaling/reconcileLatest    (always latest snapshot)
//   - workspaces/{wid}/scaling/reconcile_<tsIso>  (history, append-only)
// Purpose: continuous soak verification during Phase 1.2 read-switch prep
// (DORMANT client commit `de72bc5`). Tony can inspect via Firebase Console
// /workspaces/default/scaling/reconcileLatest at any time without running
// the browser-side helper.
//
// ALSO TRACKED:
//   - v1OrphanCount: docs in payments collection WITHOUT _schema:'v2'.
//     The legacy `mirrorPaymentsOnStateWrite` trigger above writes v1-style
//     keys (unitId__ym, no schema marker) when syncV2=true is on. Those
//     v1 docs are silently accumulating in the collection and would COLLIDE
//     across buildings with same suite numbers (the v1 bug §0 rule 1 of
//     SCALING_PLAN_v2.md was specifically built to prevent). NOT auto-fixed
//     here — surfaced for Tony's review. Recommendation in
//     `SCALING_AUDIT_2026-05-31.md`: disable the legacy trigger now that
//     building-aware in-handler mirrors (commit `ba68a4d`) cover the same
//     ground correctly.

function _rc_stableStr(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(_rc_stableStr).join(',') + ']';
  return '{' + Object.keys(v).filter(k => v[k] !== undefined).sort()
    .map(k => JSON.stringify(k) + ':' + _rc_stableStr(v[k])).join(',') + '}';
}

async function _computePaymentsReconcileV2(workspaceId) {
  const stateRef = db.doc(`workspaces/${workspaceId}/data/state`);
  const snap = await stateRef.get();
  const data = snap.data() || {};
  const s = data.state && typeof data.state === 'object' ? data.state : data;
  // Expected = monolith view.
  const expected = new Map();
  for (const b of (s.buildings || [])) {
    for (const f of (b.floors || [])) {
      for (const u of (f.units || [])) {
        const p = u.payments || {};
        for (const ym of Object.keys(p)) {
          expected.set(`${b.id}__${u.id}__${ym}`, _rc_stableStr(p[ym]));
        }
      }
    }
  }
  // Actual = v2 docs in the collection; non-v2 are counted separately.
  const colSnap = await db.collection(`workspaces/${workspaceId}/payments`).get();
  const actualV2 = new Map();
  let v1OrphanCount = 0;
  const v1OrphanSample = [];
  colSnap.forEach(d => {
    const x = d.data() || {};
    if (x._schema === 'v2') {
      actualV2.set(d.id, _rc_stableStr(x.rec || {}));
    } else {
      v1OrphanCount++;
      if (v1OrphanSample.length < 20) v1OrphanSample.push(d.id);
    }
  });
  const missingInCloud = [...expected.keys()].filter(k => !actualV2.has(k));
  const extraInCloud = [...actualV2.keys()].filter(k => !expected.has(k));
  const mismatched = [...expected.keys()].filter(k => actualV2.has(k) && actualV2.get(k) !== expected.get(k));
  const clean = !missingInCloud.length && !extraInCloud.length && !mismatched.length;
  return {
    workspaceId,
    stateCount: expected.size,
    cloudCount: actualV2.size,
    v1OrphanCount,
    v1OrphanSample,
    missingInCloud: missingInCloud.slice(0, 50),
    missingInCloudTotal: missingInCloud.length,
    extraInCloud: extraInCloud.slice(0, 50),
    extraInCloudTotal: extraInCloud.length,
    mismatched: mismatched.slice(0, 50),
    mismatchedTotal: mismatched.length,
    clean,
    syncV2Enabled: !!(s.settings && s.settings.syncV2),
    syncV2ReadEnabled: !!(s.settings && s.settings.syncV2Read),
    syncBuildingsV2Enabled: !!(s.settings && s.settings.syncBuildingsV2),
    computedAt: admin.firestore.FieldValue.serverTimestamp(),
  };
}

async function _writeReconcileResult(workspaceId, result) {
  const tsIso = new Date().toISOString().replace(/[:.]/g, '-');
  // Always overwrite latest for easy single-doc inspection
  await db.doc(`workspaces/${workspaceId}/scaling/reconcileLatest`).set(result);
  // History entry (append-only doc; never deleted by this CF)
  await db.doc(`workspaces/${workspaceId}/scaling/reconcile_${tsIso}`).set(result);
}

exports.reconcilePaymentsV2Scheduled = onSchedule(
  {
    schedule: '0 * * * *',     // every hour on minute 0 UTC
    timeZone: 'UTC',
    memory: '512MiB',
    timeoutSeconds: 540,
  },
  async () => {
    try {
      const wid = WORKSPACE_ID;
      const result = await _computePaymentsReconcileV2(wid);
      await _writeReconcileResult(wid, result);
      logger.info(`[reconcile-monitor] wid=${wid} clean=${result.clean} `
        + `state=${result.stateCount} cloud=${result.cloudCount} `
        + `missing=${result.missingInCloudTotal} extra=${result.extraInCloudTotal} `
        + `mismatched=${result.mismatchedTotal} v1Orphans=${result.v1OrphanCount}`);
    } catch (e) {
      logger.error('[reconcile-monitor] crashed:', e.message || e);
    }
  }
);

// Manual trigger — callable from console for on-demand check without
// waiting for cron. Operator-gated (requireEditor).
exports.runReconcilePaymentsV2Now = onCall(
  { timeoutSeconds: 540, memory: '512MiB' },
  async (req) => {
    await requireEditor(req.auth);
    const wid = (req.data && req.data.workspaceId) || WORKSPACE_ID;
    const result = await _computePaymentsReconcileV2(wid);
    await _writeReconcileResult(wid, result);
    return { ok: true, ...result };
  }
);

// ─── SCALING — Phase 2 buildings reconcile monitoring (hourly cron) ────────
// Symmetric server-side counterpart of sfaReconcileBuildingsV2(). Same shape
// as the payments reconcile monitor (commit e184d83) but reads buildings
// collection instead of payments. Writes result to:
//   workspaces/{wid}/scaling/buildingsReconcileLatest  (overwrite each tick)
//   workspaces/{wid}/scaling/buildingsReconcile_<tsIso>  (history)
// Active when state.settings.syncBuildingsV2 = true (until then, collection
// is empty → result is just stateCount vs 0 — surfaces the not-yet-activated
// state without erroring).

function _buildingForV2Server(b) {
  if (!b || typeof b !== 'object') return null;
  const clone = JSON.parse(JSON.stringify(b));
  for (const f of (clone.floors || [])) {
    for (const u of (f.units || [])) {
      delete u.payments;  // payments живут в коллекции payments
    }
  }
  return clone;
}

async function _computeBuildingsReconcileV2(workspaceId) {
  const stateRef = db.doc(`workspaces/${workspaceId}/data/state`);
  const snap = await stateRef.get();
  const data = snap.data() || {};
  const s = data.state && typeof data.state === 'object' ? data.state : data;
  // Expected = monolith view.
  const expected = new Map();
  for (const b of (s.buildings || [])) {
    if (!b || !b.id) continue;
    expected.set(b.id, _rc_stableStr(_buildingForV2Server(b)));
  }
  // Actual = v2 docs in the collection.
  const colSnap = await db.collection(`workspaces/${workspaceId}/buildings`).get();
  const actualV2 = new Map();
  let nonV2Count = 0;
  colSnap.forEach(d => {
    const x = d.data() || {};
    if (x._schema === 'v2' && x.doc) {
      actualV2.set(d.id, _rc_stableStr(x.doc));
    } else {
      nonV2Count++;
    }
  });
  const missingInCloud = [...expected.keys()].filter(k => !actualV2.has(k));
  const extraInCloud = [...actualV2.keys()].filter(k => !expected.has(k));
  const mismatched = [...expected.keys()].filter(k => actualV2.has(k) && actualV2.get(k) !== expected.get(k));
  const clean = !missingInCloud.length && !extraInCloud.length && !mismatched.length;
  return {
    workspaceId,
    stateCount: expected.size,
    cloudCount: actualV2.size,
    nonV2Count,
    missingInCloud,
    extraInCloud,
    mismatched,
    clean,
    syncBuildingsV2Enabled: !!(s.settings && s.settings.syncBuildingsV2),
    syncBuildingsReadEnabled: !!(s.settings && s.settings.syncBuildingsRead),
    computedAt: admin.firestore.FieldValue.serverTimestamp(),
  };
}

async function _writeBuildingsReconcileResult(workspaceId, result) {
  const tsIso = new Date().toISOString().replace(/[:.]/g, '-');
  await db.doc(`workspaces/${workspaceId}/scaling/buildingsReconcileLatest`).set(result);
  await db.doc(`workspaces/${workspaceId}/scaling/buildingsReconcile_${tsIso}`).set(result);
}

exports.reconcileBuildingsV2Scheduled = onSchedule(
  {
    schedule: '5 * * * *',     // every hour at minute 5 UTC — offset from payments cron
    timeZone: 'UTC',
    memory: '512MiB',
    timeoutSeconds: 540,
  },
  async () => {
    try {
      const wid = WORKSPACE_ID;
      const result = await _computeBuildingsReconcileV2(wid);
      await _writeBuildingsReconcileResult(wid, result);
      logger.info(`[reconcile-buildings-monitor] wid=${wid} clean=${result.clean} `
        + `state=${result.stateCount} cloud=${result.cloudCount} `
        + `missing=${result.missingInCloud.length} extra=${result.extraInCloud.length} `
        + `mismatched=${result.mismatched.length} nonV2=${result.nonV2Count} `
        + `syncBuildingsV2=${result.syncBuildingsV2Enabled}`);
    } catch (e) {
      logger.error('[reconcile-buildings-monitor] crashed:', e.message || e);
    }
  }
);

exports.runReconcileBuildingsV2Now = onCall(
  { timeoutSeconds: 540, memory: '512MiB' },
  async (req) => {
    await requireEditor(req.auth);
    const wid = (req.data && req.data.workspaceId) || WORKSPACE_ID;
    const result = await _computeBuildingsReconcileV2(wid);
    await _writeBuildingsReconcileResult(wid, result);
    return { ok: true, ...result };
  }
);

// ─── Reconcile history accessor (admin-side, bypasses firestore.rules) ────
// Client reads of workspaces/{wid}/scaling/ are blocked by firestore.rules
// (the scaling subcollection has no client-read rule). This CF gives Editor-
// gated client access via the same pattern as listBackups / fbListBackups:
// admin SDK reads the collection, returns a trimmed payload to the client.
// Mirrors the runReconcile*Now contract — no schema or rules change needed.
//
// Args: { workspaceId?, kind: 'payments' | 'buildings', limit?: number = 24 }
// Returns: { ok, items: [{ id, ts, ...result }] }
exports.getScalingReconcileHistory = onCall(
  { timeoutSeconds: 30, memory: '256MiB' },
  async (req) => {
    await requireEditor(req.auth);
    const wid = (req.data && req.data.workspaceId) || WORKSPACE_ID;
    const kind = (req.data && req.data.kind === 'buildings') ? 'buildings' : 'payments';
    const limit = Math.min(Math.max(1, Math.floor(+(req.data?.limit) || 24)), 200);
    const prefix = (kind === 'buildings') ? 'buildingsReconcile_' : 'reconcile_';
    const snap = await db.collection(`workspaces/${wid}/scaling`).get();
    const all = [];
    snap.forEach(d => {
      if (!d.id.startsWith(prefix)) return;
      const data = d.data();
      if (!data || typeof data.clean !== 'boolean') return;
      all.push({ id: d.id, ts: d.id.slice(prefix.length), ...data });
    });
    all.sort((a, b) => a.id < b.id ? -1 : 1);
    const items = all.slice(-limit).map(r => {
      // Trim payload — drop the bulky array fields if they're too big.
      // Keep totals + flag fields + small samples.
      const t = { ...r };
      if (Array.isArray(t.missingInCloud) && t.missingInCloud.length > 50) {
        t.missingInCloud = t.missingInCloud.slice(0, 50);
      }
      if (Array.isArray(t.extraInCloud) && t.extraInCloud.length > 50) {
        t.extraInCloud = t.extraInCloud.slice(0, 50);
      }
      if (Array.isArray(t.mismatched) && t.mismatched.length > 50) {
        t.mismatched = t.mismatched.slice(0, 50);
      }
      // computedAt timestamp may be non-serializable Firestore Timestamp —
      // convert to ms for client.
      if (t.computedAt && typeof t.computedAt.toMillis === 'function') {
        t.computedAt = t.computedAt.toMillis();
      }
      return t;
    });
    return { ok: true, kind, limit, totalFound: all.length, items };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// PropertyPulse read-only export (Option A — docs/integration-recon.md).
// Сервис-к-сервису HTTPS endpoint: PropertyPulse тянет коворкинг-данные SFA
// (buildings → floors → units: tenant/company, lease, payments, stripe-указатели)
// для read-only зеркала у себя. SFA остаётся источником истины; назад ничего.
//
// ГАРАНТИИ:
//  • ЧИСТОЕ ЧТЕНИЕ — переиспользует write-free readWorkspaceState() (strip-aware:
//    дотягивает здания/платежи из коллекций через .get(), без единой записи).
//    НИКОГДА не вызывает mutateWorkspaceState и ничего не пишет в Firestore.
//  • Auth — общий секрет PP_EXPORT_API_KEY (constant-time сравнение), не аноним.
//  • Версионируется schemaVersion (ppExport.js).
//  • firestore.rules НЕ меняются: Admin SDK обходит правила, PropertyPulse сам
//    в Firestore не ходит — только зовёт этот endpoint.
//  • Существующие функции / stripeWebhook / платёжные пути не тронуты.
// ═══════════════════════════════════════════════════════════════════════════
const PP_EXPORT_API_KEY = defineSecret('PP_EXPORT_API_KEY');
const _ppExport = require('./ppExport');

exports.ppOfficeExport = onRequest(
  { secrets: [PP_EXPORT_API_KEY], cors: false },
  async (req, res) => {
    try {
      // Только чтение: GET/HEAD. Тело запроса не парсим.
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.set('Allow', 'GET, HEAD');
        res.status(405).json({ error: 'method_not_allowed' });
        return;
      }
      // Сервис-к-сервису auth: общий секрет, constant-time сравнение.
      // Несконфигурированный секрет → expected '' → checkApiKey всегда deny.
      let expected = '';
      try { expected = PP_EXPORT_API_KEY.value() || ''; } catch (_) { expected = ''; }
      const provided = _ppExport.extractApiKey(req);
      if (!_ppExport.checkApiKey(provided, expected)) {
        res.set('WWW-Authenticate', 'Bearer');
        res.status(401).json({ error: 'unauthorized' });
        return;
      }
      // ЧИСТОЕ ЧТЕНИЕ — strip-aware reader, без единой записи в Firestore.
      const state = await readWorkspaceState();
      const dto = _ppExport.ppBuildExportDTO(state, {
        buildingId: (req.query && req.query.buildingId) ? String(req.query.buildingId) : null,
        externalId: (req.query && req.query.externalId) ? String(req.query.externalId) : null,
        excelId: (req.query && req.query.excelId) ? String(req.query.excelId) : null,
        generatedAt: new Date().toISOString(),
        workspaceId: WORKSPACE_ID,
      });
      if (req.method === 'HEAD') { res.status(200).end(); return; }
      res.set('Cache-Control', 'no-store');
      res.status(200).json(dto);
    } catch (e) {
      logger.error('[ppOfficeExport]', (e && e.message) || e);
      res.status(500).json({ error: 'internal_error' });
    }
  }
);

// ─── PropertyPulse webhook-нотификатор (notify + pull) ──────────────────────
// Сигнал building.changed → PP сам тянет ppOfficeExport?buildingId=…
// Модуль самодостаточен (свой defineSecret PP_WEBHOOK_SECRET, runtime-конфиг
// ppWebhookQueue/_config). Пишет ТОЛЬКО в ppWebhookQueue; buildings/payments/
// монолит/Stripe не трогает. См. docs/pp-webhook-design.md.
const _ppWebhook = require('./pp-webhook');
exports.ppNotifyBuildingChanged = _ppWebhook.ppNotifyBuildingChanged;
exports.ppNotifyPaymentChanged = _ppWebhook.ppNotifyPaymentChanged;
exports.ppWebhookFlushScheduled = _ppWebhook.ppWebhookFlushScheduled;

// ─── Серверный алерт-триггер регрессий зданий (Ф3 stale-tab-protection) ──────
// ВТОРОЙ onDocumentWritten на buildings/{bid} (рядом с ppNotifyBuildingChanged).
// Сравнивает before/after и пишет алерт-док в top-level clobberAlerts при
// сигнатурах инцидента 2026-06-09 (_savedRev-понижение / падение occupancy /
// исчезновение code / wipe юнитов). Пишет ТОЛЬКО в clobberAlerts; buildings/
// payments/монолит/Stripe не трогает; никогда не кидает (retry:false).
// См. docs/incident-2026-06-09-suite344.md, FIXES_LOG 65/67.
const _clobberAlert = require('./clobber-alert');
exports.clobberAlertBuildingWrite = _clobberAlert.clobberAlertBuildingWrite;

// ─── Agent gateway (AGENT_API_PLAN.md, Этап 1) ───────────────────────────────
// REST /v1 + MCP для AI-агентов. Модуль самодостаточен (functions/agent-gateway.js
// + agent-tools-*.js + agent-proposals.js); сюда передаются только зависимости и
// in-process реализации существующих callables (_*Impl). Пишет ТОЛЬКО через них
// и в свои коллекции agentKeys / agentAudit / agentProposals / agentIdempotency /
// agentDeadLetter / agentConfig (все CF-only, без правил). firestore.rules НЕ меняются.
const _agentGateway = require('./agent-gateway').create({
  db, admin, logger, HttpsError, onCall, onRequest, WORKSPACE_ID,
  readWorkspaceState, mutateWorkspaceState, getStripe, secrets: [STRIPE_SECRET_KEY],
  stripeInvoiceToRow: _stripeInvoiceToRow, stripeInvoiceFilter: _stripeInvoiceIsOurs,
  // Точная сумма rent-счёта для предпросмотра proposal — та же функция, что считает сам счёт.
  unitRentCents,
  impls: {
    createStripeInvoice: _createStripeInvoiceImpl,
    listStripeInvoices: _listStripeInvoicesImpl,
    stripeResendInvoice: _stripeResendInvoiceImpl,
    voidOrDeleteStripeInvoice: _voidOrDeleteStripeInvoiceImpl,
    markInvoicePaidOutOfBand: _markInvoicePaidOutOfBandImpl,
  },
});
exports.agentApi = _agentGateway.agentApi;
exports.agentMcp = _agentGateway.agentMcp;
exports.agentKeyCreate = _agentGateway.agentKeyCreate;
exports.agentKeyList = _agentGateway.agentKeyList;
exports.agentKeyRevoke = _agentGateway.agentKeyRevoke;
exports.agentConfigGet = _agentGateway.agentConfigGet;
exports.agentConfigSet = _agentGateway.agentConfigSet;
exports.agentProposalList = _agentGateway.agentProposalList;
exports.agentProposalDecide = _agentGateway.agentProposalDecide;

// ─── Тест-хуки (ТОЛЬКО под env-флагом) ──────────────────────────────────────
// Деплой-дискавери firebase никогда не выставляет SFA_TEST_EXPORTS — в проде
// этих экспортов не существует. Нужны эмуляторным тестам, которые проверяют
// внутренние функции напрямую (functions/test-harness/test-mirror-savedrev.js).
if (process.env.SFA_TEST_EXPORTS === '1') {
  exports._test_mirrorBuildingV2CF = _mirrorBuildingV2CF;
  exports._test_writeBackupSnapshot = _writeBackupSnapshot;
  exports._test_readBackupSnapshotBody = _readBackupSnapshotBody;
  exports._test_pruneOldFrequentBackups = _pruneOldFrequentBackups;
  exports._test_pruneOldBackups = _pruneOldBackups;
}


// =========================================================================
// ===== Unit mail (UNIT_EMAIL_PLAN.md, Phase 0 — чтение) ==================
// Переписка из карточки юнита: общий ящик компании через DWD service-account
// (секрет MAIL_SA_KEY), письма в workspaces/default/mail*, HTML и вложения в
// Storage mail/… Модули functions/mail-*.js; здесь только re-export, чтобы
// firebase-functions нашёл их при деплое. Деплой — отдельное одобрение Тони.
// =========================================================================
const _mailSync = require('./mail-sync');
exports.mailOnPush        = _mailSync.mailOnPush;
exports.mailSyncScheduled = _mailSync.mailSyncScheduled;
exports.mailBackfill      = _mailSync.mailBackfill;
exports.mailAdminStatus   = _mailSync.mailAdminStatus;
const _mailRead = require('./mail-read');
exports.mailListThreads      = _mailRead.mailListThreads;
exports.mailGetThread        = _mailRead.mailGetThread;
exports.mailGetAttachmentUrl = _mailRead.mailGetAttachmentUrl;
const _mailLink = require('./mail-link');
exports.mailLinkThread = _mailLink.mailLinkThread;
exports.mailRelinkUnit = _mailLink.mailRelinkUnit;
