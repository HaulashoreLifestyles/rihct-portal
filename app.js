// RIHCT Portal: screens, sign-in and syncing. Booking rules live in logic.js.
const { createClient } = window.supabase; // vendor-supabase.js (supabase-js 2.120.0), kept locally so the app opens offline
import {
  BACHES, MONTHS, coordinatorBlock, addDays, diffDays, toD, fromD, mondayOf, todayStr, normName, guestsOf, bkKey,
  bookingsFromCSV, parseICS, allBookings, applySnapshot, tasksFor, combineBach,
} from './logic.js';
import { parseTideCSV } from './tides.js';
import { cancellationRows } from './cancels.js';
import { mountCaptcha, takeCaptcha, passwordLeaked } from './security.js';

const SUPABASE_URL = 'https://vszmctacjjcuzxhnylof.supabase.co';
const SUPABASE_KEY = 'sb_publishable_gB9l5bS9tDtW0ViuQDSx6g_gF6PVHof'; // public by design; data is protected by row level security
// opened from a "forgot password" email? Read this first: createClient clears it from the address.
let needPassword = /access_token=/.test(location.hash) && /type=recovery/.test(location.hash);
const sb = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: true, autoRefreshToken: true, experimental: { passkey: true } } });

const BACH_CLASS = { '78': 'c78', '114': 'c114', '52': 'c52' };
const CACHE = 'rihct.cache.v2';
const LOCAL = 'rihct.local.v2';
const MONTHS_LONG = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const DAYS = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const VAPID_PUBLIC = 'BODwp-VZZkJEdMsxdzMe_buogsqbGBBVp-zo6geGNvkE9MaHkcUAAKqTiQ4E9m-Dn_E6f0Rap5t1qKgV-wM54fk'; // public half of the alert key
const PEOPLE = ['Quincy', 'Steph']; // the two bach managers; each phone remembers which one it belongs to
const DEFAULT_TEMPLATE = "Kia ora {first}, looking forward to having you at Bach {bach} {when}. Let us know if you have any questions before you arrive.";

/* ---------- formatting ---------- */
const pad = n => String(n).padStart(2, '0');
const fmtLong = s => { const d = toD(s); return `${DAYS[d.getUTCDay()]}, ${pad(d.getUTCDate())} ${MONTHS_LONG[d.getUTCMonth()]}`; };
const fmtShort = s => { const d = toD(s); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`; };
const fmtDay = s => { const d = toD(s); return `${DAYS[d.getUTCDay()].slice(0, 3)} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`; };
const fmtFull = s => { const d = toD(s); return `${pad(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
const fmtStamp = iso => { const d = new Date(iso); return `${d.getDate()} ${MONTHS[d.getMonth()]}, ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`; };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = (id, cls = '') => `<svg class="i ${cls}"><use href="#i-${id}"/></svg>`;
const firstName = n => String(n || '').trim().split(/\s+/)[0] || '';
const bachList = arr => 'Bach ' + (arr.length === 1 ? arr[0] : arr.slice(0, -1).join(', ') + ' & ' + arr[arr.length - 1]);

/* ---------- state ---------- */
// S = shared data (from the database, cached on the device for offline use)
// L = this device only (which changes you've seen, calendar file names)
let S = readJSON(CACHE) || { snapshots: {}, ticks: {}, changes: [], template: DEFAULT_TEMPLATE, feeds: {} };
let L = Object.assign({ seenChangeId: 0, icsMap: {} }, readJSON(LOCAL) || {});
let session = null, member = null, online = false;
let needCode = false; // signed in with a password, but still owes the code from the authenticator app
let sec = { codes: [], passkeys: null, setup: null }; // sign-in security card in Settings
let role = L.role || 'owner', cover = L.cover || [], people = { members: [], requests: [], cover: [] };
const isOwner = () => role === 'owner';
const coverNow = () => { const t = todayStr(); return cover.find(c => addDays(c.start_date, -1) <= t && t <= c.end_date); };
const nextCover = () => { const t = todayStr(); return cover.filter(c => c.start_date > t).sort((a, b) => a.start_date < b.start_date ? -1 : 1)[0]; };
const ui = { tab: 'today', calMode: null, monthAnchor: null, weekAnchor: null, auth: 'signin', busy: false };

function readJSON(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } }
function writeJSON(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }
const saveCache = () => writeJSON(CACHE, S);
const saveLocal = () => writeJSON(LOCAL, L);

/* ---------- database ---------- */
// dates the booking coordinator closed are never guest changes or cancellations
const notBlock = r => !coordinatorBlock({ name: r.name, nights: r.nights });
const changeFromRow = r => ({ id: r.id, at: r.at, bach: r.bach, type: r.type, name: r.name, start: r.start_date, end: r.end_date, nights: r.nights, was: r.was, detail: r.detail, source: r.source });

// the Changes list loads the last 30 days; "Show older" adds a month at a time
const chgSince = () => new Date(Date.now() - 30 * 86400000 * (ui.chgMonths || 1)).toISOString();
async function loadAll() {
  try { await flushTicks(); } catch {}
  try { await flushOutbox(); } catch {}
  const [snap, ticks, changes, settings] = await Promise.all([
    sb.from('rihct_snapshots').select('bach,kind,at,bookings,coverage'),
    sb.from('rihct_ticks').select('id,done_at').gte('id', addDays(todayStr(), -60)),
    sb.from('rihct_changes').select('*').gte('at', chgSince()).order('id', { ascending: false }).limit(3000),
    sb.from('rihct_settings').select('key,value'),
  ]);
  for (const r of [snap, ticks, changes, settings]) if (r.error) throw r.error;
  const snaps = {};
  for (const r of snap.data) (snaps[r.bach] ||= {})[r.kind] = { at: r.at, bookings: r.bookings, coverage: r.coverage };
  S.snapshots = snaps;
  S.ticks = Object.fromEntries(ticks.data.map(t => [t.id, t.done_at]));
  for (const [id, at] of Object.entries(L.pendingTicks || {})) { if (at) S.ticks[id] = at; else delete S.ticks[id]; } // not sent yet
  S.changes = changes.data.filter(notBlock).map(changeFromRow);
  const tpl = settings.data.find(x => x.key === 'template');
  S.template = tpl ? tpl.value : DEFAULT_TEMPLATE;
  const tpls = settings.data.find(x => x.key === 'templates');
  S.templates = tpls ? tpls.value : {};
  const phs = settings.data.find(x => x.key === 'phones');
  S.phones = phs ? phs.value : {};
  const regs = settings.data.find(x => x.key === 'regulars');
  S.regulars = regs ? regs.value : {};
  const rets = settings.data.find(x => x.key === 'returning');
  S.returning = rets ? rets.value : {};
  const pr = settings.data.find(x => x.key === 'prices');
  S.prices = pr ? pr.value : null;
  const sea = settings.data.find(x => x.key === 'season');
  S.season = sea ? sea.value : null;
  const mc = settings.data.find(x => x.key === 'maint');
  S.maintCfg = mc ? mc.value : null;
  const [td, mt] = await Promise.all([
    sb.from('rihct_tides').select('day,seq,t,h,kind').gte('day', addDays(todayStr(), -40)).lte('day', addDays(todayStr(), 200)).order('day').order('seq').limit(1500),
    sb.from('rihct_maint').select('*').order('done_on', { ascending: false }).order('id', { ascending: false }).limit(500),
  ]);
  if (!td.error) { S.tides = {}; for (const r of td.data) (S.tides[r.day] ||= []).push({ t: r.t, h: +r.h, k: r.kind }); }
  if (!mt.error) S.maint = mt.data;
  const fx = await sb.from('rihct_fixit').select('*').order('at', { ascending: false }).limit(300);
  if (!fx.error) S.fixit = fx.data;
  { const cx = await sb.from('rihct_cancellations').select('*').order('cancelled_on', { ascending: false }).limit(1000); if (!cx.error) S.cancels = cx.data.filter(notBlock); }
  { const ps = await sb.from('rihct_past_stays').select('bach,name,start_date,end_date,nights,phone,email,guests').limit(5000); if (!ps.error) S.hist = ps.data; }
  if (isOwner()) { const bl = await sb.from('rihct_blacklist').select('*').order('at', { ascending: false }); if (!bl.error) S.blacklist = bl.data; }
  else S.blacklist = [];
  const gn = await sb.from('rihct_guest_notes').select('*').order('at', { ascending: false });
  if (!gn.error) S.guestNotes = gn.data;
  keepPending();
  if (!L.started) { L.started = true; L.seenChangeId = S.changes[0]?.id || 0; saveLocal(); } // first sign-in on this device: start fresh
  S.loadedAt = new Date().toISOString();
  online = true;
  saveCache();
}

// phone numbers typed into the app for guests whose CSV row has none
const phoneKey = b => `${b.bach}|${b.start}|${regKey(b.name)}`;
let _bk = null;
const resetBookings = () => { _bk = null; };
function bookingsNow() {
  if (_bk && _bk.snaps === S.snapshots && _bk.phones === S.phones) return _bk.list;
  const P = S.phones || {};
  const list = allBookings(S.snapshots).map(b => !b.phone && P[phoneKey(b)] ? { ...b, phone: P[phoneKey(b)], phoneRaw: P[phoneKey(b)], phoneManual: true } : b);
  _bk = { snaps: S.snapshots, phones: S.phones, list };
  return list;
}
async function loadPeople() {
  const [m, r, c] = await Promise.all([
    sb.from('rihct_members').select('user_id,role,display_name,email,added_at').order('added_at'),
    sb.from('rihct_requests').select('user_id,email,at').order('at'),
    sb.from('rihct_cover').select('id,user_id,start_date,end_date').order('start_date'),
  ]);
  people = { members: m.data || [], requests: r.data || [], cover: c.data || [] };
}

let reloadT;
function subscribe() {
  sb.channel('rihct')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'rihct_snapshots' }, queueReload)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'rihct_ticks' }, queueReload)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'rihct_changes' }, queueReload)
    .subscribe();
}
function queueReload() { if (needCode) return; clearTimeout(reloadT); reloadT = setTimeout(async () => { try { if (session?.offline) return backOnline(); await loadAll(); render(); } catch { if (online) { online = false; render(); } } }, 600); }

/* ---------- staying signed in with no reception ---------- */
// Supabase can drop the sign-in when it can't refresh it with no signal. This phone remembers who
// signed in (L.user) and keeps showing the saved copy until the server is reachable again;
// only a real "signed out" from the server, or tapping Sign out, shows the sign-in screen.
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
async function reachable() {
  if (navigator.onLine === false) return false;
  try { await withTimeout(fetch(`${SUPABASE_URL}/auth/v1/health`, { headers: { apikey: SUPABASE_KEY }, cache: 'no-store' }), 6000); return true; }
  catch { return false; }
}
const offlineSession = () => L.user ? { user: L.user, offline: true } : null;
function rememberUser(s) { if (s?.user && !s.offline) { L.user = { id: s.user.id, email: s.user.email }; saveLocal(); } }

async function start() {
  let s = null;
  try { s = (await withTimeout(sb.auth.getSession(), 8000)).data.session; } catch {}
  if (s) { session = s; rememberUser(s); }
  else if (L.user && !(await reachable())) { session = offlineSession(); online = false; }
  else session = null;
  sb.auth.onAuthStateChange(async (ev, s) => {
    if (ev === 'PASSWORD_RECOVERY') { needPassword = true; render(); }
    if (s) { const was = session; session = s; rememberUser(s); if (!was || was.offline) boot(); return; }
    if (!session) return;
    if (!signingOut && L.user && !(await reachable())) { session = offlineSession(); online = false; render(); return; } // no signal: stay in
    session = null; boot();
  });
  boot();
}
let signingOut = false;
// back in range: sign-in refreshed, saved ticks sent, bookings reloaded
async function backOnline() {
  if (!member && !session?.offline) return;
  if (session?.offline) {
    let s = null; try { s = (await withTimeout(sb.auth.getSession(), 8000)).data.session; } catch {}
    if (s) { session = s; rememberUser(s); boot(); }
    else if (await reachable()) { session = null; boot(); } // the sign-in has really expired
    return;
  }
  queueReload();
}
window.addEventListener('online', () => setTimeout(backOnline, 1500));
setInterval(() => { if (outboxCount() || !online) backOnline(); }, 60000);

async function flushTicks() {
  const P = L.pendingTicks || {};
  for (const [id, at] of Object.entries(P)) {
    const r = at ? await sb.from('rihct_ticks').upsert({ id, done_at: at, done_by: session?.user?.id }) : await sb.from('rihct_ticks').delete().eq('id', id);
    if (r.error) throw r.error;
    delete P[id]; L.pendingTicks = P; saveLocal();
  }
}

async function boot() {
  if (!session) { member = null; needCode = false; render(); return; }
  try {
    if (session.offline) throw new Error('offline');
    await loadCodes();
    const { data: aal, error: ae } = await sb.auth.mfa.getAuthenticatorAssuranceLevel();
    if (ae) throw ae;
    needCode = sec.codes.length > 0 && aal.currentLevel !== 'aal2';
    if (needCode) { render(); return; } // the database won't hand anything over until the code is in
    const { data, error } = await sb.from('rihct_members').select('user_id,role').eq('user_id', session.user.id).maybeSingle();
    if (error) throw error;
    member = !!data;
    if (!member) { await sb.from('rihct_requests').upsert({ user_id: session.user.id, email: session.user.email }, { ignoreDuplicates: true }); }
    else {
      role = data.role || 'owner';
      if (role === 'helper') {
        const c = await sb.from('rihct_cover').select('id,start_date,end_date').eq('user_id', session.user.id).order('start_date');
        cover = c.data || [];
      } else cover = [];
      L.role = role; L.cover = cover; saveLocal();
      if (isOwner() || coverNow()) { await loadAll(); subscribe(); }
      else { S = { snapshots: {}, ticks: {}, changes: [], template: DEFAULT_TEMPLATE }; saveCache(); }
      if (isOwner()) await loadPeople();
      loadPasskeys();
    }
  } catch (e) {
    online = false; member = member ?? (Object.keys(S.snapshots).length ? true : null); // offline: show the cached copy
  }
  render();
}

/* ---------- sign-in security: passkeys, authenticator codes, passwords ---------- */
async function loadCodes() {
  const { data, error } = await sb.auth.mfa.listFactors();
  if (error) throw error;
  sec.codes = data.totp; // verified ones only
}
async function loadPasskeys() {
  const { data, error } = await sb.auth.passkey.list().catch(error => ({ error }));
  sec.passkeys = error ? null : data || [];
  const el = document.getElementById('secBox'); if (el && !sec.setup) el.innerHTML = securityHTML();
}
const authError = e => ({
  passkey_disabled: "Passkeys aren't switched on in Supabase yet. Use your email and password for now.",
  webauthn_credential_not_found: 'That passkey isn\'t linked to an account here. Sign in with your password, then add it again in Settings.',
  webauthn_credential_exists: 'This device already has a passkey for your account.',
  email_not_confirmed: 'Please tap the confirmation link in your email first.',
}[e.code] || (e.name === 'NotAllowedError' || /not allowed|timed out|abort/i.test(e.message) ? 'Passkey cancelled.' : e.message));
// one code box covers every phone with an authenticator app on this account
async function verifyCode(code) {
  let error = new Error('No authenticator app is set up.');
  for (const f of sec.codes) { ({ error } = await sb.auth.mfa.challengeAndVerify({ factorId: f.id, code })); if (!error) return null; }
  return error;
}
async function newPasswordProblem(password) {
  return await passwordLeaked(password) ? 'That password has appeared in a known data leak, so attackers will try it. Please choose a different one.' : '';
}
function renderCode() {
  return `<div class="card auth"><h1>Enter your code</h1><p class="sub">Open your authenticator app and type the 6-digit code for RIHCT Portal.</p>
    <form id="codeForm"><label>Code<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" required></label>
      <div class="btns"><button class="btn pri" type="submit">Continue</button></div><p class="sub" id="authMsg"></p></form>
    <p class="sub"><a href="#" data-act="signout">Sign out</a></p></div>`;
}
function renderNewPassword() {
  return `<div class="card auth"><h1>Choose a new password</h1>${passwordFormHTML()}</div>`;
}
const passwordFormHTML = () => `<form id="passForm"><label>New password<input type="password" name="password" autocomplete="new-password" minlength="8" required></label>
  <div class="btns"><button class="btn sec" type="submit">Save new password</button></div><p class="sub" id="passMsg"></p></form>`;
function securityHTML() {
  const line = (x, attr, name) => `<div class="kvrow">${esc(name)} <span class="sub">added ${fmtStamp(x.created_at)}</span> <button class="iconbtn sm" ${attr}="${esc(x.id)}" aria-label="Remove">${icon('x')}</button></div>`;
  const s = sec.setup;
  return `<h3 class="ph">Passkey</h3>
    <p class="sub">Sign in with your face, fingerprint or phone PIN instead of typing a password. Add one on each phone you use.</p>
    ${(sec.passkeys || []).map(p => line(p, 'data-rmpasskey', p.friendly_name || 'Passkey')).join('')}
    <div class="btns"><button class="btn sec" data-act="passkeyAdd">Add a passkey on this device</button></div>
    <h3 class="ph">Authenticator app codes</h3>
    <p class="sub">${sec.codes.length ? 'On. Signing in also needs a 6-digit code.' : 'Off. Turn this on so a stolen password is not enough to get in.'} If two people share this account, add each person's app.</p>
    ${sec.codes.map(f => line(f, 'data-rmcode', f.friendly_name || 'Authenticator app')).join('')}
    ${s ? `<form id="codeSetupForm"><p>Scan this with your authenticator app, or <a href="${esc(s.totp.uri)}">open it on this phone</a>.</p>
      <img src="${esc(s.totp.qr_code)}" alt="QR code for your authenticator app" width="180" height="180" style="background:#fff">
      <p class="sub" style="overflow-wrap:anywhere">Or type this key in by hand: <b>${esc(s.totp.secret)}</b></p>
      <label>6-digit code from the app<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" required></label>
      <div class="btns"><button class="btn pri" type="submit">Turn on</button><button class="btn ghost" type="button" data-act="codeCancel">Cancel</button></div><p class="sub" id="codeMsg"></p></form>`
    : `<div class="btns"><button class="btn sec" data-act="codeSetup">${sec.codes.length ? 'Add another authenticator app' : 'Turn on codes'}</button></div>`}
    <h3 class="ph">Password</h3>${passwordFormHTML()}`;
}
const securityCard = () => `<div class="card"><h2>Sign-in security</h2><div id="secBox">${session?.offline || !online ? '<p class="sub">Available when you have signal.</p>' : securityHTML()}</div></div>`;
async function securityAction(el) {
  const d = el.dataset;
  if (d.act === 'passkeyAdd') {
    const { error } = await sb.auth.registerPasskey();
    if (error) return toast(authError(error));
    toast('Passkey added. Next time, tap Sign in with a passkey.'); await loadPasskeys();
  } else if (d.rmpasskey) {
    if (!confirm("Remove this passkey? It won't be able to sign in any more.")) return;
    const { error } = await sb.auth.passkey.delete({ passkeyId: d.rmpasskey });
    if (error) return toast(authError(error));
    await loadPasskeys();
  } else if (d.act === 'codeSetup') {
    const { data: all, error: le } = await sb.auth.mfa.listFactors();
    if (le) return toast(le.message);
    for (const f of all.all) if (f.factor_type === 'totp' && f.status !== 'verified') await sb.auth.mfa.unenroll({ factorId: f.id }); // half-finished setups
    const { data, error } = await sb.auth.mfa.enroll({ factorType: 'totp', issuer: 'RIHCT Portal', friendlyName: `${L.me || 'Authenticator'} ${new Date().toISOString().slice(0, 16).replace('T', ' ')}` });
    if (error) return toast(error.message);
    sec.setup = data;
  } else if (d.act === 'codeCancel') {
    const id = sec.setup?.id; sec.setup = null;
    if (id) await sb.auth.mfa.unenroll({ factorId: id });
  } else if (d.rmcode) {
    if (!confirm(sec.codes.length > 1 ? 'Remove this authenticator app?' : 'Turn off codes? A password alone will be enough to sign in.')) return;
    const { error } = await sb.auth.mfa.unenroll({ factorId: d.rmcode });
    if (error) return toast(error.message);
    await loadCodes();
  }
  render();
}

/* ---------- uploads ---------- */
async function importFiles(files) {
  if (!member) return toast('Sign in first.');
  if (!isOwner()) return toast("Only Quincy's account can update the bookings.");
  const msgs = []; let nChanges = 0, done = [], addedNames = [];
  for (const f of files) {
    const text = await f.text();
    try {
      let bach, kind, bookings;
      if (/\.ics$/i.test(f.name) || /BEGIN:VCALENDAR/.test(text.slice(0, 200))) {
        const p = parseICS(text);
        bach = L.icsMap[p.feedId] || guessBachForIcs(p.bookings) || await askBach(f.name);
        if (!bach) continue;
        L.icsMap[p.feedId] = bach; saveLocal();
        kind = 'ics'; bookings = p.bookings;
      } else {
        const c = bookingsFromCSV(text);
        bach = c.bach; kind = 'csv'; bookings = c.bookings;
      }
      const beforeAll = combineBach(bach, S.snapshots), prevAt = S.snapshots[bach]?.[kind]?.at;
      const r = applySnapshot(S.snapshots, bach, kind, bookings);
      // guests whose phone, email or guest numbers came in with this upload
      const added = [];
      if (kind === 'csv') {
        const t = todayStr(), before = combineBach(bach, S.snapshots), after = combineBach(bach, r.snaps);
        for (const b of after) {
          if (b.blocked || !b.name || b.end < t) continue;
          const a = before.find(x => x.start === b.start && normName(x.name) === normName(b.name)); if (!a) continue;
          const what = [];
          if (b.phone && !a.phone) what.push('phone');
          if (b.email && !a.email) what.push('email');
          if (guestsOf(b) != null && guestsOf(a) == null) what.push('guest numbers');
          if (what.length) added.push({ at: r.snap.at, bach, type: 'updated', name: b.name, start: b.start, end: b.end, nights: b.nights, detail: 'details added: ' + what.join(', ') });
        }
        r.changes.push(...added);
      }
      const up = await sb.from('rihct_snapshots').upsert({ bach, kind, at: r.snap.at, bookings: r.snap.bookings, coverage: r.snap.coverage, updated_by: session.user.id });
      if (up.error) throw up.error;
      if (r.past) { const pu = await sb.from('rihct_snapshots').upsert({ bach, kind: 'past', at: r.past.at, bookings: r.past.bookings, coverage: null, updated_by: session.user.id }); if (pu.error) throw pu.error; }
      if (r.changes.length) {
        const ins = await sb.from('rihct_changes').insert(r.changes.map(c => ({
          at: c.at, bach: c.bach, type: c.type, name: c.name, start_date: c.start, end_date: c.end,
          nights: c.nights, was: c.was ?? null, detail: c.detail ?? null, source: kind, created_by: session.user.id,
        })));
        if (ins.error) throw ins.error;
        const cx = cancellationRows(r.changes, beforeAll, todayStr(), prevAt ? todayStr(new Date(prevAt)) : null, kind);
        if (cx.length) await sb.from('rihct_cancellations').upsert(cx, { onConflict: 'bach,name,start_date,kind', ignoreDuplicates: true });
      }
      S.snapshots = r.snaps; nChanges += r.changes.length - added.length; done.push('Bach ' + bach);
      addedNames.push(...added.map(a => a.name.trim()));
    } catch (e) { msgs.push(`${f.name}: ${e.message || e}`); }
  }
  try { await loadAll(); } catch {}
  render();
  const an = [...new Set(addedNames)];
  const addedMsg = an.length ? ` Details now added for ${an.length > 3 ? an.slice(0, 3).join(', ') + ` and ${an.length - 3} more` : an.join(', ').replace(/, ([^,]*)$/, ' and $1')}.` : '';
  let msg = done.length ? `Updated ${[...new Set(done)].join(', ')}. ${nChanges ? nChanges + ' booking change' + (nChanges > 1 ? 's' : '') + ' found.' : an.length ? 'No booking changes.' : 'Nothing new.'}${addedMsg}` : '';
  toast((msg + ' ' + msgs.join(' ')).trim() || 'Nothing imported.');
}
function guessBachForIcs(list) {
  let best = null, bestN = 0;
  for (const bach of Object.keys(S.snapshots)) {
    const csv = S.snapshots[bach].csv; if (!csv) continue;
    const names = new Set(csv.bookings.filter(b => b.name).map(b => normName(b.name)));
    const n = list.filter(b => b.name && names.has(normName(b.name))).length;
    if (n > bestN) { best = bach; bestN = n; }
  }
  return bestN >= 3 ? best : null;
}
async function checkNow(btn) {
  if (!isOwner()) return;
  if (btn) { btn.disabled = true; btn.innerHTML = `${icon('turn')} Checking…`; }
  try {
    const { data, error } = await sb.functions.invoke('rihct-ical-sync', { body: { reason: 'app' } });
    if (error) throw error;
    if (data.skipped) toast('Checked a moment ago. Try again in a couple of minutes.');
    else {
      const n = data.results.reduce((a, r) => a + (r.changes?.length || 0), 0);
      const bad = data.results.filter(r => !r.ok);
      toast(bad.length ? `Couldn't read ${bad.map(r => 'Bach ' + r.bach).join(', ')}.` : n ? `${n} change${n > 1 ? 's' : ''} found.` : 'All up to date. No changes.');
    }
    await loadAll();
  } catch (e) { toast('Check failed: ' + (e.message || e)); }
  render();
}

/* ---------- phone alerts ---------- */
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
function alertStatusHTML() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return isIOS && !standalone
      ? `On iPhone, alerts only work from the home-screen app. In Safari tap Share, then <b>Add to Home Screen</b>, open the app from that icon and come back here.`
      : `This browser can't receive alerts. Try Chrome on Android or the home-screen app on iPhone.`;
  }
  if (Notification.permission === 'denied') return `Alerts are blocked for this app in your phone's settings. Allow notifications for it, then come back here.`;
  if (L.pushOn && Notification.permission === 'granted') return `<p style="margin:0 0 10px">On. This phone gets an alert after the 8 am check when a booking in the next 30 days is new, cancelled or moved.</p>
    <div class="btns"><button class="btn sec" data-act="alertTest">Send test alert</button><button class="btn ghost" data-act="alertsOff">Turn off</button></div>`;
  return `<p style="margin:0 0 10px">Get an alert on this phone after the 8 am check when a booking in the next 30 days is new, cancelled or moved.</p>
    <div class="btns"><button class="btn pri" data-act="alertsOn">Turn on alerts</button></div>`;
}
function b64urlToBytes(s) { const p = '='.repeat((4 - s.length % 4) % 4); const r = atob((s + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from([...r].map(c => c.charCodeAt(0))); }
async function enableAlerts(btn) {
  try {
    if (btn) btn.disabled = true;
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { toast('Alerts not allowed.'); render(); return; }
    const reg = await navigator.serviceWorker.ready;
    const sub = (await reg.pushManager.getSubscription()) || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlToBytes(VAPID_PUBLIC) });
    const j = sub.toJSON();
    const { error } = await sb.from('rihct_push_subs').upsert({ endpoint: j.endpoint, subscription: j, device: `${L.me || 'Phone'} · ${isIOS ? 'iPhone' : /Android/.test(navigator.userAgent) ? 'Android' : 'Computer'}`, user_id: session.user.id });
    if (error) throw error;
    L.pushOn = true; saveLocal(); toast('Alerts are on for this phone.');
  } catch (e) { toast('Could not turn on alerts: ' + (e.message || e)); }
  render();
}
async function disableAlerts() {
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) { await sb.from('rihct_push_subs').delete().eq('endpoint', sub.endpoint); await sub.unsubscribe(); }
  } catch {}
  L.pushOn = false; saveLocal(); toast('Alerts are off for this phone.'); render();
}

/* ---------- SMS ---------- */
const DEFAULT_REGULAR = "Kia ora {first}, welcome back to Rangitoto! It's {me} here. Great to have you staying with us again {fromwhen}. Let me know roughly when you're arriving, and give us a shout if you need anything. Enjoy your stay!";
const regKey = n => String(n || '').toLowerCase().replace(/[^a-z ]/g, '').replace(/\s+/g, ' ').trim();
function isRegular(b) {
  if (!b || b.blocked || !b.name) return false;
  const v = (S.regulars || {})[regKey(b.name)];
  if (v !== undefined) return !!v;
  return /\b(VIP|repeat|regular)/i.test(b.notes || '');
}
// "Been before": same bach again, or back on the island at a bach that's new to them
const DEFAULT_RET = {
  same: {
    ib: "Kia ora {first}, it's {me} from Rangitoto. Great to see you booked in with us again at Bach {bach}, and we're looking forward to having you back {when}! You'll know the ropes by now, but if you'd like a refresher on anything, or need a hand when you arrive, just give us a shout. Let me know roughly when you're arriving. Enjoy your stay!",
    52: "Kia ora {first}, it's {me} from Rangitoto. Great to see you booked in again at Bach 52, and we're looking forward to having you back {when}! You'll know the ropes by now, but {partner} and I are on the island if you need anything, so just text me on this number. Enjoy your stay!",
  },
  other: {
    ib: "Kia ora {first}, it's {me} from Rangitoto. Lovely to have you back on the island! {When} you'll be at Bach {bach} in Islington Bay, so a few things are different. Check-in is from 12pm. From the ferry it's about a 1.5-hour walk along the road towards Islington Bay, or by water taxi or boat you'll likely be dropped at Islington Bay wharf, 2 minutes from the bach. Sometime after you arrive, {partner} or I will pop over to show you how the off-grid systems work here. Let me know roughly when you're arriving. Safe travels!",
    52: "Kia ora {first}, it's {me} from Rangitoto. Lovely to have you back on the island! {When} you'll be at Bach 52, a 5-minute walk from Rangitoto Wharf, and you'll have been sent all the check-in details for it. {partner} and I are on the island, so if you have any questions during your stay, feel free to text me on this number. Safe travels!",
  },
};
// season note added to the end of every message, picked by the arrival date
const DEFAULT_SEASON = {
  from: 11, to: 4, // summer runs from the start of November to the end of April; the rest is winter
  summer: "A few summer reminders: the island is very dry at this time of year, and no fires of any kind are permitted on Rangitoto, including candles. The only exception is the bach barbecue, so please only use it in its usual spot and never leave it unattended. Don't close the hood while the grill side is on, and keep anything that can catch alight, like corn husks, off the open flames. Please also check where the fire extinguishers and fire blanket are when you arrive. Water comes from rain tanks and is precious in summer, so please go easy on it and try not to waste any. Thanks so much!",
  winter: "A heads-up for winter: the baches have no heating, so please bring plenty of warm layers and warm sleepwear. There are hot water bottles and a few woolly blankets in the bach, but if you feel the cold, a sleeping bag or extra blankets are a good idea. Please also remember that no fires of any kind are permitted on Rangitoto, including candles. The bach barbecue is the only exception. When using it, please don't close the hood while the grill side is on, and keep anything that can catch alight, like corn husks, off the open flames.",
};
const seasonCfg = () => ({ ...DEFAULT_SEASON, ...(S.season || {}) });
function seasonOf(date) {
  const c = seasonCfg(), m = +date.slice(5, 7);
  const summer = c.from <= c.to ? (m >= c.from && m <= c.to) : (m >= c.from || m <= c.to);
  return summer ? 'summer' : 'winter';
}
const MONTH_NAMES = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const KINDS = { checkin: 'First time', same: 'Been before, same bach', other: 'Been before, new bach', regular: 'Regular' };
const tplKey = (bach, kind) => kind === 'regular' ? 'regular' : kind === 'same' || kind === 'other' ? kind + bach : bach;
const baseTpl = (bach, kind) => {
  const T = S.templates || {};
  if (kind === 'regular') return T.regular || DEFAULT_REGULAR;
  if (kind === 'same' || kind === 'other') return T[kind + bach] || DEFAULT_RET[kind][bach === '52' ? 52 : 'ib'];
  return T[bach] || S.template || DEFAULT_TEMPLATE;
};
// earlier stays by the same guest (name, email or phone), from the bookings and CSVs the app holds
// a booking that was later cancelled is not a stay, even if an old CSV copy still lists it
const wasCancelled = x => (S.cancels || []).some(c => c.kind === 'cancelled' && c.bach === x.bach && c.start_date === x.start && regKey(c.name) === regKey(x.name));
const cancelledBefore = b => (S.cancels || []).filter(c => c.kind === 'cancelled' && regKey(c.name) === regKey(b.name) && c.start_date !== b.start);
// the month the app's stay records start (the earliest old CSV stay), e.g. "Nov 2025"
function recordsSince() {
  const h = (S.hist || []).reduce((m, x) => !m || x.start_date < m ? x.start_date : m, null);
  if (!h) return '';
  const d = toD(h); return `${MONTH_NAMES[d.getUTCMonth()].slice(0, 3)} ${d.getUTCFullYear()}`;
}
function pastStays(b) {
  if (!b || b.blocked || !b.name) return [];
  const n = regKey(b.name), e = (b.email || '').trim().toLowerCase(), ph = digits(b.phone);
  const t = todayStr();
  const live = bookingsNow(), have = new Set(live.map(x => x.bach + '|' + x.start));
  // stays from the old CSV exports, before the app started (kept apart from the calendar)
  const old = (S.hist || []).filter(h => !have.has(h.bach + '|' + h.start_date))
    .map(h => ({ bach: h.bach, name: h.name, start: h.start_date, end: h.end_date, nights: h.nights, phone: h.phone, email: h.email, adults: h.guests, children: null, fromHist: true }));
  return [...live, ...old].filter(x => !x.blocked && x.name && x.start < b.start && x.end <= b.start && x.end <= t && !wasCancelled(x) &&
    ((n && regKey(x.name) === n) || (e && (x.email || '').trim().toLowerCase() === e) || (ph.length >= 7 && digits(x.phone) === ph)));
}
function guestStatus(b) {
  if (isRegular(b)) return { kind: 'regular' };
  const here = b.baches?.length ? b.baches : [b.bach];
  const past = pastStays(b), manual = (S.returning || {})[regKey(b.name)];
  const where = [...new Set(past.map(x => x.bach))];
  if (manual === 'no') return { kind: 'checkin' };
  if (manual === 'same' || manual === 'other') return { kind: manual, n: past.length, where, manual: true };
  if (!past.length) return { kind: 'checkin' };
  return { kind: past.some(x => here.includes(x.bach)) ? 'same' : 'other', n: past.length, where };
}
// the earlier bookings behind "been before", so it can be checked before sending
function pastStaysHTML(b, st) {
  const past = pastStays(b).sort((x, y) => x.start < y.start ? 1 : -1), cx = cancelledBefore(b);
  if (!past.length && !st.manual && !cx.length) return '';
  const n = regKey(b.name), e = (b.email || '').trim().toLowerCase(), ph = digits(b.phone);
  const why = x => [n && regKey(x.name) === n ? 'name' : '', e && (x.email || '').trim().toLowerCase() === e ? 'email' : '', ph.length >= 7 && digits(x.phone) === ph ? 'phone' : ''].filter(Boolean).join(', ');
  const per = BACHES.map(k => [k, past.filter(x => x.bach === k).length]).filter(([, c]) => c);
  const since = recordsSince();
  const head = `<div class="pbh">↩︎ Earlier stays${past.length ? `: ${past.length} stay${past.length > 1 ? 's' : ''} since ${since || 'records began'}` : ''}</div>
    ${per.length ? `<div class="sub" style="margin:2px 0 0">${per.map(([k, c]) => `Bach ${k} ×${c}`).join(' · ')} · last stay ${fmtFull(past[0].start)}</div>
    <div class="sub" style="margin:2px 0 0;font-style:italic">The app's records start ${since || 'with the first CSV'}, so stays before then aren't counted.</div>` : ''}`;
  return `<div class="pastbox">${past.length ? `<details><summary>${head}<span class="pstmore" data-n="${past.length === 1 ? 'the stay' : 'all ' + past.length + ' stays'}"></span></summary>` : head}
    ${past.length ? past.map(x => x.fromHist ? `<div class="pst nocur"><span class="pbach ${BACH_CLASS[x.bach]}">Bach ${x.bach}</span><div><b>${fmtFull(x.start)} → ${fmtFull(x.end)}</b> · ${x.nights} night${x.nights > 1 ? 's' : ''}${guestsOf(x) != null ? ` · ${guestsOf(x)} guests` : ''}
      <div class="sub">${esc(x.name)} · matched by ${why(x)} · from the old CSVs</div></div></div>` : `<div class="pst" data-open="${esc(bkKey(x))}"><span class="pbach ${BACH_CLASS[x.bach]}">Bach ${x.bach}</span><div><b>${fmtFull(x.start)} → ${fmtFull(x.end)}</b> · ${x.nights} night${x.nights > 1 ? 's' : ''}${guestsOf(x) != null ? ` · ${guestsOf(x)} guests` : ''}
      <div class="sub">${esc(x.name)}${regKey(x.name) !== n ? '' : ''} · matched by ${why(x)}</div></div><span class="sub">›</span></div>`).join('')
      + '</details>' : st.manual ? '<p class="sub" style="margin:4px 0 0">Marked as been before by hand. There\'s no earlier stay for them in the app, which has stays back to December 2025.</p>' : '<p class="sub" style="margin:4px 0 0">No earlier stays, so they get the first-time message.</p>'}
    ${cx.length ? `<div class="pbh" style="margin-top:10px">✕ Booked before but cancelled (${cx.length})</div>${cx.map(c => `<div class="pst nocur"><span class="pbach ${BACH_CLASS[c.bach]}">Bach ${c.bach}</span><div><b>${fmtFull(c.start_date)} → ${fmtFull(c.end_date)}</b> · ${c.nights} night${c.nights > 1 ? 's' : ''}<div class="sub">${c.kind === 'moved' ? 'dates changed' : `cancelled ${c.cancelled_from && diffDays(c.cancelled_from, c.cancelled_on) > 1 ? `between ${fmtShort(c.cancelled_from)} and ${fmtShort(c.cancelled_on)}` : fmtFull(c.cancelled_on)}`}. Not counted as a stay.</div></div></div>`).join('')}` : ''}</div>`;
}
const retBadge = (st, long) => st.kind === 'same' || st.kind === 'other'
  ? ` <span class="retb" title="${KINDS[st.kind]}"${long ? ' style="white-space:normal;display:inline-block"' : ''}>↩︎${long ? ` Been before${st.n ? ` · ${st.n}× since ${recordsSince() || 'records began'}` : ''}` : st.where?.length ? ` ${st.where.join(', ')}` : ''}</span>` : '';
// "on my own" wording, worked out from the normal message unless a solo version has been written
const soloize = t => t
  .replace(/\{partner\} or I will/g, "I'll").replace(/\{partner\} or I'll/g, "I'll")
  .replace(/\{partner\} and I are/g, "I'm").replace(/\{partner\} and I/g, 'I')
  .replace(/\bWe're\b/g, "I'm").replace(/\bwe're\b/g, "I'm");
const soloTpl = (bach, kind) => (S.templates || {})['solo' + tplKey(bach, kind)] || soloize(baseTpl(bach, kind));
const tplFor = (b, kind) => L.solo ? soloTpl(b.bach, kind) : baseTpl(b.bach, kind);
const myName = () => L.me || (isOwner() ? PEOPLE[0] : 'me');
const partnerName = () => isOwner() ? (PEOPLE.find(p => p !== myName()) || PEOPLE[1]) : (L.partner || 'my colleague');
const bachWords = b => b.baches && b.baches.length > 1 ? b.baches.slice(0, -1).join(', ') + ' and ' + b.baches.at(-1) : String(b.bach);
// arrival day in words, counted from the day the text is sent: today, tomorrow, on Friday, on Friday 2 January
function whenWords(start, cap, from) {
  const n = diffDays(todayStr(), start), d = toD(start), wd = DAYS[d.getUTCDay()];
  let w = n <= 0 ? 'today' : n === 1 ? 'tomorrow' : n < 7 ? `on ${wd}` : `on ${wd} ${d.getUTCDate()} ${MONTH_NAMES[d.getUTCMonth()]}`;
  if (from) w = 'from ' + w.replace(/^on /, '');
  return cap ? w[0].toUpperCase() + w.slice(1) : w;
}
function smsText(b, kind = guestStatus(b).kind) {
  const multi = b.baches && b.baches.length > 1;
  const extra = [...new Set(gnPrior(b).map(n => (n.text_line || '').trim()).filter(Boolean))].join(' ');
  const sea = ui.noSeason?.has(bkKey(b)) ? '' : (seasonCfg()[seasonOf(b.start)] || '').trim();
  return (tplFor(b, kind) + (sea ? '\n\n' + sea : '') + (extra ? '\n\n' + extra : '')).replace(/\bBach \{bach\}/g, multi ? 'Baches {bach}' : 'Bach {bach}').replaceAll('{bach}', bachWords(b))
    .replaceAll('{When}', whenWords(b.start, true)).replaceAll('{when}', whenWords(b.start)).replaceAll('{fromwhen}', whenWords(b.start, false, true))
    .replaceAll('{me}', myName()).replaceAll('{partner}', partnerName())
    .replaceAll('{first}', firstName(b.name)).replaceAll('{name}', b.name)
    .replaceAll('{bach}', b.bach).replaceAll('{day}', fmtLong(b.start).replace(',', ''))
    .replaceAll('{date}', fmtFull(b.start)).replaceAll('{nights}', b.nights)
    .replaceAll('{checkout}', fmtLong(b.end).replace(',', ''));
}
// phones open their mail app; computers open a Gmail draft (a mailto: link does nothing on a Mac with no mail app set up)
const onPhone = /iPhone|iPad|iPod|Android/.test(navigator.userAgent);
const mailSubject = b => `Your stay at ${b.baches?.length > 1 ? 'Baches' : 'Bach'} ${bachWords(b)}, Rangitoto`;
// by email the guest doesn't have our number, so "this number" becomes this phone's number (Settings › This phone)
function emailText(b, kind) {
  const t = smsText(b, kind), num = (L.myPhone || '').trim();
  return num ? t.replace(/\bthis number\b/g, num)
    : t.replace(/feel free to text me on this number/g, 'just reply to this email').replace(/just text me on this number/g, 'just reply to this email').replace(/\bthis number\b/g, 'this email');
}
const mailHref = (b, kind) => onPhone
  ? `mailto:${b.email}?subject=${encodeURIComponent(mailSubject(b))}&body=${encodeURIComponent(emailText(b, kind))}`
  : `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(b.email)}&su=${encodeURIComponent(mailSubject(b))}&body=${encodeURIComponent(emailText(b, kind))}`;
const mailTarget = onPhone ? '' : ' target="_blank" rel="noopener"';
const smsHref = (b, kind) => `sms:${b.phone}${/iPhone|iPad|Macintosh/.test(navigator.userAgent) ? '&' : '?'}body=${encodeURIComponent(smsText(b, kind))}`;

/* ---------- rendering ---------- */
const TABS = [
  { id: 'today', label: 'Today', icon: 'home' },
  { id: 'calendar', label: 'Calendar', icon: 'cal' },
  { id: 'todos', label: 'To-dos', icon: 'list' },
  { id: 'changes', label: 'Changes', icon: 'hist' },
];
const unseenCount = () => S.changes.filter(c => c.id > (L.seenChangeId || 0)).length;
function renderNav() {
  const show = !!member;
  document.getElementById('topnav').style.visibility = show ? '' : 'hidden';
  document.getElementById('bottomnav').classList.toggle('hidden', !show);
  document.getElementById('uploadBtn').classList.toggle('hidden', !show || !isOwner());
  document.getElementById('settingsBtn').classList.toggle('hidden', !show);
  const n = unseenCount();
  const b = t => t.id === 'changes' && n ? `<span class="badge">${n}</span>` : '';
  document.getElementById('topnav').innerHTML = TABS.map(t => `<button data-tab="${t.id}" class="${ui.tab === t.id ? 'on' : ''}">${icon(t.icon)}${t.label}${b(t)}</button>`).join('');
  document.getElementById('bottomnav').innerHTML = TABS.map(t => `<button data-tab="${t.id}" class="${ui.tab === t.id ? 'on' : ''}">${icon(t.icon)}<span>${t.label}</span>${b(t)}</button>`).join('');
}
function render() {
  renderNav();
  const m = document.getElementById('main');
  if (!session && !(member && !online)) { m.innerHTML = renderSignIn(); mountCaptcha(document.getElementById('captcha'), t => { const el = document.getElementById('authMsg'); if (el) el.textContent = t; }); return; }
  if (needCode) { if (!document.getElementById('codeForm')) m.innerHTML = renderCode(); return; } // don't wipe a half-typed code
  if (needPassword && session && !session.offline) { if (!document.getElementById('passForm')) m.innerHTML = renderNewPassword(); return; }
  if (member === false) { m.innerHTML = renderWaiting(); return; }
  if (member == null) { m.innerHTML = `<div class="card"><p class="sub">Loading…</p></div>`; return; }
  if (!isOwner() && !coverNow() && ui.tab !== 'settings') { m.innerHTML = renderNotCovering(); return; }
  const B = bookingsNow();
  const offline = !online ? `<div class="banner">${icon('info')} No signal. Showing the copy saved on this phone${S.loadedAt ? ' from ' + fmtStamp(S.loadedAt) : ''}.${outboxCount() ? ` ${outboxCount()} change${outboxCount() > 1 ? 's' : ''} will sync when you're back in range.` : ' Anything you add, tick or change will sync when you\'re back in range.'}</div>` : '';
  if (!Object.keys(S.snapshots).length && ui.tab !== 'settings') { m.innerHTML = offline + renderWelcome(); return; }
  m.innerHTML = offline + ({ today: renderToday, calendar: renderCalendar, todos: renderTodos, changes: renderChanges, settings: renderSettings, blacklist: renderBlacklist, guestnotes: renderGuestNotes, maint: renderMaint, fixit: renderFixit, cancels: renderCancels }[ui.tab])(B);
  if (ui.tab === 'changes' && S.changes.length) { L.seenChangeId = S.changes[0].id; saveLocal(); setTimeout(renderNav, 1500); }
}

function renderSignIn() {
  const up = ui.auth === 'signup';
  return `<div class="card auth"><h1>${up ? 'Create your account' : 'Sign in'}</h1>
    <p class="sub">${up ? 'Use your own email. Once you have confirmed it, Quincy\'s account gives you access.' : 'Bookings, ticks and changes are shared between everyone signed in.'}</p>
    <form id="authForm">
      <label>Email<input type="email" name="email" autocomplete="email" required></label>
      <label>Password<input type="password" name="password" autocomplete="${up ? 'new-password' : 'current-password'}" minlength="8" required></label>
      <div id="captcha"></div>
      <div class="btns"><button class="btn pri" type="submit">${up ? 'Create account' : 'Sign in'}</button>${up || !window.PublicKeyCredential ? '' : '<button class="btn sec" type="button" data-act="passkeyIn">Sign in with a passkey</button>'}</div>
      <p class="sub" id="authMsg"></p>
    </form>
    <p class="sub">${up ? 'Already have an account?' : 'First time here?'} <a href="#" data-act="${up ? 'toSignin' : 'toSignup'}">${up ? 'Sign in' : 'Create an account'}</a>
    ${up ? '' : ` · <a href="#" data-act="forgot">Forgot password</a>`}</p></div>`;
}
const fmtRange = c => `${fmtDay(c.start_date)} to ${fmtDay(c.end_date)}`;
function renderNotCovering() {
  const n = nextCover();
  return `<div class="card"><h1>Kia ora${L.me ? ' ' + esc(L.me) : ''}</h1>
    <p>You're not covering at the moment, so the bookings are hidden.</p>
    <p class="sub">${n ? `Your next cover is <b>${fmtRange(n)}</b>. The bookings open the day before it starts.` : 'Quincy will add your cover dates. The bookings open the day before your cover starts.'}</p>
    <div class="btns"><button class="btn sec" data-act="recheck">Check again</button><button class="btn ghost" data-tab="settings">${icon('gear')} Settings</button></div></div>`;
}
function renderWaiting() {
  return `<div class="card"><h1>Almost there</h1><p>You're signed in as <b>${esc(session.user.email)}</b>, but this account hasn't been given access to the bookings yet.</p>
    <p class="sub">Quincy has been sent your request and can approve it in Settings › People. Once approved, tap Check again.</p>
    <div class="btns"><button class="btn sec" data-act="recheck">Check again</button><button class="btn ghost" data-act="signout">Sign out</button></div></div>`;
}
function renderWelcome() {
  if (!isOwner()) return `<div class="card"><h1>Bach Bookings</h1><p>No bookings to show yet.</p></div>`;
  return `<div class="card"><h1>Bach Bookings</h1>
  <p>No bookings yet. Tap <b>Check now</b> to read the Holiday Houses calendars, then upload each bach's CSV to add phone numbers and guest counts.</p>
  <div class="btns"><button class="btn pri" data-act="check">${icon('turn')} Check now</button><button class="btn sec" data-act="upload">${icon('up')} Upload CSV</button></div></div>`;
}

function taskHTML(t) {
  const done = !!S.ticks[t.id];
  const cb = `<input type="checkbox" data-tick="${esc(t.id)}" ${done ? 'checked' : ''} aria-label="Done">`;
  if (t.kind === 'remind') return `<div class="task remind ${done ? 'done' : ''}">${cb}<span class="bell">🔔</span><div class="txt" data-open="${esc(bkKey(t.b))}">${t.leaving ? 'Before they leave, remind' : 'Remind'} <b>${esc(firstName(t.b.name))}</b> (Bach ${t.b.bach}): ${esc(t.text)}</div></div>`;
  if (t.kind === 'fix') return fixLineHTML(t.x, { bachTag: true, noBach: true });
  if (t.kind === 'maint') return `<div class="task maint">${icon('spark')}<div class="txt"><b>${esc(t.cfg.label)} ${t.over > 0 ? 'overdue' : 'due'}</b>${t.last ? ` <span class="phone">(last done ${fmtShort(t.last.done_on)})</span>` : ''}</div><span class="where">Bach ${t.bach}</span><button class="act" data-mlog="${t.bach}" data-job="${esc(t.job)}">Log it</button></div>`;
  if (t.kind === 'text') {
    const b = t.b;
    const ph = b.phone ? `<span class="phone">(${esc(b.phone)})</span>` : `<span class="warn">${b.email ? 'no phone, can email' : 'no phone or email'}</span>`;
    const st = guestStatus(b), reg = st.kind === 'regular', ret = st.kind === 'same' || st.kind === 'other';
    const act = b.phone ? `<a class="act" href="${esc(smsHref(b))}" data-stop>${icon('send')}${reg || ret ? 'Welcome' : 'Text'}</a>`
      : b.email ? `<a class="act" href="${esc(mailHref(b))}"${mailTarget} data-stop>${icon('mail')}Email</a>` : '';
    return `<div class="task text ${done ? 'done' : ''}">${cb}${icon('send')}<div class="txt" data-open="${esc(bkKey(b))}">Send ${reg || ret ? 'welcome-back ' : ''}text to <b>${esc(b.name)}</b>${reg ? ' <span class="star" title="Regular">★</span>' : ''}${retBadge(st)}${blBadge(b)}${gnBadge(b)} ${ph} checking-in to <b>${b.baches?.length > 1 ? 'Baches' : 'Bach'} ${bachWords(b)}</b></div>${act}</div>`;
  }
  const map = { clean: ['clean', 'spark', 'Clean'], turn: ['turn', 'turn', 'Turnover'], dbl: ['dbl', 'bolt', 'Double Turnover'] }[t.kind];
  return `<div class="task ${map[0]} ${done ? 'done' : ''}">${cb}${icon(map[1])}<div class="txt">${map[2]}</div><span class="where">${bachList(t.baches)}</span></div>`;
}
function dayBlock(date, B, opts = {}) {
  const ts = tasksForApp(date, B);
  if (!ts.length && !opts.showEmpty) return '';
  const isToday = date === todayStr();
  return `<div class="day ${isToday ? 'today' : ''}"><h3>${opts.title || fmtLong(date)}${isToday && !opts.title ? ' · Today' : ''}</h3>
    ${ts.length ? ts.map(taskHTML).join('') : `<div class="empty">Nothing to do.</div>`}</div>`;
}
function statusHTML() {
  const now = Date.now();
  const lines = BACHES.filter(b => S.snapshots[b]).map(b => {
    const s = S.snapshots[b];
    const parts = ['ics', 'csv'].filter(k => s[k]).map(k => {
      const age = (now - new Date(s[k].at)) / 86400000;
      const stale = k === 'ics' ? age > 1.2 : age > 14;
      return `<span class="${stale ? 'stale' : ''}">${k === 'csv' ? 'CSV' : 'Calendar'} ${fmtStamp(s[k].at)}</span>`;
    });
    return `<div><b>Bach ${b}</b> · ${parts.join(' · ')}</div>`;
  });
  return `<div class="status">${lines.join('')}</div>`;
}

function renderToday(B) {
  const t = todayStr(), tm = addDays(t, 1);
  const n = unseenCount();
  const banner = n ? `<div class="banner">${icon('hist')} ${n} new change${n > 1 ? 's' : ''} since you last looked <button class="btn sec" data-tab="changes">View</button></div>` : '';
  const cards = BACHES.map(bach => {
    const b = B.find(x => x.bach === bach && x.start <= t && x.end > t);
    if (!b) {
      const next = B.find(x => x.bach === bach && x.start > t && !x.blocked);
      return `<div class="tn vacant"><div class="b">Bach ${bach}</div><div class="n" style="color:var(--muted)">Empty tonight</div><div class="m">${next ? `Next: ${esc(next.name)}, ${fmtDay(next.start)}` : 'No upcoming bookings'}</div>${fixOpen(bach).length ? `<div class="m fxb">🛠 ${fixOpen(bach).length} job${fixOpen(bach).length > 1 ? 's' : ''} to fix</div>` : ''}</div>`;
    }
    if (b.blocked) return `<div class="tn cblk" data-open="${esc(bkKey(b))}"><div class="b">Bach ${bach}</div><div class="n">Blocked</div><div class="m">until ${fmtDay(b.end)}</div>${fixOpen(bach).length ? `<div class="m fxb">🛠 ${fixOpen(bach).length} job${fixOpen(bach).length > 1 ? 's' : ''} to fix</div>` : ''}</div>`;
    const night = diffDays(b.start, t) + 1, g = guestsOf(b);
    return `<div class="tn ${BACH_CLASS[bach]}" data-open="${esc(bkKey(b))}" style="cursor:pointer"><div class="b">Bach ${bach}</div><div class="n">${esc(b.name)}${blBadge(b)}${gnBadge(b)}</div>${fixOpen(bach).length ? `<div class="m fxb">🛠 ${fixOpen(bach).length} job${fixOpen(bach).length > 1 ? 's' : ''} to fix</div>` : ''}
      <div class="m">Night ${night} of ${b.nights}${g != null ? ` · ${g} guest${g === 1 ? '' : 's'}` : ''} · leaves ${fmtDay(b.end)}</div></div>`;
  }).join('');
  const who = L.me ? '' : isOwner()
    ? `<div class="banner">${icon('user')} Whose phone is this? It's used to sign your check-in texts. ${PEOPLE.map(p => `<button class="btn sec" data-me="${p}">${p}</button>`).join('')}</div>`
    : `<div class="banner">${icon('user')} Add your name so the check-in texts are signed by you. <button class="btn sec" data-tab="settings">Add my name</button></div>`;
  const cv = !isOwner() && coverNow() ? `<div class="banner">${icon('date')} You're covering ${fmtRange(coverNow())}${L.solo ? ', on your own' : L.partner ? ' with ' + esc(L.partner) : ''}. <button class="btn sec" data-tab="settings">Change</button></div>` : '';
  return `${who}${cv}${banner}
  <div class="card"><h1>${fmtLong(t)}</h1><div class="sub">Who's in tonight</div><div class="tonight">${cards}</div></div>
  ${tidesCardHTML()}
  <div class="card"><h2>Today and tomorrow</h2>
    ${dayBlock(t, B, { showEmpty: true, title: 'Today' })}
    ${dayBlock(tm, B, { showEmpty: true, title: 'Tomorrow · ' + fmtLong(tm) })}
  </div>
  ${fixCardHTML()}
  ${maintCardHTML()}
  ${!isOwner() ? '' : `<div class="card"><div class="row"><h2>Data</h2><span class="spacer"></span><button class="btn sec" data-act="check">${icon('turn')} Check now</button><button class="btn ghost" data-tab="settings">${icon('gear')}</button></div>
  <p class="sub" style="margin:6px 0 0">The calendars are checked automatically every morning at 8 am.</p>${statusHTML()}</div>`}`;
}

function weekSection(title, from, B, open) {
  const days = [...Array(7)].map((_, i) => addDays(from, i));
  const count = days.reduce((n, d) => n + tasksForApp(d, B).length, 0);
  const body = days.map(d => dayBlock(d, B)).join('') || `<div class="empty">No to-dos this week.</div>`;
  return `<details class="card week" ${open ? 'open' : ''}><summary><h2>${title}</h2><span class="sub">(${count} task${count === 1 ? '' : 's'})</span>${icon('down', 'chev')}</summary>${body}</details>`;
}
function renderTodos(B) {
  const m = mondayOf(todayStr());
  return weekSection("This week's To-dos", m, B, true) + weekSection("Next week's To-dos", addDays(m, 7), B, false) + weekSection('Week after', addDays(m, 14), B, false);
}

function calMode() { return ui.calMode || (window.innerWidth >= 820 ? 'month' : 'week'); }
function dayFlag(date, B) { const t = tasksFor(date, B); return t.some(x => x.kind === 'dbl') ? 'dbl' : t.some(x => x.kind === 'turn') ? 'turn' : null; }
function renderCalendar(B) {
  const mode = calMode();
  const seg = `<div class="seg"><button data-cal="week" class="${mode === 'week' ? 'on' : ''}">Week</button><button data-cal="month" class="${mode === 'month' ? 'on' : ''}">Month</button></div>`;
  const legend = `<div class="legend">${BACHES.map(b => `<span><i class="${BACH_CLASS[b]}"></i>Bach ${b}</span>`).join('')}<span><i class="cblk"></i>Blocked</span><span style="color:var(--dbl-ink)">${icon('bolt')} Double turnover</span><span style="color:var(--turn-ink)">${icon('turn')} Turnover</span>${S.tides && Object.keys(S.tides).length ? '<span style="color:var(--tide)">▲ High tide (Auckland)</span>' : ''}</div>`;
  return `<div class="card">${mode === 'month' ? renderMonth(B, seg) : renderWeek(B, seg)}${legend}</div>`;
}
function renderMonth(B, seg) {
  const t = todayStr();
  const anchor = ui.monthAnchor || t.slice(0, 7) + '-01';
  const d0 = toD(anchor);
  let w = mondayOf(anchor);
  const monthEnd = addDays(fromD(new Date(Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth() + 1, 1))), -1);
  let html = `<div class="calhead"><button class="iconbtn" data-month="-1" aria-label="Previous month">${icon('l')}</button><h2>${MONTHS_LONG[d0.getUTCMonth()]} ${d0.getUTCFullYear()}</h2><button class="iconbtn" data-month="1" aria-label="Next month">${icon('r')}</button></div>
  <div class="row" style="justify-content:center;margin-bottom:10px">${seg}<button class="btn sec" data-month="0" style="padding:6px 14px;font-size:14px">Today</button></div>
  <div class="dow">${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(x => `<div>${x}</div>`).join('')}</div>`;
  while (w <= monthEnd) {
    const days = [...Array(7)].map((_, i) => addDays(w, i));
    const cells = days.map((d, i) => {
      const f = dayFlag(d, B);
      const cls = ['dc', d.slice(0, 7) !== anchor.slice(0, 7) ? 'other' : '', d === t ? 'today' : '', f === 'dbl' ? 'dbl' : ''].join(' ');
      const flag = f === 'dbl' ? `<span class="flag">${icon('bolt')}</span>` : f === 'turn' ? `<span class="flag t">${icon('turn')}</span>` : '';
      const hi = (S.tides?.[d] || []).filter(x => x.k === 'H');
      const tl = hi.length ? `<span class="tdl" title="High tide ${hi.map(x => fmtT(x.t)).join(' and ')}">▲ ${hi.map(x => fmtT(x.t, true)).join(' ')}</span>` : '';
      return `<div class="${cls}" style="grid-column:${i * 2 + 1}/span 2"><span class="dn">${toD(d).getUTCDate()}</span>${flag}${tl}</div>`;
    }).join('');
    const wEnd = addDays(w, 7);
    // b.end >= w: a stay that checks out on this week's Monday still shows its check-out morning
    const bars = B.filter(b => b.start < wEnd && b.end >= w).map(b => {
      const s = diffDays(w, b.start), e = diffDays(w, b.end);
      const c1 = s < 0 ? 1 : s * 2 + 2, c2 = e >= 7 ? 15 : e * 2 + 2; // check-out on next Monday: bar runs to the week's edge, shading shows next week
      const lane = BACHES.indexOf(b.bach);
      if (c2 <= c1 || lane < 0) return '';
      const g = guestsOf(b);
      const label = b.blocked ? `Bach ${b.bach} - Blocked` : `Bach ${b.bach} - ${esc(b.name)}`;
      const cls = ['bar', b.blocked ? 'cblk' : BACH_CLASS[b.bach], b.end <= t ? 'past' : '', s < 0 ? 'cl' : '', e >= 7 ? 'cr' : '', e < 7 ? 'out' : ''].join(' ');
      // the last half-day of the bar is the check-out morning: shaded darker
      return `<div class="${cls}" style="grid-column:${c1}/${c2};grid-row:${lane + 2};--n:${c2 - c1}" data-open="${esc(bkKey(b))}" title="${esc(label)}"><span class="nm">${label}</span>${g != null && !b.blocked ? `<span class="g">(${g})</span>` : ''}</div>`;
    }).join('');
    html += `<div class="wk">${cells}${bars}</div>`;
    w = wEnd;
  }
  return html;
}
function renderWeek(B, seg) {
  const t = todayStr();
  const w = ui.weekAnchor || mondayOf(t);
  const days = [...Array(7)].map((_, i) => addDays(w, i));
  let html = `<div class="calhead"><button class="iconbtn" data-week="-1" aria-label="Previous week">${icon('l')}</button><h2>${fmtShort(days[0])} – ${fmtShort(days[6])}</h2><button class="iconbtn" data-week="1" aria-label="Next week">${icon('r')}</button></div>
  <div class="row" style="justify-content:center;margin-bottom:12px">${seg}<button class="btn sec" data-week="0" style="padding:6px 14px;font-size:14px">Today</button></div>
  <div class="wv"><div></div>${BACHES.map(b => `<div class="hd ${BACH_CLASS[b]}">Bach ${b}</div>`).join('')}`;
  for (const d of days) {
    const f = dayFlag(d, B), dd = toD(d);
    html += `<div class="wvrow ${d === t ? 'today' : ''}"><div class="dl ${d === t ? 'today' : ''}"><span class="d1">${DAYS[dd.getUTCDay()].slice(0, 3)}</span><span class="d2">${dd.getUTCDate()}</span>${(S.tides?.[d] || []).filter(x => x.k === 'H').map(x => `<span class="tdw">▲${fmtT(x.t, true)}</span>`).join('')}${f === 'dbl' ? `<span class="fl">${icon('bolt')} Double</span>` : f === 'turn' ? `<span class="fl t">${icon('turn')} Turn</span>` : ''}</div>`;
    for (const bach of BACHES) {
      const out = B.find(b => b.bach === bach && b.end === d && !b.blocked);
      const stay = B.find(b => b.bach === bach && b.start <= d && b.end > d);
      let inner = '';
      if (out) inner += `<div class="out ${BACH_CLASS[bach]}" data-open="${esc(bkKey(out))}">← out: ${esc(out.name)}</div>`;
      if (stay) {
        const isIn = stay.start === d, g = guestsOf(stay);
        inner += `<div class="stay ${stay.blocked ? 'cblk' : BACH_CLASS[bach]} ${isIn ? '' : 'cont'}" data-open="${esc(bkKey(stay))}">
          ${isIn && !stay.blocked ? `<span class="tag">→ in · ${stay.nights}n${g != null ? ` · ${g}p` : ''}</span>` : ''}
          <span class="nm">${stay.blocked ? 'Blocked' : esc(stay.name)}</span></div>`;
      }
      html += `<div class="wc ${f === 'dbl' ? 'dblday' : ''}">${inner}</div>`;
    }
    html += `</div>`;
  }
  return html + `</div>`;
}

const CHG_CATS = [
  ['new', '🆕 New bookings'], ['cx', '❌ Cancellations'], ['dates', '📅 Date changes'],
  ['guests', '👥 Guest numbers'], ['details', '📇 Details added'], ['done', '✔︎ Finished stays'],
];
function chgCat(c) {
  if (c.type === 'new') return 'new';
  if (c.type === 'cancelled') return 'cx';
  if (c.type === 'moved') return 'dates';
  if (/^details added/.test(c.detail || '')) return 'details';
  if (/nights/.test(c.detail || '')) return 'dates';
  return 'guests';
}
const chgDone = c => c.end < todayStr();
// "all" leaves out details added and finished stays; a chip shows just that kind
function chgMatch(c, cat, bach, q) {
  if (bach !== 'all' && c.bach !== bach) return false;
  if (q && !normName(c.name).includes(q)) return false;
  if (cat === 'done') return chgDone(c);
  if (q) return cat === 'all' || chgCat(c) === cat; // a name search shows everything for that guest
  if (chgDone(c)) return false;
  return cat === 'all' ? chgCat(c) !== 'details' : chgCat(c) === cat;
}
function chgRowHTML(c, seen) {
  const label = { new: 'NEW', cancelled: 'CANCELLED', moved: 'MOVED', updated: 'UPDATED' }[c.type];
  let what = `Bach ${c.bach}, ${esc(c.name)}${c.type !== 'cancelled' ? blBadge({ name: c.name }, true) + gnBadge({ name: c.name, start: c.start }) : ''}, ${fmtShort(c.start)} to ${fmtShort(c.end)}`;
  if (c.type === 'moved' && c.was) what = `Bach ${c.bach}, ${esc(c.name)}, was ${fmtShort(c.was.start)} to ${fmtShort(c.was.end)}, now ${fmtShort(c.start)} to ${fmtShort(c.end)}`;
  if (c.type === 'updated') what += `: ${esc(c.detail)}`;
  const lbl = chgCat(c) === 'details' ? 'DETAILS' : label;
  return `<div class="chg ${c.id > seen ? 'unseen' : ''}" data-open="${esc(bkKey({ bach: c.bach, start: c.start, name: c.name }))}" style="cursor:pointer"><span class="ty ${c.type}">${lbl}</span><div><div>${what}</div><div class="w">Found ${fmtStamp(c.at)} · from ${c.source === 'csv' ? 'CSV upload' : 'daily calendar check'}</div></div></div>`;
}
function chgGroup(at) {
  const d = todayStr(new Date(at)), mon = mondayOf(todayStr());
  if (d >= mon) return 'This week';
  if (d >= addDays(mon, -7)) return 'Last week';
  const x = new Date(at), n = new Date();
  if (x.getFullYear() === n.getFullYear() && x.getMonth() === n.getMonth()) return `Earlier in ${MONTHS_LONG[x.getMonth()]}`;
  return x.getFullYear() === n.getFullYear() ? MONTHS_LONG[x.getMonth()] : `${MONTHS_LONG[x.getMonth()]} ${x.getFullYear()}`;
}
function chgListHTML() {
  const cat = ui.chgCat || 'all', bach = ui.chgBach || 'all', q = normName(ui.chgQ || '');
  const pool = new Map(S.changes.map(c => [c.id, c]));
  if (q) for (const c of S.chgFound || []) pool.set(c.id, c);
  const list = [...pool.values()].filter(c => chgMatch(c, cat, bach, q)).sort((a, b) => b.id - a.id);
  const seen = L.seenChangeId || 0;
  let html = '', g = null;
  for (const c of list) {
    const h = chgGroup(c.at);
    if (h !== g) { html += `<h3 class="chgh">${h}</h3>`; g = h; }
    html += chgRowHTML(c, seen);
  }
  const span = (ui.chgMonths || 1) === 1 ? 'the last 30 days' : `the last ${ui.chgMonths} months`;
  if (!list.length) html = `<p class="sub">${q ? (ui.chgSearching ? 'Searching…' : `No changes found for “${esc(ui.chgQ)}”.`) : `Nothing here from ${span}.`}</p>`;
  const more = q ? `<p class="sub" style="margin-top:10px">Name searches look through every change ever recorded.</p>`
    : `<div class="btns" style="margin-top:10px"><button class="btn sec wide" data-act="chgOlder">Show older (${span} shown)</button></div>`;
  return html + more;
}
function chgChipsHTML() {
  const bach = ui.chgBach || 'all', cat = ui.chgCat || 'all';
  const n = k => S.changes.filter(c => chgMatch(c, k, bach, '')).length;
  return [['all', 'All'], ...CHG_CATS].map(([k, t]) => `<button class="chip ${cat === k ? 'on' : ''}" data-chgcat="${k}">${t} <b>${n(k)}</b></button>`).join('');
}
function renderChanges() {
  const cxCard = isOwner() ? `<div class="card"><div class="row"><h2>📉 Cancellations</h2><span class="spacer"></span><button class="btn sec" data-tab="cancels">Open (${(S.cancels || []).filter(c => c.kind === 'cancelled' && c.source !== 'history').length})</button></div><p class="sub" style="margin:4px 0 0">Every cancellation, how much notice was given, and whether the dates were rebooked.</p></div>` : '';
  const bach = ui.chgBach || 'all';
  return `${cxCard}<div class="card"><h1>What's changed</h1><div class="sub">Newest first. Found every morning at 8 am and whenever a CSV is uploaded.</div>
    <input id="chgSearch" type="search" placeholder="Search a guest's name" value="${esc(ui.chgQ || '')}" autocomplete="off" style="margin-top:10px">
    <div class="seg" style="margin-top:8px">${['all', ...BACHES].map(b => `<button data-chgbach="${b}" class="${bach === b ? 'on' : ''}">${b === 'all' ? 'All baches' : 'Bach ' + b}</button>`).join('')}</div>
    <div class="chips" id="chgChips">${chgChipsHTML()}</div>
    <div id="chgList" style="margin-top:4px">${chgListHTML()}</div></div>`;
}
const redrawChg = () => { const l = document.getElementById('chgList'); if (l) l.innerHTML = chgListHTML(); const c = document.getElementById('chgChips'); if (c) c.innerHTML = chgChipsHTML(); };
let chgTimer = null;
function chgSearch(v) {
  ui.chgQ = v; redrawChg();
  clearTimeout(chgTimer);
  const q = v.trim(); if (q.length < 2 || session?.offline) return;
  chgTimer = setTimeout(async () => {
    ui.chgSearching = true; redrawChg();
    const { data } = await sb.from('rihct_changes').select('*').ilike('name', `%${q.replace(/[%_,]/g, ' ')}%`).order('id', { ascending: false }).limit(300);
    ui.chgSearching = false;
    if (ui.chgQ.trim() !== q) return;
    S.chgFound = (data || []).filter(notBlock).map(changeFromRow); redrawChg();
  }, 350);
}
async function chgOlder() {
  ui.chgMonths = (ui.chgMonths || 1) + 1;
  const { data, error } = await sb.from('rihct_changes').select('*').gte('at', chgSince()).order('id', { ascending: false }).limit(3000);
  if (error) { ui.chgMonths--; return toast("Couldn't load older changes: " + error.message); }
  S.changes = data.filter(notBlock).map(changeFromRow); render();
}

function thisPhoneHTML() {
  const solo = `<label class="chk"><input type="checkbox" id="soloBox" ${L.solo ? 'checked' : ''}> Working on my own</label>`;
  if (isOwner()) return `<div class="card"><h2>This phone</h2><p class="sub">Check-in texts sent from this phone are signed by:</p>
    <div class="seg">${PEOPLE.map(p => `<button data-me="${p}" class="${(L.me || '') === p ? 'on' : ''}">${p}</button>`).join('')}</div>
    <p class="sub" style="margin-top:12px">Tick this when the other one is away, so the texts say "I" instead of naming them.</p>${solo}
    <label>Your mobile number<input id="myPhone" type="tel" inputmode="tel" value="${esc(L.myPhone || '')}" placeholder="021 123 4567"></label>
    <p class="sub">Used in emails, where the guest doesn't have your number. Texts are unchanged.</p>
    <div class="btns"><button class="btn sec" data-act="saveMyPhone">Save number</button></div></div>`;
  return `<div class="card"><h2>This phone</h2><p class="sub">Your check-in texts are signed with these names.</p>
    <label>Your name<input id="meName" value="${esc(L.me || '')}" placeholder="e.g. Sam"></label>
    <label>Working with<input id="partnerName" value="${esc(L.partner || '')}" placeholder="Their first name" ${L.solo ? 'disabled' : ''}></label>
    ${solo}
    <label>Your mobile number<input id="myPhone" type="tel" inputmode="tel" value="${esc(L.myPhone || '')}" placeholder="021 123 4567"></label>
    <p class="sub">Used in emails, where the guest doesn't have your number. Texts are unchanged.</p>
    <div class="btns"><button class="btn pri" data-act="savePhone">Save</button></div></div>`;
}
function helperSettings() {
  const mine = cover.filter(c => c.end_date >= todayStr());
  return `<div class="card"><h1>Settings</h1><h2 style="margin-top:14px">Your cover dates</h2>
    ${mine.length ? mine.map(c => `<div class="kvrow">${icon('date')} ${fmtRange(c)}${coverNow() === c ? ' <span class="pillnote">now</span>' : ''}</div>`).join('') : '<p class="sub">None booked yet. Quincy adds these.</p>'}
    <p class="sub">During your cover you can see the bookings, tick off to-dos, send texts and see changes from the day before your cover started.</p></div>
  ${thisPhoneHTML()}
  <div class="card"><h2>Phone alerts</h2><div id="alertBox" class="sub">${alertStatusHTML()}</div><p class="sub">Alerts only come through while you're covering.</p></div>
  ${securityCard()}
  <div class="card"><h2>Account</h2><p class="sub">Signed in as ${esc(session?.user?.email || '')}.</p>
    <button class="btn ghost" data-act="signout" style="color:var(--dbl-ink)">Sign out</button></div>`;
}
function peopleHTML() {
  const helpers = people.members.filter(m => m.role === 'helper');
  const t = todayStr();
  const req = people.requests.filter(r => !people.members.some(m => m.user_id === r.user_id));
  return `<div class="card"><h2>People</h2>
    <p class="sub">Cover helpers sign up with their own email on this app. They then appear here for you to approve. Helpers can only see bookings and changes during their cover dates, from the day before. They can tick off to-dos and send texts, but can't change anything else.</p>
    ${req.length ? `<h3 class="ph">Waiting for approval</h3>` + req.map(r => `<div class="person"><div><b>${esc(r.email || 'Unknown')}</b><div class="sub">asked ${fmtStamp(r.at)}</div></div>
      <input class="pname" data-name-for="${r.user_id}" placeholder="Their name">
      <div class="btns"><button class="btn pri" data-approve="${r.user_id}" data-email="${esc(r.email || '')}">Allow as helper</button><button class="btn ghost" data-decline="${r.user_id}">Decline</button></div></div>`).join('') : ''}
    <h3 class="ph">Helpers</h3>
    ${helpers.length ? helpers.map(h => {
      const cs = people.cover.filter(c => c.user_id === h.user_id && c.end_date >= addDays(t, -7));
      const now = cs.some(c => addDays(c.start_date, -1) <= t && t <= c.end_date);
      return `<div class="person"><div><b>${esc(h.display_name || h.email)}</b>${now ? ' <span class="pillnote">covering now</span>' : ''}<div class="sub">${esc(h.email || '')}</div></div>
        ${cs.map(c => `<div class="kvrow">${icon('date')} ${fmtRange(c)} <button class="iconbtn sm" data-uncover="${c.id}" aria-label="Remove these dates">${icon('x')}</button></div>`).join('') || '<div class="sub">No cover dates yet.</div>'}
        <div class="coveradd"><label>From<input type="date" data-from="${h.user_id}" min="${t}"></label><label>To<input type="date" data-to="${h.user_id}" min="${t}"></label>
        <button class="btn sec" data-addcover="${h.user_id}">Add dates</button></div>
        <button class="btn ghost" data-rmhelper="${h.user_id}" style="color:var(--dbl-ink)">Remove helper</button></div>`;
    }).join('') : '<p class="sub">No helpers yet.</p>'}
  </div>`;
}
function renderSettings() {
  if (!isOwner()) return helperSettings();
  return `<div class="card"><h1>Settings</h1>
    <h2 style="margin-top:14px">Update bookings</h2>
    <p class="sub">The calendars are read automatically at 8 am. Upload each bach's CSV from Holiday Houses to add phone numbers and guest counts. You can pick several files at once.</p>
    <div class="btns"><button class="btn pri" data-act="upload">${icon('up')} Upload CSV</button><button class="btn sec" data-act="check">${icon('turn')} Check calendars now</button></div>
    <div class="drop" id="drop">or drop files here</div>
    ${statusHTML()}
  </div>
  <div class="card"><h2>Check-in text messages</h2>
    <p class="sub">Each bach has its own message, used by the Text button on both phones. You can use {me} (whoever's phone it is), {partner} (the other one), {first}, {name}, {bach}, {when} (today, tomorrow, on Friday…), {fromwhen}, {day}, {date}, {nights} and {checkout}; they fill in automatically.</p>
    ${BACHES.map(b => `<div class="tplbox"><div class="hd2 ${BACH_CLASS[b]}">Bach ${b}</div>
      <textarea data-tpl="${b}">${esc((S.templates || {})[b] || S.template || DEFAULT_TEMPLATE)}</textarea></div>`).join('')}
    <div class="tplbox"><div class="hd2 creg">★ Regulars (welcome back)</div>
      <textarea data-tpl="regular">${esc((S.templates || {}).regular || DEFAULT_REGULAR)}</textarea></div>
    <details class="solo"><summary>↩︎ "Been before" messages</summary>
      <p class="sub">For guests who've stayed before. The app works this out from earlier bookings, or you can mark them on the booking. "Same bach" is for coming back to the same bach, "new bach" for guests who know the island but not this bach.</p>
      ${['same', 'other'].flatMap(k => BACHES.map(b => `<div class="tplbox"><div class="hd2 ${BACH_CLASS[b]}">Bach ${b}, ${k === 'same' ? 'same bach again' : 'new bach for them'}</div>
      <textarea data-tpl="${k}${b}">${esc(baseTpl(b, k))}</textarea></div>`)).join('')}
    </details>
    <details class="solo"><summary>"On my own" versions</summary>
      <p class="sub">Used when whoever is sending is working alone (ticked in This phone). They start as the messages above with the other person's name taken out. Edit them if you'd like different wording.</p>
      ${[...BACHES.map(b => [b, 'checkin']), ['78', 'regular'], ...['same', 'other'].flatMap(k => BACHES.map(b => [b, k]))].map(([b, k]) => `<div class="tplbox"><div class="hd2 ${k === 'regular' ? 'creg' : BACH_CLASS[b]}">${k === 'regular' ? '★ Regulars' : `Bach ${b}${k === 'same' ? ', been before' : k === 'other' ? ', new bach' : ''}`}, on my own</div>
      <textarea data-tpl="solo${tplKey(b, k)}">${esc(soloTpl(b, k))}</textarea></div>`).join('')}
    </details>
    <div class="btns"><button class="btn pri" data-act="savetpl">Save messages</button></div>
  </div>
  <div class="card"><h2>Season notes</h2>
    <p class="sub">Added to the end of every check-in text, chosen by the guest's arrival date. You can untick it on a booking to leave it out.</p>
    <div class="coveradd"><label>Summer starts<select id="seaFrom">${MONTH_NAMES.map((m, i) => `<option value="${i + 1}" ${seasonCfg().from === i + 1 ? 'selected' : ''}>1 ${m}</option>`).join('')}</select></label>
      <label>Summer ends<select id="seaTo">${MONTH_NAMES.map((m, i) => `<option value="${i + 1}" ${seasonCfg().to === i + 1 ? 'selected' : ''}>end of ${m}</option>`).join('')}</select></label></div>
    <p class="sub">The rest of the year is winter.</p>
    <div class="tplbox"><div class="hd2 csum">☀️ Summer</div><textarea id="seaSummer">${esc(seasonCfg().summer)}</textarea></div>
    <div class="tplbox"><div class="hd2 cwin">❄️ Winter</div><textarea id="seaWinter">${esc(seasonCfg().winter)}</textarea></div>
    <div class="btns"><button class="btn pri" data-act="saveseason">Save season notes</button></div>
  </div>
  <div class="card"><h2>Regulars</h2>
    <p class="sub">Guests on this list get the welcome-back text instead of the check-in text. One name per line, as it appears on Holiday Houses. You can also tap ★ on any booking. Bookings with "VIP" or "repeat" in the notes count as regulars too, unless you untick them.</p>
    <textarea id="regList" placeholder="e.g. Jane Smith">${esc(Object.entries(S.regulars || {}).filter(([, v]) => v).map(([k]) => k.replace(/\b\w/g, c => c.toUpperCase())).join('\n'))}</textarea>
    <div class="btns"><button class="btn pri" data-act="saveregs">Save regulars</button></div>
  </div>
  <div class="card"><h2>Phone alerts</h2><div id="alertBox" class="sub">${alertStatusHTML()}</div></div>
  ${tideSettingsHTML()}
  ${pricesSettingsHTML()}
  ${maintSettingsHTML()}
  <div class="card"><div class="row"><h2>Guest notes</h2><span class="spacer"></span><button class="btn sec" data-tab="guestnotes">Open (${(S.guestNotes || []).length})</button></div>
    <p class="sub">Reminders for guests who slipped up last time, like leaving rubbish. Not as serious as the blacklist.</p></div>
  <div class="card"><div class="row"><h2>Blacklist</h2><span class="spacer"></span><button class="btn sec" data-tab="blacklist">Open (${(S.blacklist || []).length})</button></div>
    <p class="sub">Guests who left a bach in a bad state, with photos and a report you can send to the booking coordinator.</p></div>
  ${thisPhoneHTML()}
  ${peopleHTML()}
  ${securityCard()}
  <div class="card"><h2>Account</h2><p class="sub">Signed in as ${esc(session?.user?.email || '')}. Signing out removes the bookings saved on this device until you sign in again.</p>
    <button class="btn ghost" data-act="signout" style="color:var(--dbl-ink)">Sign out</button></div>`;
}

function openBooking(key) {
  const all = bookingsNow();
  let b = all.find(x => bkKey(x) === key);
  if (!b) return openGone(key);
  const sib = b.blocked ? [] : all.filter(x => !x.blocked && x !== b && x.start === b.start && regKey(x.name) && regKey(x.name) === regKey(b.name));
  if (sib.length) b = { ...b, phone: b.phone || sib.find(x => x.phone)?.phone, baches: BACHES.filter(x => x === b.bach || sib.some(y => y.bach === x)) };
  const st = guestStatus(b), kind = (ui.sheetKind && ui.sheetKind.key === key) ? ui.sheetKind.kind : st.kind;
  const g = guestsOf(b);
  const kv = (ic, k, v) => `<div class="kv">${icon(ic)}<div><div class="k">${k}</div><div class="v">${v || '<span class="sub">–</span>'}</div></div></div>`;
  document.getElementById('sheet').innerHTML = `
    <div class="sh">${icon('bed')}<h2>Booking Details</h2><button class="iconbtn" data-act="close" aria-label="Close">${icon('x')}</button></div>
    <div class="bd">
      <div class="hero ${b.blocked ? 'cblk' : BACH_CLASS[b.bach]}" style="border:0"><div class="t">${esc(b.houseName || 'Bach ' + b.bach)}</div>
        <div class="s" style="color:var(--ink)">${fmtFull(b.start)} → ${fmtFull(b.end)} (${b.nights} night${b.nights > 1 ? 's' : ''})</div></div>
      ${b.blocked ? `<p class="sub" style="margin-top:16px">These dates are blocked on Holiday Houses.</p>` : `
      <div class="grid2">
        ${kv('user', 'Guest Name', esc(b.name) + (isRegular(b) ? ' <span class="star">★ Regular</span>' : '') + retBadge(st, true) + blBadge(b, true) + gnBadge(b, true))}
        ${kv('users', 'Guests', g != null ? `${g} (Adults: ${b.adults || 0}, Children: ${b.children || 0})` : '')}
        ${kv('mail', 'Email', b.email ? `<a href="mailto:${esc(b.email)}">${esc(b.email)}</a>` : '')}
        ${kv('phone', 'Phone', b.phone ? `<a href="tel:${esc(b.phone)}">${esc(b.phoneRaw || b.phone)}</a>` : '')}
        ${kv('date', 'Enquiry Date', esc(b.enquiry))}
        ${kv('info', 'House ID', esc(b.houseId))}
      </div>
      ${pastStaysHTML(b, st)}
      ${b.phone || b.email ? `<h3 class="ph">Message</h3><div class="seg wrap">${Object.entries(KINDS).map(([k, l]) => `<button data-kind="${k}" data-key="${esc(key)}" class="${k === kind ? 'on' : ''}">${l}${k === st.kind ? ' ✓' : ''}</button>`).join('')}</div>
        <label class="chk"><input type="checkbox" data-season="${esc(key)}" ${ui.noSeason?.has(bkKey(b)) ? '' : 'checked'}> Include ${seasonOf(b.start)} note</label>
        <div class="smsprev">${esc(b.phone ? smsText(b, kind) : emailText(b, kind))}</div>
        ${!b.phone && /this number/.test(smsText(b, kind)) && !L.myPhone ? `<p class="sub">Add your mobile number in Settings › This phone and the email will include it.</p>` : ''}` : ''}
      ${b.phone ? `<div class="btns"><a class="btn pri" href="${esc(smsHref(b, kind))}">${icon('send')} Text</a><a class="btn sec" href="tel:${esc(b.phone)}">${icon('phone')} Call</a>${b.email ? `<a class="btn sec" href="${esc(mailHref(b, kind))}"${mailTarget}>${icon('mail')} Email</a>` : ''}</div>` : (isOwner() ? `<p class="warn">No phone number in the Holiday Houses export. If you have it, add it here:</p>
        <div class="coveradd"><label>Phone<input type="tel" id="manualPhone" placeholder="021 123 4567" inputmode="tel"></label><button class="btn pri" data-addphone="${esc(key)}">Save number</button></div>`
        : `<p class="warn">No phone number for this guest yet.</p>`)}
      ${b.email && !b.phone ? `<div class="btns"><a class="btn pri" href="${esc(mailHref(b, kind))}"${mailTarget}>${icon('mail')} Email this message</a></div>` : ''}
      ${b.phoneManual && isOwner() ? `<p class="sub">Phone number added by hand. <a href="#" data-addphone="${esc(key)}" data-clear="1">Remove it</a></p>` : ''}
      ${!isOwner() ? '' : `<div class="btns"><button class="btn ghost" data-reg="${esc(key)}">${isRegular(b) ? '☆ Not a regular' : '★ Mark as a regular'}</button>
        ${st.kind === 'same' || st.kind === 'other' ? `<button class="btn ghost" data-ret="no" data-key="${esc(key)}">Not been before</button>` : st.kind === 'checkin' ? `<button class="btn ghost" data-ret="same" data-key="${esc(key)}">↩︎ Been here before</button><button class="btn ghost" data-ret="other" data-key="${esc(key)}">↩︎ Been to another bach</button>` : ''}
        ${blFind(b) ? `<button class="btn ghost bl" data-act="blview">⚠️ View blacklist entry</button>` : `<button class="btn ghost bl" data-blform="${esc(key)}">⚠️ Blacklist guest</button>`}
        <button class="btn ghost" data-gnform="${esc(key)}">🔔 Add a note for next time</button></div>`}
      ${gnSheetHTML(b, key)}
      <div class="btns"><button class="btn ghost" data-fixadd="${b.bach}">🛠 Add a fix-it job for Bach ${b.bach}</button></div>
      ${tideSheetHTML(b)}`}
      ${b.notes ? `<div class="notes" style="margin-top:18px"><div class="kv">${icon('info')}<div><div class="k">Notes</div><div class="v" style="font-size:15px">${esc(b.notes)}</div></div></div></div>` : ''}
    </div>`;
  document.getElementById('modal').classList.add('on');
}
async function peopleAction(el) {
  const d = el.dataset; let r;
  if (d.approve) {
    const name = document.querySelector(`[data-name-for="${d.approve}"]`)?.value.trim();
    if (!name) { toast('Type their name first.'); return; }
    r = await sb.from('rihct_members').insert({ user_id: d.approve, role: 'helper', display_name: name, email: d.email || null });
    if (!r.error) { await sb.from('rihct_requests').delete().eq('user_id', d.approve); toast(`${name} can now sign in. Add their cover dates below.`); }
  } else if (d.decline) {
    r = await sb.from('rihct_requests').delete().eq('user_id', d.decline);
  } else if (d.addcover) {
    const from = document.querySelector(`[data-from="${d.addcover}"]`).value, to = document.querySelector(`[data-to="${d.addcover}"]`).value;
    if (!from || !to || to < from) { toast('Pick a start date and an end date.'); return; }
    r = await sb.from('rihct_cover').insert({ user_id: d.addcover, start_date: from, end_date: to });
    if (!r.error) toast(`Cover added: ${fmtDay(from)} to ${fmtDay(to)}.`);
  } else if (d.uncover) {
    r = await sb.from('rihct_cover').delete().eq('id', +d.uncover);
  } else if (d.rmhelper) {
    const h = people.members.find(m => m.user_id === d.rmhelper);
    if (!confirm(`Remove ${h?.display_name || 'this helper'}? They won't be able to see the bookings any more.`)) return;
    r = await sb.from('rihct_members').delete().eq('user_id', d.rmhelper);
  }
  if (r?.error) toast('Could not save: ' + r.error.message);
  await loadPeople(); render();
}
async function savePhone(key, clear) {
  const b = bookingsNow().find(x => bkKey(x) === key); if (!b) return;
  const raw = clear ? '' : (document.getElementById('manualPhone')?.value || '').trim();
  const num = raw.replace(/[^\d+]/g, '');
  if (!clear && num.replace(/\D/g, '').length < 7) { toast('That phone number looks too short.'); return; }
  const value = { ...(S.phones || {}) };
  if (clear) delete value[phoneKey(b)]; else value[phoneKey(b)] = num;
  const { error } = await put({ table: 'rihct_settings', op: 'upsert', row: { key: 'phones', value, updated_at: new Date().toISOString() }, dedupe: 'set:phones' });
  if (error) { toast('Could not save: ' + error.message); return; }
  S.phones = value; saveCache(); render(); openBooking(key);
  toast(clear ? 'Phone number removed.' : `Saved. ${firstName(b.name)} can now be texted from both phones.`);
}
async function saveRegulars(value, msg) {
  const { error } = await put({ table: 'rihct_settings', op: 'upsert', row: { key: 'regulars', value, updated_at: new Date().toISOString() }, dedupe: 'set:regulars' });
  if (error) { toast('Could not save: ' + error.message); return; }
  S.regulars = value; saveCache(); render(); if (msg) toast(msg);
}
// a booking from the Changes list that is no longer on the calendar (e.g. cancelled)
function openGone(key) {
  const c = [...S.changes, ...(S.chgFound || [])].find(x => bkKey({ bach: x.bach, start: x.start, name: x.name }) === key);
  if (!c) return;
  document.getElementById('sheet').innerHTML = `
    <div class="sh">${icon('bed')}<h2>Booking Details</h2><button class="iconbtn" data-act="close" aria-label="Close">${icon('x')}</button></div>
    <div class="bd">
      <div class="hero ${BACH_CLASS[c.bach]}" style="border:0"><div class="t">Bach ${c.bach}</div>
        <div class="s" style="color:var(--ink)">${fmtFull(c.start)} → ${fmtFull(c.end)} (${c.nights} night${c.nights > 1 ? 's' : ''})</div></div>
      <div class="grid2">${`<div class="kv">${icon('user')}<div><div class="k">Guest Name</div><div class="v">${esc(c.name)}</div></div></div>`}</div>
      <p class="warn">${c.type === 'cancelled' ? 'This booking was cancelled' : 'This booking is no longer on the calendar'}, so there are no more details to show.</p>
    </div>`;
  document.getElementById('modal').classList.add('on');
}
/* ---------- blacklist (owners only) ---------- */
const COORDINATOR_EMAIL = 'overnightrangitoto@gmail.com';
const BL_REASONS = ['Left it untidy', 'Damage', 'More guests than booked', 'Noise or complaints', 'Other'];
const digits = s => String(s || '').replace(/\D/g, '').replace(/^64/, '0');
function blFind(b) {
  if (!isOwner() || !b || b.blocked) return null;
  const n = regKey(b.name), e = (b.email || '').trim().toLowerCase(), ph = digits(b.phone);
  return (S.blacklist || []).find(x => (n && regKey(x.name) === n) || (e && (x.email || '').toLowerCase() === e) || (ph.length >= 7 && digits(x.phone) === ph)) || null;
}
const blBadge = (b, long) => blFind(b) ? ` <span class="blk">⚠️${long ? ' Blacklisted' : ''}</span>` : '';
function blText(x) {
  return [`Blacklisted guest: ${x.name}`,
    x.bach ? `Bach ${x.bach}${x.start_date ? `, ${fmtFull(x.start_date)} to ${fmtFull(x.end_date)}` : ''}` : '',
    x.email ? `Email: ${x.email}` : '', x.phone ? `Phone: ${x.phone}` : '',
    `Reason: ${(x.reasons || []).join(', ') || '–'}`, x.notes ? `What happened: ${x.notes}` : '',
    (x.photos || []).length ? `Photos: ${x.photos.length} (available on request)` : '',
    `Reported by ${x.added_by_name || 'the bach managers'} on ${fmtStamp(x.at)}`].filter(Boolean).join('\n');
}
function blMailHref(x) {
  const su = `Blacklisted guest: ${x.name}${x.bach ? `, Bach ${x.bach}` : ''}`;
  const body = `Kia ora,\n\nPlease note the following guest as blacklisted.\n\n${blText(x)}\n\nNgā mihi,\n${L.me || ''}`;
  return onPhone ? `mailto:${COORDINATOR_EMAIL}?subject=${encodeURIComponent(su)}&body=${encodeURIComponent(body)}`
    : `https://mail.google.com/mail/?view=cm&fs=1&to=${COORDINATOR_EMAIL}&su=${encodeURIComponent(su)}&body=${encodeURIComponent(body)}`;
}
function openBlForm(key) {
  const b = bookingsNow().find(x => bkKey(x) === key); if (!b) return;
  document.getElementById('sheet').innerHTML = `
    <div class="sh">${icon('info')}<h2>Blacklist guest</h2><button class="iconbtn" data-act="close" aria-label="Close">${icon('x')}</button></div>
    <div class="bd" id="blForm" data-key="${esc(key)}">
      <p><b>${esc(b.name)}</b>, Bach ${b.bach}, ${fmtShort(b.start)} to ${fmtShort(b.end)}</p>
      <p class="sub">Keep it factual, for example "kitchen left dirty, rubbish not removed". The guest can ask to see what's recorded about them.</p>
      <h3 class="ph">Reason</h3>
      ${BL_REASONS.map(r => `<label class="chk"><input type="checkbox" name="blr" value="${r}"> ${r}</label>`).join('')}
      <label>What happened<textarea id="blNotes" placeholder="Describe what you found"></textarea></label>
      <label>Photos (optional)<input type="file" id="blPhotos" accept="image/*" multiple></label>
      <div class="btns"><button class="btn pri" data-act="blsave">Add to blacklist</button><button class="btn ghost" data-open="${esc(key)}">Cancel</button></div>
    </div>`;
  document.getElementById('modal').classList.add('on');
}
// photos are shrunk on the phone before uploading (about 1600px wide), so each is a few hundred KB
async function shrinkImage(file) {
  const img = await createImageBitmap(file).catch(() => null);
  if (!img) return file;
  const k = Math.min(1, 1600 / Math.max(img.width, img.height));
  const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return await new Promise(r => c.toBlob(r, 'image/jpeg', 0.8));
}
async function uploadPhotos(id, files, existing = [], table = 'rihct_blacklist', prefix = '') {
  const paths = [...existing];
  for (const f of files) {
    const blob = await shrinkImage(f);
    const path = `${prefix}${id}/${Date.now()}-${paths.length + 1}.jpg`;
    const { error } = await sb.storage.from('rihct-evidence').upload(path, blob, { contentType: 'image/jpeg' });
    if (error) throw error;
    paths.push(path);
  }
  if (paths.length !== existing.length) { const { error } = await sb.from(table).update({ photos: paths }).eq('id', id); if (error) throw error; }
  return paths;
}
async function saveBl(btn) {
  const form = document.getElementById('blForm'), key = form.dataset.key;
  const b = bookingsNow().find(x => bkKey(x) === key); if (!b) return;
  const reasons = [...form.querySelectorAll('[name=blr]:checked')].map(x => x.value);
  const notes = document.getElementById('blNotes').value.trim();
  if (!reasons.length) { toast('Tick at least one reason.'); return; }
  btn.disabled = true; btn.textContent = 'Saving…';
  try {
    const files = [...(document.getElementById('blPhotos').files || [])];
    const { data, error } = await put({ table: 'rihct_blacklist', op: 'insert', prefix: '', row: {
      name: b.name.trim(), email: b.email || null, phone: b.phone || null, bach: b.bach, start_date: b.start, end_date: b.end,
      reasons, notes: notes || null, added_by_name: L.me || null,
    } }, files);
    if (error) throw error;
    S.blacklist = [data, ...(S.blacklist || [])]; saveCache();
    closeModal(); ui.tab = 'blacklist'; render(); window.scrollTo(0, 0);
    toast(`${firstName(b.name)} is on the blacklist.`);
  } catch (e) { btn.disabled = false; btn.textContent = 'Add to blacklist'; toast('Could not save: ' + (e.message || e)); }
}
const photoUrls = {};
async function loadPhotoUrls(list) {
  const need = list.flatMap(x => x.photos || []).filter(p => !photoUrls[p]);
  if (!need.length) return false;
  const { data } = await sb.storage.from('rihct-evidence').createSignedUrls(need, 3600);
  for (const d of data || []) if (d.signedUrl) photoUrls[d.path] = d.signedUrl;
  return true;
}
function renderBlacklist() {
  if (!isOwner()) return `<div class="card"><p>Not available.</p></div>`;
  const list = S.blacklist || [];
  loadPhotoUrls(list).then(ch => { if (ch && ui.tab === 'blacklist') render(); }).catch(() => {});
  return `<div class="card"><div class="row"><h1>Blacklist</h1><span class="spacer"></span><button class="btn ghost" data-tab="settings">${icon('gear')} Settings</button></div>
    <p class="sub">Guests who left a bach in a bad state. If any of them book again, their booking shows ⚠️. Only you and Steph can see this list.</p>
    ${list.length ? list.map(x => `<div class="person blentry">
      <div><b>${esc(x.name)}</b> <span class="blk">⚠️</span><div class="sub">${x.bach ? `Bach ${x.bach}` : ''}${x.start_date ? `, ${fmtShort(x.start_date)} to ${fmtShort(x.end_date)}` : ''} · added ${fmtStamp(x.at)}${x.added_by_name ? ' by ' + esc(x.added_by_name) : ''}</div></div>
      ${x.email || x.phone ? `<div class="sub">${[x.email, x.phone].filter(Boolean).map(esc).join(' · ')}</div>` : ''}
      <div><b>Reason:</b> ${esc((x.reasons || []).join(', '))}</div>
      ${x.notes ? `<div>${esc(x.notes)}</div>` : ''}
      ${(x.photos || []).length ? `<div class="thumbs">${x.photos.map(p => photoUrls[p] ? `<a href="${esc(photoUrls[p])}" target="_blank" rel="noopener"><img src="${esc(photoUrls[p])}" alt="Photo"></a>` : `<span class="thumbph"></span>`).join('')}</div>` : ''}
      <div class="btns">
        <a class="btn pri" href="${esc(blMailHref(x))}"${mailTarget}>${icon('mail')} Email to coordinator</a>
        <button class="btn sec" data-blpdf="${x.id}">Save as PDF</button>
        <button class="btn sec" data-blcopy="${x.id}">Copy details</button>
        <label class="btn ghost filebtn">Add photos<input type="file" accept="image/*" multiple data-blphotos="${x.id}" hidden></label>
        <button class="btn ghost" data-blremove="${x.id}" style="color:var(--dbl-ink)">Remove</button>
      </div></div>`).join('') : '<p class="sub" style="margin-top:12px">Nobody yet. Open a guest\'s booking and tap ⚠️ Blacklist guest.</p>'}
  </div>`;
}
// evidence report: opens a printable page; choose Save as PDF in the print screen
async function blReport(id) {
  const x = (S.blacklist || []).find(y => y.id === id); if (!x) return;
  toast('Preparing report…');
  try { await loadPhotoUrls([x]); } catch {}
  const rows = [['Guest', x.name], ['Bach', x.bach], ['Stay', x.start_date ? `${fmtFull(x.start_date)} to ${fmtFull(x.end_date)}` : ''], ['Email', x.email], ['Phone', x.phone],
    ['Reason', (x.reasons || []).join(', ')], ['What happened', x.notes], ['Reported', `${fmtStamp(x.at)}${x.added_by_name ? ' by ' + x.added_by_name : ''}`]].filter(r => r[1]);
  showDoc('Blacklist report', `<h1>Blacklisted guest report</h1><div>RIHCT baches, Rangitoto Island · prepared ${fmtStamp(new Date().toISOString())}</div>
    <table>${rows.map(r => `<tr><td class="lbl">${esc(r[0])}</td><td>${esc(r[1]).replace(/\n/g, '<br>')}</td></tr>`).join('')}</table>
    ${(x.photos || []).length ? `<h2 style="font-size:18px">Photos (${x.photos.length})</h2>${x.photos.map(p => photoUrls[p] ? `<img src="${esc(photoUrls[p])}">` : '').join('')}` : ''}
`);
}
async function blAction(el) {
  const d = el.dataset;
  if (d.blform) return openBlForm(d.blform);
  if (d.blpdf) return blReport(+d.blpdf);
  if (d.blcopy) {
    const x = S.blacklist.find(y => y.id === idOf(d.blcopy));
    try { await navigator.clipboard.writeText(blText(x)); toast('Details copied.'); } catch { toast('Could not copy on this device.'); }
    return;
  }
  if (d.blremove) {
    const x = S.blacklist.find(y => y.id === idOf(d.blremove));
    if (!confirm(`Take ${x.name} off the blacklist? Their photos will be deleted too.`)) return;
    const { error } = await put({ table: 'rihct_blacklist', op: 'delete', id: x.id, removePhotos: x.photos || [] });
    if (error) return toast('Could not remove: ' + error.message);
    S.blacklist = S.blacklist.filter(y => y.id !== x.id); saveCache(); render(); toast(`${x.name} removed from the blacklist.`);
  }
}
/* ---------- guest notes: reminders for next time (owners add; helpers see the reminders) ---------- */
const GN_ISSUES = {
  'Left rubbish': { remind: 'all rubbish goes back on the ferry with them', line: "Just a reminder that there's no rubbish collection on the island, so all rubbish needs to go back with you when you leave." },
  'Left it untidy': { remind: 'leave the bach clean and tidy', line: 'Just a reminder to leave the bach clean and tidy when you head off, thank you.' },
  'Extra guests': { remind: 'only the number of guests on the booking', line: 'Just a reminder that only the number of guests on the booking can stay at the bach.' },
  'Late checkout': { remind: 'check-out time', line: 'Just a reminder to be packed up and out by check-out time on your last day.' },
  'Other': { remind: '', line: '' },
};
function gnFor(b) {
  if (!b || b.blocked || !b.name) return [];
  const n = regKey(b.name), e = (b.email || '').trim().toLowerCase(), ph = digits(b.phone);
  return (S.guestNotes || []).filter(x => (n && regKey(x.name) === n) || (e && (x.email || '').toLowerCase() === e) || (ph.length >= 7 && digits(x.phone) === ph));
}
// notes from an earlier stay: these drive the reminders and the extra line in the text
const gnPrior = b => gnFor(b).filter(x => !x.start_date || !b.start || x.start_date < b.start);
const gnBadge = (b, long) => { const n = gnFor(b).length; return n ? ` <span class="gnb" title="Guest note">🔔${long ? ` Note${n > 1 ? ` (${n})` : ''}` : n > 1 ? n : ''}</span>` : ''; };
function tasksForApp(date, B) {
  const ts = tasksFor(date, B);
  for (const b of B) {
    if (b.blocked || !b.name) continue;
    const isIn = b.start === date, isLeaving = addDays(b.end, -1) === date && b.end > addDays(b.start, 1);
    if (!isIn && !isLeaving) continue;
    const prior = gnPrior(b); if (!prior.length) continue;
    const text = [...new Set(prior.map(x => x.remind || x.issue))].join('; ');
    ts.push({ id: `${date}|remind|${b.bach}|${normName(b.name)}`, kind: 'remind', b, text, leaving: !isIn });
  }
  for (const x of fixOpen()) if (x.urgent && fixDay(x, B).day === date) ts.push({ id: `fix|${x.id}`, kind: 'fix', x });
  for (const m of maintDue(B)) if (m.taskDay === date) ts.push({ id: `${date}|maint|${m.bach}|${m.job}`, kind: 'maint', ...m });
  return ts;
}
function gnSheetHTML(b, key) {
  const list = gnFor(b); if (!list.length) return '';
  return `<div class="gnbox"><div class="k">🔔 Guest notes</div>
    ${list.map(x => `<div class="gnitem"><b>${esc(x.issue)}</b>${x.start_date ? ` · Bach ${x.bach}, ${fmtShort(x.start_date)}` : ''}${x.remind ? `<div>Remind them: ${esc(x.remind)}</div>` : ''}${x.notes ? `<div class="sub">${esc(x.notes)}</div>` : ''}${isOwner() && (x.photos || []).length ? `<div class="sub">${x.photos.length} photo${x.photos.length > 1 ? 's' : ''} on the Guest notes page</div>` : ''}</div>`).join('')}
    ${isOwner() ? `<div class="btns"><button class="btn ghost" data-tab="guestnotes">Open Guest notes</button>${blFind(b) ? '' : `<button class="btn ghost bl" data-gnpromote="${esc(key)}">⚠️ Move to blacklist</button>`}</div>` : ''}</div>`;
}
function openGnForm(key) {
  const b = bookingsNow().find(x => bkKey(x) === key); if (!b) return;
  const n = gnFor(b).length;
  document.getElementById('sheet').innerHTML = `
    <div class="sh"><span class="bell">🔔</span><h2>Note for next time</h2><button class="iconbtn" data-act="close" aria-label="Close">${icon('x')}</button></div>
    <div class="bd" id="gnForm" data-key="${esc(key)}">
      <p><b>${esc(b.name)}</b>, Bach ${b.bach}, ${fmtShort(b.start)} to ${fmtShort(b.end)}${n ? ` · <span class="gnb">this will be note ${n + 1}</span>` : ''}</p>
      <h3 class="ph">What happened</h3>
      <div class="seg wrap">${Object.keys(GN_ISSUES).map((k, i) => `<button type="button" data-gnissue="${k}" class="${i === 0 ? 'on' : ''}">${k}</button>`).join('')}</div>
      <label>Reminder for us next time<input id="gnRemind" value="${esc(GN_ISSUES['Left rubbish'].remind)}"></label>
      <label>Line added to their check-in text<textarea id="gnLine">${esc(GN_ISSUES['Left rubbish'].line)}</textarea></label>
      <label>Details (optional)<textarea id="gnNotes" placeholder="What you found"></textarea></label>
      <label>Photos (optional)<input type="file" id="gnPhotos" accept="image/*" multiple></label>
      <div class="btns"><button class="btn pri" data-act="gnsave">Save note</button><button class="btn ghost" data-open="${esc(key)}">Cancel</button></div>
    </div>`;
  document.getElementById('modal').classList.add('on');
}
async function saveGn(btn) {
  const form = document.getElementById('gnForm'), key = form.dataset.key;
  const b = bookingsNow().find(x => bkKey(x) === key); if (!b) return;
  const issue = form.querySelector('[data-gnissue].on')?.dataset.gnissue || 'Other';
  btn.disabled = true; btn.textContent = 'Saving…';
  try {
    const files = [...(document.getElementById('gnPhotos').files || [])];
    const { data, error } = await put({ table: 'rihct_guest_notes', op: 'insert', prefix: 'notes/', row: {
      name: b.name.trim(), email: b.email || null, phone: b.phone || null, bach: b.bach, start_date: b.start, end_date: b.end, issue,
      remind: document.getElementById('gnRemind').value.trim() || null, text_line: document.getElementById('gnLine').value.trim() || null,
      notes: document.getElementById('gnNotes').value.trim() || null, added_by_name: L.me || null,
    } }, files);
    if (error) throw error;
    S.guestNotes = [data, ...(S.guestNotes || [])]; saveCache(); render(); openBooking(key);
    toast(`Saved. You'll get a reminder next time ${firstName(b.name)} books.`);
  } catch (e) { btn.disabled = false; btn.textContent = 'Save note'; toast('Could not save: ' + (e.message || e)); }
}
async function promoteGn(key) {
  const b = bookingsNow().find(x => bkKey(x) === key); if (!b) return;
  const list = gnFor(b);
  if (!confirm(`Move ${b.name.trim()} to the blacklist? Their ${list.length} note${list.length > 1 ? 's' : ''} and photos go with them.`)) return;
  const first = list[list.length - 1];
  const { data, error } = await put({ table: 'rihct_blacklist', op: 'insert', row: {
    name: b.name.trim(), email: b.email || first.email, phone: b.phone || first.phone, bach: first.bach, start_date: first.start_date, end_date: first.end_date,
    reasons: [...new Set(list.map(x => x.issue))],
    notes: list.slice().reverse().map(x => `${x.start_date ? fmtFull(x.start_date) + ', Bach ' + x.bach + ': ' : ''}${x.issue}${x.notes ? ' – ' + x.notes : ''}`).join('\n'),
    photos: list.flatMap(x => x.photos || []), added_by_name: L.me || null,
  } });
  if (error) return toast('Could not move: ' + error.message);
  for (const x of list.filter(y => isTmp(y.id))) await put({ table: 'rihct_guest_notes', op: 'delete', id: x.id });
  const real = list.filter(y => !isTmp(y.id)).map(y => y.id);
  if (real.length) await put({ table: 'rihct_guest_notes', op: 'delete', ids: real });
  S.blacklist = [data, ...(S.blacklist || [])]; S.guestNotes = (S.guestNotes || []).filter(x => !list.includes(x)); saveCache();
  closeModal(); ui.tab = 'blacklist'; render(); window.scrollTo(0, 0); toast(`${firstName(b.name)} is now on the blacklist.`);
}
function renderGuestNotes() {
  if (!isOwner()) return `<div class="card"><p>Not available.</p></div>`;
  const list = S.guestNotes || [];
  loadPhotoUrls(list).then(ch => { if (ch && ui.tab === 'guestnotes') render(); }).catch(() => {});
  return `<div class="card"><div class="row"><h1>Guest notes</h1><span class="spacer"></span><button class="btn ghost" data-tab="settings">${icon('gear')} Settings</button></div>
    <p class="sub">Reminders for guests who slipped up last time. When they book again they show 🔔, you get reminder to-dos on their check-in day and the day before they leave, and the line below is added to their check-in text.</p>
    ${list.length ? list.map(x => `<div class="person">
      <div><b>${esc(x.name)}</b> <span class="gnb">🔔</span><div class="sub">${x.bach ? `Bach ${x.bach}` : ''}${x.start_date ? `, ${fmtShort(x.start_date)} to ${fmtShort(x.end_date)}` : ''} · added ${fmtStamp(x.at)}${x.added_by_name ? ' by ' + esc(x.added_by_name) : ''}</div></div>
      <div><b>${esc(x.issue)}</b>${x.remind ? `: remind them ${esc(x.remind)}` : ''}</div>
      ${x.text_line ? `<div class="sub">Added to their text: "${esc(x.text_line)}"</div>` : ''}
      ${x.notes ? `<div>${esc(x.notes)}</div>` : ''}
      ${(x.photos || []).length ? `<div class="thumbs">${x.photos.map(p => photoUrls[p] ? `<a href="${esc(photoUrls[p])}" target="_blank" rel="noopener"><img src="${esc(photoUrls[p])}" alt="Photo"></a>` : `<span class="thumbph"></span>`).join('')}</div>` : ''}
      <div class="btns"><label class="btn ghost filebtn">Add photos<input type="file" accept="image/*" multiple data-gnphotos="${x.id}" hidden></label>
        <button class="btn ghost" data-gnremove="${x.id}" style="color:var(--dbl-ink)">Remove note</button></div></div>`).join('') : '<p class="sub" style="margin-top:12px">No notes yet. Open a guest\'s booking and tap 🔔 Add a note for next time.</p>'}
  </div>`;
}
async function gnAction(el) {
  const d = el.dataset;
  if (d.gnform) return openGnForm(d.gnform);
  if (d.gnpromote) return promoteGn(d.gnpromote);
  if (d.gnissue) {
    el.parentElement.querySelectorAll('[data-gnissue]').forEach(x => x.classList.toggle('on', x === el));
    const t = GN_ISSUES[d.gnissue];
    document.getElementById('gnRemind').value = t.remind; document.getElementById('gnLine').value = t.line;
    return;
  }
  if (d.gnremove) {
    const x = S.guestNotes.find(y => y.id === idOf(d.gnremove));
    if (!confirm(`Remove this note about ${x.name}?`)) return;
    const { error } = await put({ table: 'rihct_guest_notes', op: 'delete', id: x.id, removePhotos: x.photos || [] });
    if (error) return toast('Could not remove: ' + error.message);
    S.guestNotes = S.guestNotes.filter(y => y.id !== x.id); saveCache(); render(); toast('Note removed.');
  }
}
function closeModal() { document.getElementById('modal').classList.remove('on'); }
function askBach(fileName) {
  return new Promise(resolve => {
    const sheet = document.getElementById('sheet');
    sheet.innerHTML = `<div class="sh"><h2>Which bach is this calendar?</h2></div>
      <div class="bd"><p class="sub">${esc(fileName)} doesn't say which bach it belongs to.</p>
      <div class="btns">${BACHES.map(b => `<button class="btn pri" data-pick="${b}">Bach ${b}</button>`).join('')}<button class="btn ghost" data-pick="">Skip</button></div></div>`;
    document.getElementById('modal').classList.add('on');
    const h = e => { const p = e.target.closest('[data-pick]'); if (!p) return; sheet.removeEventListener('click', h); closeModal(); resolve(p.dataset.pick || null); };
    sheet.addEventListener('click', h);
  });
}
/* ---------- tides (Auckland, from LINZ) ---------- */
// '14:24' -> '2:24pm' (short: '2:24p')
const fmtT = (t, short) => { const [h, m] = t.split(':').map(Number); const ap = h < 12 ? 'am' : 'pm'; return `${(h % 12) || 12}:${pad(m)}${short ? ap[0] : ap}`; };
const tidesOf = d => S.tides?.[d] || [];
const tideWords = d => tidesOf(d).map(x => `${x.k === 'H' ? 'high' : 'low'} ${fmtT(x.t)}`).join(', ');
function tideRowHTML(d, label) {
  const ts = tidesOf(d), now = d === todayStr() ? new Date().toTimeString().slice(0, 5) : null;
  const next = now ? ts.find(x => x.t >= now) : null;
  return `<div class="tiderow"><div class="tdh">${label}</div><div class="tdl2">${ts.length ? ts.map(x => `<span class="tp ${x.k === 'H' ? 'hi' : 'lo'} ${x === next ? 'nx' : ''} ${now && x.t < now ? 'gone' : ''}">${x.k === 'H' ? '▲ High' : '▼ Low'} <b>${fmtT(x.t)}</b> <small>${x.h.toFixed(1)}m</small></span>`).join('') : '<span class="sub">No tide times loaded for this day.</span>'}</div></div>`;
}
function tidesCardHTML() {
  if (!S.tides || !Object.keys(S.tides).length) return isOwner() ? `<div class="card"><h2>🌊 Tides</h2><p class="sub">Tide times haven't been loaded yet. <button class="btn sec" data-tab="settings">Load them in Settings</button></p></div>` : '';
  const t = todayStr();
  return `<div class="card"><h2>🌊 Tides</h2>${tideRowHTML(t, 'Today')}${tideRowHTML(addDays(t, 1), 'Tomorrow')}
    <p class="sub" style="margin:8px 0 0">Auckland (Waitematā Harbour) times from LINZ, the closest official tide station to Rangitoto.</p></div>`;
}
function tideSheetHTML(b) {
  if (!S.tides || !Object.keys(S.tides).length) return '';
  const rows = [[b.start, `Arriving ${fmtDay(b.start)}`], [b.end, `Leaving ${fmtDay(b.end)}`]];
  const copy = rows.filter(([d]) => tidesOf(d).length).map(([d]) => `${DAYS[toD(d).getUTCDay()]} ${toD(d).getUTCDate()} ${MONTHS_LONG[toD(d).getUTCMonth()]}: ${tideWords(d)}`).join('\n');
  return `<h3 class="ph">🌊 Tides</h3>${rows.map(([d, l]) => tideRowHTML(d, l)).join('')}
    ${copy ? `<div class="btns"><button class="btn ghost" data-act="copytides" data-txt="${esc('Tides at Rangitoto\n' + copy)}">Copy tides</button></div>` : ''}`;
}
function tideSettingsHTML() {
  const days = Object.keys(S.tides || {}).sort();
  return `<div class="card"><h2>🌊 Tides</h2>
    <p class="sub">High and low tides for Auckland (Waitematā Harbour), from LINZ's official tide tables. They show on Today, the calendar and each booking, and are saved on the phone so they work without signal. The 8 am check tops them up automatically each year.</p>
    <p class="sub">${days.length ? `Loaded on this phone up to ${fmtFull(days.at(-1))}.` : 'Not loaded yet.'}</p>
    <div class="btns"><button class="btn pri" data-act="tidesload">Load tides from LINZ</button><button class="btn sec" data-act="tidesfile">${icon('up')} Upload a LINZ tide file</button></div>
    <p class="sub">If loading doesn't work, download the Auckland CSV from <a href="https://www.linz.govt.nz/products-services/tides-and-tidal-streams/tide-predictions" target="_blank" rel="noopener">LINZ tide predictions</a> and upload it here.</p></div>`;
}
async function loadTidesNow(btn) {
  btn.disabled = true; toast('Loading tides from LINZ…');
  const { data, error } = await sb.functions.invoke('rihct-ical-sync', { body: { reason: 'tides' } });
  btn.disabled = false;
  if (error || data?.error) return toast('Could not load tides: ' + (data?.error || error.message));
  const ok = (data.tides || []).filter(x => x.ok), bad = (data.tides || []).filter(x => !x.ok);
  await loadAll().catch(() => {}); render();
  toast(ok.length ? `Tides loaded for ${ok.map(x => x.year).join(' and ')}.${bad.length ? ` ${bad[0].year} isn't available yet.` : ''}` : (bad.some(x => /^HTTP|no tide rows/.test(x.error)) ? `LINZ didn't send the tides (${bad.map(x => x.error).join('; ')}). Try uploading the file instead.` : `The tides came from LINZ but couldn't be saved (${bad.map(x => x.error).join('; ')}).`));
}
async function uploadTides(file) {
  if (!isOwner()) return;
  const rows = parseTideCSV(await file.text());
  if (!rows.length) return toast("That file doesn't look like a LINZ tide table.");
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await sb.from('rihct_tides').upsert(rows.slice(i, i + 500).map(r => ({ day: r.day, seq: r.seq, t: r.t, h: r.h, kind: r.kind })));
    if (error) return toast('Could not save tides: ' + error.message);
  }
  await loadAll().catch(() => {}); render();
  toast(`${rows.length} tides loaded, ${fmtShort(rows[0].day)} to ${fmtFull(rows.at(-1).day)}.`);
}

/* ---------- maintenance log (BBQ service, and any other jobs added later) ---------- */
const DEFAULT_MAINT = {
  bbq: { label: 'BBQ service', every: 28, items: [['fat', 'Fat tray cleaned, grease on bottom under grill'], ['stones', 'Replaced the stones in the fat catchment'], ['clean', 'Cleaned the barbecue']] },
};
const maintJobs = () => ({ ...DEFAULT_MAINT, ...(S.maintCfg || {}) });
const lastMaint = (bach, job) => (S.maint || []).find(x => x.bach === bach && x.job === job);
// each bach and job: when it was last done, when it's next due, and the to-do day
// (the due day, or today if overdue, moved to the next day without a check-in at that bach, up to a week later)
function maintDue(B) {
  const t = todayStr(), out = [];
  for (const [job, cfg] of Object.entries(maintJobs())) {
    if (!cfg || !cfg.every) continue;
    for (const bach of BACHES) {
      const last = lastMaint(bach, job);
      const due = last ? addDays(last.done_on, cfg.every) : t;
      let day = due < t ? t : due;
      for (let i = 0; i < 7 && B.some(b => b.bach === bach && !b.blocked && b.start === day); i++) day = addDays(day, 1);
      out.push({ bach, job, cfg, last, due, taskDay: last ? day : null, over: diffDays(due, t) }); // never logged: no to-do until the first service is logged
    }
  }
  return out;
}
function maintStatus(m) {
  if (!m.last) return `<span class="mst over">Not logged yet</span>`;
  if (m.over > 0) return `<span class="mst over">${m.over} day${m.over > 1 ? 's' : ''} overdue</span>`;
  const left = -m.over;
  return `<span class="mst ${left <= 7 ? 'soon' : 'ok'}">${left === 0 ? 'Due today' : `Due in ${left} day${left > 1 ? 's' : ''}`}</span>`;
}
function maintCardHTML() {
  const ms = maintDue(bookingsNow());
  return `<div class="card"><div class="row"><h2>🔧 Maintenance</h2><span class="spacer"></span><button class="btn sec" data-tab="maint">Log and history</button></div>
    ${ms.map(m => `<div class="mrow"><div><b>Bach ${m.bach}</b> · ${esc(m.cfg.label)}<div class="sub">${m.last ? `Done ${fmtShort(m.last.done_on)}${m.last.by_name ? ' by ' + esc(m.last.by_name) : ''} · next ${fmtShort(m.due)}` : 'No service logged yet'}</div></div>${maintStatus(m)}</div>`).join('')}</div>`;
}
function renderMaint() {
  const jobs = maintJobs(), ms = maintDue(bookingsNow());
  const hist = (S.maint || []).map(x => {
    const cfg = jobs[x.job] || { label: x.job, items: [] };
    const names = (x.items || []).map(k => (cfg.items.find(i => i[0] === k) || [k, k])[1]);
    const mine = isOwner() || x.user_id === session?.user?.id;
    return `<div class="chg ${mine ? 'tap' : ''}" ${mine ? `data-medit="${x.id}"` : ''}><div class="row"><b>${fmtDay(x.done_on)}</b><span class="sub">· Bach ${x.bach} · ${esc(cfg.label)}${x.by_name ? ' · ' + esc(x.by_name) : ''}${x.pending ? ' · ⏳ not synced yet' : ''}</span><span class="spacer"></span>${mine ? `<span class="sub">Edit ›</span>` : ''}</div>
      ${names.length ? `<div class="w">✓ ${names.map(esc).join(' · ')}</div>` : ''}${x.note ? `<div class="w">${esc(x.note)}</div>` : ''}</div>`;
  }).join('');
  return `<div class="card"><h1>🔧 Maintenance</h1>
    ${ms.map(m => `<div class="mrow"><div><b>Bach ${m.bach}</b> · ${esc(m.cfg.label)}<div class="sub">${m.last ? `Done ${fmtShort(m.last.done_on)}${m.last.by_name ? ' by ' + esc(m.last.by_name) : ''} · every ${m.cfg.every} days · next ${fmtShort(m.due)}` : `Every ${m.cfg.every} days`}</div></div>${maintStatus(m)}<button class="btn pri" data-mlog="${m.bach}" data-job="${esc(m.job)}" style="padding:6px 14px">Log</button></div>`).join('')}</div>
  <div class="card"><h2>📄 Monthly report</h2><p class="sub">Every service logged in the month, each one listed, plus fix-it jobs finished and what's due next.</p>
    <div class="row" style="gap:8px;flex-wrap:wrap"><select id="repMonth" class="fin" style="width:auto">${[0, 1, 2, 3, 4, 5].map(i => { const d = toD(todayStr().slice(0, 7) + '-01'); d.setUTCMonth(d.getUTCMonth() - i); const v = fromD(d).slice(0, 7); return `<option value="${v}">${MONTHS_LONG[d.getUTCMonth()]} ${d.getUTCFullYear()}</option>`; }).join('')}</select>
    <button class="btn pri" data-act="mreport">Open report</button></div></div>
  <div class="card"><h2>History</h2>${hist ? hist + '<p class="sub">Tap an entry to change it.</p>' : '<p class="sub">Nothing logged yet.</p>'}</div>`;
}
// people who might do the work: Quincy, Steph, approved helpers, and this phone's own name
function workerNames() {
  const n = [...PEOPLE, ...(people.members || []).filter(m => m.role === 'helper' && m.display_name).map(m => m.display_name)];
  if (L.me && !n.includes(L.me)) n.push(L.me);
  return [...new Set(n)];
}
const splitNames = s => String(s || '').split(/\s*(?:,|&| and )\s*/).map(x => x.trim()).filter(Boolean);
const joinNames = a => a.length > 1 ? a.slice(0, -1).join(', ') + ' & ' + a.at(-1) : (a[0] || '');
function openMaintForm(bach, job, editId) {
  const x = editId ? (S.maint || []).find(y => y.id === editId) : null;
  if (x) { bach = x.bach; job = x.job; }
  const jobs = maintJobs(), cfg = jobs[job] || jobs.bbq;
  const who = x ? splitNames(x.by_name) : [myName()], names = workerNames(), extra = who.filter(n => !names.includes(n));
  document.getElementById('sheet').innerHTML = `
    <div class="sh">${icon('spark')}<h2>${x ? 'Edit' : 'Log'} ${esc(cfg.label)}</h2><button class="iconbtn" data-act="close" aria-label="Close">${icon('x')}</button></div>
    <div class="bd fform" id="mform" data-job="${esc(job)}" data-edit="${x ? x.id : ''}">
      ${bachPicker('mBach', bach)}
      <div class="fl2">Date done</div>
      <input type="date" id="mDate" class="fin" value="${x ? x.done_on : todayStr()}" max="${todayStr()}">
      <div class="fl2">Who did it</div>
      <div class="chips">${names.map(n => `<label class="chip"><input type="checkbox" data-mwho="${esc(n)}" ${who.includes(n) ? 'checked' : ''}><span>${esc(n)}</span></label>`).join('')}</div>
      <input type="text" id="mWhoOther" class="fin" style="margin-top:8px" placeholder="Someone else? Type their name" value="${esc(extra.join(', '))}">
      <div class="fl2">What was done</div>
      <div class="opts">${cfg.items.map(([k, l]) => `<label class="opt tick"><input type="checkbox" data-mitem="${esc(k)}" ${!x || (x.items || []).includes(k) ? 'checked' : ''}><span><b>${esc(l)}</b></span></label>`).join('')}</div>
      <div class="fl2">Note <small>optional</small></div>
      <textarea id="mNote" rows="3" placeholder="e.g. stones running low, gas bottle half full">${esc(x?.note || '')}</textarea>
      <button class="btn pri wide" data-act="msave">${x ? 'Save changes' : 'Save'}</button>
      ${x ? `<button class="btn ghost wide" data-act="mremove" style="margin-top:8px;color:var(--dbl-ink)">Remove this entry</button>` : ''}
      ${x ? '' : `<p class="sub" style="text-align:center">The next one will be due in ${cfg.every} days.</p>`}
    </div>`;
  document.getElementById('modal').classList.add('on');
}
async function saveMaint(btn) {
  const f = document.getElementById('mform'), job = f.dataset.job, editId = f.dataset.edit ? idOf(f.dataset.edit) : null;
  const who = [...f.querySelectorAll('[data-mwho]:checked')].map(x => x.dataset.mwho).concat(splitNames(document.getElementById('mWhoOther').value));
  if (!who.length) return toast('Tick who did it.');
  const bach = pickedBach('mBach'); if (!bach) return toast('Pick which bach.');
  const row = { bach, job, done_on: document.getElementById('mDate').value || todayStr(),
    items: [...f.querySelectorAll('[data-mitem]:checked')].map(x => x.dataset.mitem), note: document.getElementById('mNote').value.trim() || null, by_name: joinNames([...new Set(who)]) };
  btn.disabled = true;
  const { data, error } = editId ? await put({ table: 'rihct_maint', op: 'update', id: editId, row }) : await put({ table: 'rihct_maint', op: 'insert', row });
  btn.disabled = false;
  if (error) return toast('Could not save: ' + (error.message || error));
  const old = editId ? (S.maint || []).find(y => y.id === editId) : null;
  S.maint = [{ ...(old || {}), ...data }, ...(S.maint || []).filter(y => y.id !== data.id)].sort((a, b) => a.done_on < b.done_on ? 1 : a.done_on > b.done_on ? -1 : b.id - a.id);
  saveCache(); closeModal(); render();
  toast(editId ? 'Changes saved.' : `${maintJobs()[job]?.label || 'Job'} logged for Bach ${row.bach}. Next due ${fmtShort(addDays(row.done_on, maintJobs()[job]?.every || 28))}.`);
}
// monthly report: every service logged in the month (each one listed), fix-it jobs finished, and what's coming up
// reports open inside the app with a Back button (a new window on an iPhone home-screen app has no way back)
const DOC_CSS = `#docview{font:14.5px/1.45 -apple-system,system-ui,sans-serif;color:#111}#docview .doc{max-width:820px;margin:0 auto;padding:16px 18px 40px}#docview h1{font-size:22px;margin:0 0 4px}#docview h2{font-size:17px;margin:24px 0 6px}
  #docview table{border-collapse:collapse;width:100%;margin:8px 0}#docview th,#docview td{border:1px solid #ccc;padding:7px 8px;vertical-align:top;text-align:left}#docview th{background:#f3f4f6}#docview th,#docview td{word-break:break-word;hyphens:auto}@media (max-width:600px){#docview table{font-size:12.5px;table-layout:fixed}#docview th,#docview td{padding:5px}}#docview td.lbl{width:140px;font-weight:600;background:#f5f5f5}
  #docview img{width:100%;margin:10px 0;page-break-inside:avoid;border:1px solid #ddd}#docview .muted{color:#666}`;
function showDoc(title, html) {
  let v = document.getElementById('docview');
  if (!v) { v = document.createElement('div'); v.id = 'docview'; document.body.appendChild(v); }
  v.innerHTML = `<style>${DOC_CSS}</style><div class="docbar"><button class="btn sec" data-act="docback">‹ Back</button><span class="spacer"></span><button class="btn pri" data-act="docprint">Save as PDF / Print</button></div><div class="doc">${html}</div>`;
  v.dataset.title = title; document.body.classList.add('docopen'); window.scrollTo(0, 0);
}
function closeDoc() { document.getElementById('docview')?.remove(); document.body.classList.remove('docopen'); }
function maintReport(month) {
  const [y, m] = month.split('-').map(Number), from = `${month}-01`, to = fromD(new Date(Date.UTC(y, m, 0)));
  const jobs = maintJobs(), inMonth = d => d >= from && d <= to;
  const svc = (S.maint || []).filter(x => inMonth(x.done_on)).sort((a, b) => a.done_on < b.done_on ? -1 : a.done_on > b.done_on ? 1 : a.bach - b.bach);
  const fixed = (S.fixit || []).filter(x => x.done_at && inMonth(x.done_at.slice(0, 10)));
  const ms = maintDue(bookingsNow());
  const itemNames = x => (x.items || []).map(k => ((jobs[x.job] || { items: [] }).items.find(i => i[0] === k) || [k, k])[1]);
  const title = `Maintenance report – ${MONTHS_LONG[m - 1]} ${y}`;
  showDoc(title, `<h1>${esc(title)}</h1><div class="muted">RIHCT baches 78, 114 and 52, Rangitoto Island · prepared ${fmtStamp(new Date().toISOString())}</div>
    <h2>Services done (${svc.length})</h2>
    ${svc.length ? `<table><tr><th>Date</th><th>Bach</th><th>Job</th><th>Done by</th><th>What was done</th><th>Notes</th></tr>
      ${svc.map(x => `<tr><td>${fmtDay(x.done_on)}</td><td>${x.bach}</td><td>${esc(jobs[x.job]?.label || x.job)}</td><td>${esc(x.by_name || '')}</td><td>${itemNames(x).map(esc).join('<br>')}</td><td>${esc(x.note || '')}</td></tr>`).join('')}</table>
      <div class="muted">${BACHES.map(b => `Bach ${b}: ${svc.filter(x => x.bach === b).length}`).join(' · ')}</div>` : '<p class="muted">No services logged this month.</p>'}
    <h2>Fix-it jobs completed (${fixed.length})</h2>
    ${fixed.length ? `<table><tr><th>Done</th><th>Bach</th><th>Job</th><th>Done by</th><th>Reported by</th></tr>${fixed.map(x => `<tr><td>${fmtDay(x.done_at.slice(0, 10))}</td><td>${x.bach}</td><td>${esc(x.what)}</td><td>${esc(x.done_by || '')}</td><td>${esc(x.added_by || '')}</td></tr>`).join('')}</table>` : '<p class="muted">None this month.</p>'}
    <h2>Status now</h2>
    <table><tr><th>Bach</th><th>Job</th><th>Last done</th><th>Next due</th></tr>${ms.map(x => `<tr><td>${x.bach}</td><td>${esc(x.cfg.label)}</td><td>${x.last ? fmtFull(x.last.done_on) : 'Not logged'}</td><td>${x.last ? fmtFull(x.due) + (x.over > 0 ? ` (${x.over} days overdue)` : '') : '–'}</td></tr>`).join('')}</table>
    ${fixOpen().length ? `<h2>Still to fix (${fixOpen().length})</h2><table><tr><th>Bach</th><th>Job</th><th>When</th><th>Added</th></tr>${fixOpen().map(x => `<tr><td>${x.bach}</td><td>${esc(x.what)}</td><td>${x.urgent ? 'Before next check-in' : 'When possible'}</td><td>${fmtStamp(x.at)}${x.added_by ? ' by ' + esc(x.added_by) : ''}</td></tr>`).join('')}</table>` : ''}
`);
}
async function maintAction(el) {
  const d = el.dataset;
  if (d.mlog) return openMaintForm(d.mlog, d.job || 'bbq');
  if (d.medit) return openMaintForm(null, null, idOf(d.medit));
  if (d.mdel) {
    const { error } = await put({ table: 'rihct_maint', op: 'delete', id: idOf(d.mdel) });
    if (error) return toast('Could not remove: ' + error.message);
    S.maint = (S.maint || []).filter(x => x.id !== idOf(d.mdel)); saveCache(); render(); toast('Entry removed.');
  }
  if (d.mjobdel && isOwner()) {
    const value = { ...(S.maintCfg || {}), [d.mjobdel]: null };
    const { error } = await put({ table: 'rihct_settings', op: 'upsert', row: { key: 'maint', value, updated_at: new Date().toISOString() }, dedupe: 'set:maint' });
    if (error) return toast('Could not save: ' + error.message);
    S.maintCfg = value; saveCache(); render(); toast('Job removed. Its past entries stay in the history.');
  }
}
function maintSettingsHTML() {
  const jobs = Object.entries(maintJobs()).filter(([, c]) => c);
  return `<div class="card"><h2>🔧 Maintenance jobs</h2>
    <p class="sub">How often each job is due. When one is due, it shows on the to-do list for each bach, on a day with no check-in. Quincy, Steph and helpers on cover can all log jobs.</p>
    ${jobs.map(([k, c]) => `<div class="tplbox" data-mjob="${esc(k)}"><div class="hd2" style="display:flex;align-items:center;gap:8px">${esc(c.label)}${k === 'bbq' ? '' : `<span class="spacer"></span><a href="#" data-mjobdel="${esc(k)}" style="font-weight:400;font-size:13px">Remove</a>`}</div>
      <div class="coveradd"><label>Every<input type="number" min="1" max="730" data-mevery value="${c.every}" style="width:90px"></label><span class="sub" style="align-self:center">days</span></div>
      <label style="display:block">Checklist, one per line<textarea data-mitems>${esc(c.items.map(i => i[1]).join('\n'))}</textarea></label></div>`).join('')}
    <details class="solo"><summary>+ Add another job</summary>
      <div class="tplbox" data-mjob="new"><label style="display:block">Job name<input type="text" data-mlabel placeholder="e.g. Check smoke alarms"></label>
      <div class="coveradd"><label>Every<input type="number" min="1" max="730" data-mevery value="90" style="width:90px"></label><span class="sub" style="align-self:center">days</span></div>
      <label style="display:block">Checklist, one per line<textarea data-mitems placeholder="Tested each alarm&#10;Replaced batteries if needed"></textarea></label></div></details>
    <div class="btns"><button class="btn pri" data-act="mcfgsave">Save jobs</button></div></div>`;
}
async function saveMaintCfg() {
  const value = { ...(S.maintCfg || {}) };
  const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30);
  for (const box of document.querySelectorAll('[data-mjob]')) {
    let k = box.dataset.mjob;
    const every = Math.max(1, +box.querySelector('[data-mevery]').value || 28);
    const lines = box.querySelector('[data-mitems]').value.split('\n').map(x => x.trim()).filter(Boolean);
    let label;
    if (k === 'new') { label = box.querySelector('[data-mlabel]').value.trim(); if (!label) continue; k = slug(label) || 'job'; }
    else label = maintJobs()[k].label;
    const old = maintJobs()[k]?.items || [];
    const items = lines.map(l => old.find(i => i[1] === l) || [slug(l) || l, l]);
    value[k] = { label, every, items };
  }
  const { error } = await put({ table: 'rihct_settings', op: 'upsert', row: { key: 'maint', value, updated_at: new Date().toISOString() }, dedupe: 'set:maint' });
  if (error) return toast('Could not save: ' + error.message);
  S.maintCfg = value; saveCache(); render(); toast('Maintenance jobs saved for both phones.');
}

/* ---------- fix-it list: one-off jobs noticed at a clean, to do before the next check-in or when possible ---------- */
const fixOpen = bach => (S.fixit || []).filter(x => !x.done_at && (!bach || x.bach === bach)).sort((a, b) => (b.urgent - a.urgent) || (a.at < b.at ? -1 : 1));
// the day an urgent job shows in the to-dos: the bach's next clean or turnover if that comes before its next check-in,
// otherwise the day before the next check-in (never earlier than today)
function fixDay(x, B) {
  const t = todayStr();
  const nextIn = B.filter(b => b.bach === x.bach && !b.blocked && b.start >= t).sort((a, b) => a.start < b.start ? -1 : 1)[0];
  const nextOut = B.filter(b => b.bach === x.bach && !b.blocked && b.end >= t).sort((a, b) => a.end < b.end ? -1 : 1)[0];
  let d = nextOut && (!nextIn || nextOut.end <= nextIn.start) ? nextOut.end : nextIn ? addDays(nextIn.start, -1) : t;
  return { day: d < t ? t : d, nextIn };
}
function fixLineHTML(x, opts = {}) {
  return `<div class="task fix ${x.done_at ? 'done' : ''}"><input type="checkbox" data-fixdone="${x.id}" ${x.done_at ? 'checked' : ''} aria-label="Done">🛠<div class="txt"><b>${esc(x.what)}</b>${x.bring ? ` <span class="bring">Bring: ${esc(x.bring)}</span>` : ''}
    <div class="fsub">${opts.noBach ? '' : `Bach ${x.bach} · `}${x.urgent ? 'Before next check-in' : 'When possible'}${opts.due ? ` · ${opts.due}` : ''}${x.pending || x.pendingPhotos ? ' · ⏳ not synced yet' : ''}${x.done_at ? ` · done ${fmtStamp(x.done_at)}${x.done_by ? ' by ' + esc(x.done_by) : ''}` : x.added_by ? ` · added by ${esc(x.added_by)}` : ''}</div>
    ${(x.photos || []).length ? `<div class="thumbs">${x.photos.map(p => photoUrls[p] ? `<a href="${esc(photoUrls[p])}" target="_blank" rel="noopener" data-stop><img src="${esc(photoUrls[p])}" alt="Photo"></a>` : `<span class="thumbph"></span>`).join('')}</div>` : ''}</div>${opts.bachTag ? `<span class="where">Bach ${x.bach}</span>` : ''}</div>`;
}
function bringList() {
  const items = fixOpen().filter(x => x.bring);
  return items.length ? `<div class="bringbox"><b>🎒 Bring over</b><ul>${items.map(x => `<li>${esc(x.bring)} <span class="sub">(Bach ${x.bach})</span></li>`).join('')}</ul></div>` : '';
}
function fixCardHTML() {
  const open = fixOpen();
  loadPhotoUrls(open).then(ch => { if (ch && ui.tab === 'today') render(); }).catch(() => {});
  return `<div class="card"><div class="row"><h2>🛠 Fix-it list</h2><span class="spacer"></span><button class="btn sec" data-fixadd="">+ Add job</button><button class="btn ghost" data-tab="fixit">All</button></div>
    ${open.length ? open.map(x => fixLineHTML(x, { due: x.urgent ? (b => b ? `next check-in ${fmtDay(b.start)}` : '')(fixDay(x, bookingsNow()).nextIn) : '' })).join('') + bringList() : '<p class="sub">Nothing to fix. Spot something at a clean? Add it here and it will remind whoever is next out there.</p>'}</div>`;
}
function renderFixit() {
  const all = S.fixit || [], done = all.filter(x => x.done_at).sort((a, b) => a.done_at < b.done_at ? 1 : -1).slice(0, 60);
  loadPhotoUrls(all).then(ch => { if (ch && ui.tab === 'fixit') render(); }).catch(() => {});
  return `<div class="card"><div class="row"><h1>🛠 Fix-it list</h1><span class="spacer"></span><button class="btn pri" data-fixadd="">+ Add job</button></div>
    ${bringList()}
    ${BACHES.map(b => { const o = fixOpen(b); return `<h3 class="ph">Bach ${b}</h3>${o.length ? o.map(x => fixLineHTML(x, { noBach: true })).join('') : '<p class="sub">Nothing to fix.</p>'}`; }).join('')}</div>
  <div class="card"><h2>Done</h2>${done.length ? done.map(x => fixLineHTML(x)).join('') : '<p class="sub">Nothing done yet.</p>'}
    ${done.length ? '<p class="sub">Untick a job if it was ticked by mistake.</p>' : ''}</div>`;
}
const bachPicker = (name, sel) => `<div class="fl2">Which bach</div><div class="pick">${BACHES.map(b => `<label class="pk ${BACH_CLASS[b]}"><input type="radio" name="${name}" value="${b}" ${b === sel ? 'checked' : ''}><span>Bach ${b}</span></label>`).join('')}</div>`;
const pickedBach = name => document.querySelector(`[name=${name}]:checked`)?.value;
function openFixForm(bach) {
  document.getElementById('sheet').innerHTML = `
    <div class="sh">🛠<h2>Add a fix-it job</h2><button class="iconbtn" data-act="close" aria-label="Close">${icon('x')}</button></div>
    <div class="bd fform">
      ${bachPicker('fxBach', bach)}
      <div class="fl2">What needs doing</div>
      <textarea id="fxWhat" rows="3" placeholder="e.g. Back room light bulb is out"></textarea>
      <div class="fl2">When</div>
      <div class="opts">
        <label class="opt"><input type="radio" name="fxWhen" value="1" checked><span><b>⏰ Before next check-in</b><small>Shows in the to-dos and the morning alert</small></span></label>
        <label class="opt"><input type="radio" name="fxWhen" value="0"><span><b>🗓 When possible</b><small>Stays on the list, no reminders</small></span></label>
      </div>
      <div class="fl2">🎒 Bring over <small>optional</small></div>
      <input type="text" id="fxBring" class="fin" placeholder="e.g. 12V light bulb">
      <div class="fl2">📷 Photos <small>optional</small></div>
      <label class="photobtn"><input type="file" id="fxPhotos" accept="image/*" multiple><span id="fxPhotoLbl">Add photos</span></label>
      <button class="btn pri wide" data-act="fxsave">Save job</button>
      <p class="sub" style="text-align:center">Added by ${esc(myName())}. Stays on the list until someone ticks it off.</p>
    </div>`;
  document.getElementById('modal').classList.add('on');
}
async function saveFix(btn) {
  const what = document.getElementById('fxWhat').value.trim();
  if (!what) return toast('Say what needs doing first.');
  const bach = pickedBach('fxBach');
  if (!bach) return toast('Pick which bach first.');
  const row = { bach, what, urgent: document.querySelector('[name=fxWhen]:checked').value === '1',
    bring: document.getElementById('fxBring').value.trim() || null, added_by: myName() };
  const files = [...document.getElementById('fxPhotos').files];
  btn.disabled = true; if (files.length) toast('Saving photos…');
  const { data, error } = await put({ table: 'rihct_fixit', op: 'insert', row, prefix: 'fixit/' }, files);
  if (error) { btn.disabled = false; return toast('Could not save: ' + (error.message || error)); }
  S.fixit = [data, ...(S.fixit || [])]; saveCache();
  closeModal(); render(); toast(`Added to Bach ${row.bach}'s fix-it list.`);
}
async function tickFix(el) {
  const x = (S.fixit || []).find(y => String(y.id) === el.dataset.fixdone); if (!x) return;
  const patch = el.checked ? { done_at: new Date().toISOString(), done_by: myName(), done_user: session?.user?.id || null } : { done_at: null, done_by: null, done_user: null };
  const { error } = await put({ table: 'rihct_fixit', op: 'update', id: x.id, row: patch });
  if (error) { el.checked = !el.checked; return toast('Could not save: ' + (error.message || error)); }
  Object.assign(x, patch); saveCache(); render(); toast(el.checked ? `Done: ${x.what}` : 'Moved back to the fix-it list.');
}

/* ---------- offline outbox: every add, edit, tick and delete saves on the phone first and syncs when there's signal ---------- */
// L.outbox: [{ k, table, op: insert|update|delete|upsert|photos, row?, id?, ids?, dedupe?, photoKeys?, removePhotos?, prefix? }]
// New records made offline get a temporary id ('tmp-…'); L.idMap swaps it for the real id once synced.
const isTmp = v => typeof v === 'string' && v.startsWith('tmp-');
const idOf = v => isTmp(v) ? v : +v;
const realId = v => (isTmp(v) && L.idMap?.[v]) || v;
const isNetErr = e => !e || /fetch|network|load failed|timeout|offline|internet|connection/i.test(e.message || String(e));
const outboxCount = () => (L.outbox || []).length + Object.keys(L.pendingTicks || {}).length;
// photos waiting to upload are kept in the phone's own storage (IndexedDB)
const idb = () => new Promise((res, rej) => { const r = indexedDB.open('rihct-outbox', 1); r.onupgradeneeded = () => r.result.createObjectStore('blobs'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
async function idbDo(mode, fn) { const db = await idb(); return new Promise((res, rej) => { const tx = db.transaction('blobs', mode); const out = fn(tx.objectStore('blobs')); tx.oncomplete = () => res(out?.result); tx.onerror = () => rej(tx.error); }); }
const idbPut = (k, v) => idbDo('readwrite', s => s.put(v, k));
const idbGet = k => idbDo('readonly', s => s.get(k));
const idbDel = k => idbDo('readwrite', s => s.delete(k)).catch(() => {});
const LISTS = { rihct_maint: 'maint', rihct_fixit: 'fixit', rihct_guest_notes: 'guestNotes', rihct_blacklist: 'blacklist' };

async function uploadBlobs(id, blobs, table, prefix) {
  const { data: cur } = await sb.from(table).select('photos').eq('id', id).maybeSingle();
  const paths = [...(cur?.photos || [])];
  for (const blob of blobs) {
    const path = `${prefix}${id}/${Date.now()}-${paths.length + 1}.jpg`;
    const { error } = await sb.storage.from('rihct-evidence').upload(path, blob, { contentType: 'image/jpeg' });
    if (error) throw error;
    paths.push(path);
  }
  const { error } = await sb.from(table).update({ photos: paths }).eq('id', id);
  if (error) throw error;
  return paths;
}
async function runOp(o, blobs) {
  const t = sb.from(o.table);
  if (o.op === 'insert') {
    const r = await t.insert(o.row).select().single(); if (r.error) return r;
    if (blobs?.length) r.data.photos = await uploadBlobs(r.data.id, blobs, o.table, o.prefix || '');
    return r;
  }
  if (o.op === 'update') return await t.update(o.row).eq('id', realId(o.id)).select().single();
  if (o.op === 'upsert') return await t.upsert(o.row);
  if (o.op === 'delete') {
    if (o.removePhotos?.length) await sb.storage.from('rihct-evidence').remove(o.removePhotos);
    return o.ids ? await t.delete().in('id', o.ids.map(realId)) : await t.delete().eq('id', realId(o.id));
  }
  if (o.op === 'photos') return { data: { photos: await uploadBlobs(realId(o.id), blobs, o.table, o.prefix || '') }, error: null };
}
// local copy of a record made offline
const tmpRow = row => ({ ...row, id: 'tmp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6), at: new Date().toISOString(), user_id: session?.user?.id, photos: [], pending: true });
function swapId(table, tmp, real) {
  const list = S[LISTS[table]]; if (list) for (const x of list) if (x.id === tmp) { x.id = real; delete x.pending; }
}
/** Save a change. Online: sent straight away. No signal: kept on the phone and sent later. Returns { data, error, queued }. */
async function put(o, files = []) {
  o = { k: Date.now() + Math.random(), ...o };
  const blobs = []; for (const f of files) blobs.push(await shrinkImage(f));
  // a record that was made offline and hasn't synced yet: change the queued copy instead of sending an edit
  if ((o.op === 'update' || o.op === 'delete' || o.op === 'photos') && isTmp(o.id) && !L.idMap?.[o.id]) return queueOp(o, blobs);
  if (!(session?.offline || !online)) {
    try {
      const r = await withTimeout(runOp(o, blobs), 15000);
      if (!r.error) return { data: r.data, error: null, queued: false };
      if (!isNetErr(r.error)) return { data: null, error: r.error };
    } catch (e) { if (!isNetErr(e)) return { data: null, error: e }; }
    online = false; renderNav();
  }
  return queueOp(o, blobs);
}
async function queueOp(o, blobs) {
  queuedAt = Date.now();
  const box = L.outbox || [];
  let data = null;
  if (o.op === 'insert') { data = tmpRow(o.row); o.tmp = data.id; data.pendingPhotos = blobs.length; }
  if (isTmp(o.id) && !L.idMap?.[o.id]) {
    const ins = box.find(x => x.op === 'insert' && x.tmp === o.id);
    if (ins && o.op === 'update') { Object.assign(ins.row, o.row); saveLocal(); return { data: { ...ins.row, id: o.id, pending: true }, error: null, queued: true }; }
    if (ins && o.op === 'delete') { L.outbox = box.filter(x => x !== ins && x.id !== o.id); for (const k of ins.photoKeys || []) idbDel(k); saveLocal(); return { data: null, error: null, queued: true }; }
  }
  if (blobs.length) { o.photoKeys = []; for (const [i, b] of blobs.entries()) { const k = `${o.k}-${i}`; await idbPut(k, b); o.photoKeys.push(k); } }
  L.outbox = o.dedupe ? [...box.filter(x => x.dedupe !== o.dedupe), o] : [...box, o];
  saveLocal();
  return { data: data || (o.op === 'update' ? { ...o.row, id: o.id, pending: true } : null), error: null, queued: true };
}
let flushing = false;
async function flushOutbox() {
  if (flushing || !(L.outbox || []).length) return;
  flushing = true;
  try {
    while ((L.outbox || []).length) {
      const o = L.outbox[0];
      const blobs = []; for (const k of o.photoKeys || []) { const b = await idbGet(k).catch(() => null); if (b) blobs.push(b); }
      let r;
      try { r = await withTimeout(runOp(o, blobs), 20000); } catch (e) { if (isNetErr(e)) throw e; r = { error: e }; }
      if (r.error && isNetErr(r.error)) throw r.error;
      if (r.error) toast(`One change couldn't be saved and was dropped: ${r.error.message || r.error}`);
      else if (o.op === 'insert') { (L.idMap ||= {})[o.tmp] = r.data.id; swapId(o.table, o.tmp, r.data.id); }
      for (const k of o.photoKeys || []) idbDel(k);
      L.outbox = L.outbox.slice(1); saveLocal();
    }
  } finally { flushing = false; }
}
// pending inserts made offline, so they still show after a reload from the server
function keepPending() {
  for (const o of L.outbox || []) if (o.op === 'insert' && LISTS[o.table]) {
    const list = S[LISTS[o.table]] ||= [];
    if (!list.some(x => x.id === o.tmp)) list.unshift({ ...o.row, id: o.tmp, at: new Date(o.k).toISOString(), photos: [], pending: true, pendingPhotos: (o.photoKeys || []).length });
  }
}
const syncNote = r => r?.queued ? " Saved on this phone, and it'll sync when you're back in range." : '';

/* ---------- cancellations: who cancelled, how far ahead, and whether the dates were rebooked ---------- */
// Notice = days between the cancellation and the first night. History from old CSV exports only narrows it to a range.
const POLICY = { now: 14, ideal: 30, half: 60 }; // current non-refundable 14 days; old rules: nothing back inside 1 month, 50% back 1–2 months
const noticeOf = c => { const hi = diffDays(c.cancelled_from || c.cancelled_on, c.start_date), lo = diffDays(c.cancelled_on, c.start_date); return { lo: Math.max(0, lo), hi: Math.max(0, hi) }; };
const noticeText = c => { const n = noticeOf(c); return n.hi - n.lo <= 1 ? `${n.lo} day${n.lo === 1 ? '' : 's'}` : `${n.lo}–${n.hi} days`; };
// inside a "no refund within T days" rule: yes / no / unclear (when the range straddles the line)
const insideRule = (c, T) => { const n = noticeOf(c); return n.hi < T ? 'yes' : n.lo >= T ? 'no' : 'unclear'; };
const BANDS = [['Under 1 week', 0, 7], ['1–2 weeks', 7, 14], ['2–4 weeks', 14, 30], ['1–2 months', 30, 60], ['Over 2 months', 60, 99999]];
const bandOf = c => { const n = noticeOf(c); const b = BANDS.find(([, a, z]) => n.lo >= a && n.hi < z); return b ? b[0] : 'Unclear'; };
// was the stay rebooked by someone else? History rows carry it; newer ones are worked out from the current bookings
function reletOf(c) {
  if (c.source === 'history') return c.relet ? c.relet.split(',').map(x => x.split('@')[0].trim()) : [];
  return bookingsNow().filter(b => b.bach === c.bach && !b.blocked && b.name && normName(b.name) !== normName(c.name) && b.start < c.end_date && b.end > c.start_date
    && (!b.enquiry || !c.cancelled_from || cxEnq(b.enquiry) >= c.cancelled_from)).map(b => b.name.trim());
}
const cxEnq = s => { const m = String(s || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/); return m ? `${m[3]}-${pad(m[2])}-${pad(m[1])}` : ''; };
const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };
function cxPeriods() {
  const list = [['all', 'All recorded']], y = +todayStr().slice(0, 4);
  for (let yr = 2025; yr <= y; yr++) { list.push([`s${yr}`, `Summer ${yr}–${String(yr + 1).slice(2)} (Nov–Apr)`]); if (yr + 1 <= y + 1) list.push([`w${yr + 1}`, `Winter ${yr + 1} (May–Oct)`]); }
  list.push(['12m', 'Last 12 months']);
  return list;
}
function cxFilter(list) {
  const p = ui.cxPeriod || 'all', b = ui.cxBach || 'all', old = ui.cxSrc === 'old';
  list = list.filter(c => old ? c.source === 'history' : c.source !== 'history');
  let from = '0000', to = '9999';
  if (p[0] === 's') { const yr = +p.slice(1); from = `${yr}-11-01`; to = `${yr + 1}-04-30`; }
  if (p[0] === 'w') { const yr = +p.slice(1); from = `${yr}-05-01`; to = `${yr}-10-31`; }
  if (p === '12m') { from = addDays(todayStr(), -365); to = todayStr(); }
  return list.filter(c => c.start_date >= from && c.start_date <= to && (b === 'all' || c.bach === b));
}
function cxStats(list) {
  const cx = list.filter(c => c.kind === 'cancelled'), mv = list.filter(c => c.kind === 'moved');
  const relet = cx.filter(c => reletOf(c).length);
  const mid = cx.map(c => { const n = noticeOf(c); return (n.lo + n.hi) / 2; });
  const ahead = cx.filter(c => c.booked_on).map(c => diffDays(c.booked_on, c.start_date));
  const rule = T => ({ yes: cx.filter(c => insideRule(c, T) === 'yes').length, no: cx.filter(c => insideRule(c, T) === 'no').length, unclear: cx.filter(c => insideRule(c, T) === 'unclear').length });
  const half = { yes: cx.filter(c => { const n = noticeOf(c); return n.lo >= POLICY.ideal && n.hi < POLICY.half; }).length };
  const periods = NOTICE_PERIODS.map(p => cx.filter(c => { const n = noticeOf(c); return p.lo == null ? !NOTICE_PERIODS.some(q => q.lo != null && n.lo >= q.lo && n.hi < q.hi) : n.lo >= p.lo && n.hi < p.hi; }).length);
  const bands = [...BANDS.map(b => b[0]), 'Unclear'].map(name => [name, cx.filter(c => bandOf(c) === name).length]);
  return { cx, mv, relet, nights: cx.reduce((n, c) => n + c.nights, 0), notice: median(mid), ahead: median(ahead), r14: rule(POLICY.now), r30: rule(POLICY.ideal), half, bands, periods };
}
function cxBarsHTML(bands) {
  const max = Math.max(1, ...bands.map(b => b[1]));
  return `<div class="cxbars" role="table" aria-label="Days' notice given">${bands.map(([name, n]) => `<div class="cxbar" role="row" title="${esc(name)}: ${n} cancellation${n === 1 ? '' : 's'}"><span class="cxl" role="cell">${esc(name)}</span><span class="cxt" role="cell"><i class="${name === 'Unclear' ? 'unc' : ''}" style="width:${n ? Math.max(3, n / max * 100) : 0}%"></i></span><b role="cell">${n}</b></div>`).join('')}</div>`;
}
// each cancellation counted once, by how much notice was given, with the refund each rule would give
const NOTICE_PERIODS = [
  { label: 'Under 14 days', lo: 0, hi: POLICY.now, refund: ['0%', '0%', '0%'] },
  { label: '14 to 29 days', lo: POLICY.now, hi: POLICY.ideal, refund: ['100%', '0%', '0%'] },
  { label: '30 to 59 days', lo: POLICY.ideal, hi: POLICY.half, refund: ['100%', '100%', '50%'] },
  { label: '60 days or more', lo: POLICY.half, hi: 99999, refund: ['100%', '100%', '100%'] },
  { label: 'Dates unclear', lo: null, refund: ['–', '–', '–'] },
];
function cxRuleHTML(st, cls = 'cxrules') {
  return `<table class="${cls}"><tr><th>Notice given</th><th>How many</th><th>14-day rule</th><th>1 month rule</th><th>Old rule</th></tr>
    ${NOTICE_PERIODS.map((p, i) => p.lo == null && !st.periods[i] ? '' : `<tr><td><b>${p.label}</b></td><td>${st.periods[i]}</td>${p.refund.map(r => `<td>${r}</td>`).join('')}</tr>`).join('')}</table>`;
}
function renderCancels() {
  if (!isOwner()) return `<div class="card"><p>Not available.</p></div>`;
  const all = S.cancels || [], list = cxFilter(all), st = cxStats(list);
  const rows = [...list].sort((a, b) => a.cancelled_on < b.cancelled_on ? 1 : -1);
  return `<div class="card"><div class="row"><h1>Cancellations</h1><span class="spacer"></span><button class="btn ghost" data-tab="changes">‹ Changes</button></div>
    <div class="seg" style="margin-top:6px"><button data-cxsrc="app" class="${ui.cxSrc !== 'old' ? 'on' : ''}">Since the app started</button><button data-cxsrc="old" class="${ui.cxSrc === 'old' ? 'on' : ''}">Before (guide only)</button></div>
    <p class="sub">${ui.cxSrc === 'old' ? '⚠️ <b>Guide only.</b> Worked out by comparing old CSV exports taken days or weeks apart (Dec 2025 to Dec 2026), so cancellation dates are ranges and some may be missed. Not included in the trust report.' : 'Cancellations caught by the daily 8 am check and CSV uploads since 16 Dec 2026. Dates are exact, so these are the figures for the trust.'}</p>
    <div class="row" style="gap:8px;flex-wrap:wrap;margin-top:10px"><select id="cxPeriod" class="fin" style="width:auto">${cxPeriods().map(([v, l]) => `<option value="${v}" ${(ui.cxPeriod || 'all') === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <div class="seg">${['all', ...BACHES].map(b => `<button data-cxbach="${b}" class="${(ui.cxBach || 'all') === b ? 'on' : ''}">${b === 'all' ? 'All' : 'Bach ' + b}</button>`).join('')}</div></div>
    <div class="tiles">
      <div class="tile"><div class="tv">${st.cx.length}</div><div class="tl">cancellations</div></div>
      <div class="tile"><div class="tv">${st.nights}</div><div class="tl">nights cancelled</div></div>
      <div class="tile"><div class="tv">${st.relet.length}<small> of ${st.cx.length}</small></div><div class="tl">rebooked by others</div></div>
      <div class="tile"><div class="tv">${st.notice != null ? Math.round(st.notice) : '–'}<small> days</small></div><div class="tl">typical notice</div></div>
    </div>
    <p class="sub">Typically booked ${st.ahead != null ? `<b>${Math.round(st.ahead / 30.4)} months</b> ahead` : '–'}. ${st.mv.length} more bookings changed dates instead (not counted above).</p></div>
  <div class="card"><h2>Refund rules</h2><p class="sub">Each cancellation is counted once, by how much notice was given. Read across to see the refund the guest gets under each rule. The $50 booking fee is always kept.${st.periods[4] ? ' "Dates unclear" means the old exports were too far apart to tell which period it fell in.' : ''}</p>${cxRuleHTML(st)}</div>
  ${cxMoneyHTML(st.cx)}
  <div class="card"><h2>Notice given</h2>${cxBarsHTML(st.bands)}</div>
  ${`<div class="card"><div class="row"><h2>${ui.cxSrc === 'old' ? 'Guide report (before the app)' : 'Report for the trust'}</h2></div>
    <label class="chk"><input type="checkbox" id="cxHide" ${ui.cxHide ? 'checked' : ''}> Leave guest names out</label>
    <div class="btns"><button class="btn pri" data-act="cxreport">Open report</button></div></div>`}
  <div class="card"><h2>All cancellations (${rows.length})</h2>
    ${rows.length ? rows.map(c => { const rl = reletOf(c), in14 = insideRule(c, POLICY.now); return `<div class="cxrow">
      <div class="row" style="gap:8px"><span class="pbach ${BACH_CLASS[c.bach]}">Bach ${c.bach}</span><b>${esc(c.name)}</b>${c.kind === 'moved' ? '<span class="cxtag mv">Dates changed</span>' : in14 === 'yes' ? '<span class="cxtag in">Inside 14 days</span>' : ''}</div>
      <div class="sub">Stay ${fmtShort(c.start_date)} → ${fmtShort(c.end_date)} ${c.start_date.slice(0, 4)} · ${c.nights} night${c.nights > 1 ? 's' : ''}${c.guests ? ` · ${c.guests} guests` : ''}</div>
      <div class="sub">Booked ${c.booked_on ? fmtFull(c.booked_on) : 'unknown'} · ${c.kind === 'moved' ? `moved to ${fmtShort(c.moved_to)}` : 'cancelled'} ${c.cancelled_from && c.cancelled_from !== c.cancelled_on && diffDays(c.cancelled_from, c.cancelled_on) > 1 ? `between ${fmtShort(c.cancelled_from)} and ${fmtShort(c.cancelled_on)}` : fmtFull(c.cancelled_on)} · <b>${noticeText(c)}</b> notice</div>
      ${c.kind === 'cancelled' ? `<div class="sub">${rl.length ? `✓ Rebooked by ${esc(rl.join(', '))} (${Math.min(c.nights, reletNightsOf(c))} of ${c.nights} night${c.nights > 1 ? 's' : ''})` : 'Not rebooked'}${havePrices() ? (m => m.early ? ' · 2+ months notice, not counted as a loss' : ` · worth ${money(m.value)}, loss ${money(m.loss[ui.cxRule || 'now'])} (${CX_RULES[ui.cxRule || 'now'].short})`)(cxMoney(c)) : ''} · old rule refund ${oldRefund(c)}</div>` : ''}</div>`; }).join('') : '<p class="sub">None in this period.</p>'}</div>`;
}
function cxReport() {
  const list = cxFilter(S.cancels || []), st = cxStats(list), hide = document.getElementById('cxHide')?.checked;
  ui.cxHide = hide;
  const period = cxPeriods().find(p => p[0] === (ui.cxPeriod || 'all'))[1], bach = ui.cxBach && ui.cxBach !== 'all' ? `Bach ${ui.cxBach}` : 'Baches 78, 114 and 52';
  const rows = [...st.cx].sort((a, b) => a.start_date < b.start_date ? -1 : 1);
  const old = ui.cxSrc === 'old', t = havePrices() ? cxMoneyTotals(st.cx) : null;
  showDoc(old ? 'Cancellations guide' : 'Cancellations report', `<h1>${old ? 'Cancellations before the app – guide only' : 'Cancellations report'}</h1>
    ${old ? '<p><b>Guide only.</b> Worked out by comparing Holiday Houses CSV exports taken days or weeks apart (Dec 2025 to Dec 2026). Cancellation dates are ranges, some cancellations may have been missed, and money figures use the middle of each range.</p>' : ''}<div class="muted">${esc(bach)}, Rangitoto Island · ${esc(period)} (by stay date) · prepared ${fmtStamp(new Date().toISOString())}</div>
    <h2>Summary</h2><table>
      <tr><td class="lbl">Cancellations</td><td>${st.cx.length} (${st.nights} nights). ${BACHES.map(b => `Bach ${b}: ${st.cx.filter(c => c.bach === b).length}`).join(', ')}</td></tr>
      <tr><td class="lbl">Rebooked</td><td>${st.relet.length} of ${st.cx.length} had their dates rebooked by someone else, fully or partly</td></tr>
      <tr><td class="lbl">Booked ahead</td><td>typically ${st.ahead != null ? Math.round(st.ahead / 30.4) + ' months' : 'unknown'} before the stay</td></tr>
      <tr><td class="lbl">Notice given</td><td>typically about ${st.notice != null ? Math.round(st.notice) : '–'} days before the first night</td></tr>
      <tr><td class="lbl">Date changes</td><td>${st.mv.length} (not counted as cancellations)</td></tr></table>
    <h2>Against the refund rules</h2>
    ${cxRuleHTML(st, '')}
    <p class="muted">Refund the guest gets under each rule. The $50 booking fee is always kept.</p>
    <p class="muted">${old ? '"Unclear": the exports were too far apart to tell which side of the line it fell.' : "Recorded by the app's daily check since 16 Dec 2026, so cancellation dates are exact."}</p>
    ${t ? `<h2>Money</h2><table>
      <tr><td class="lbl">Cancelled within 2 months</td><td>${money(t.value)} in rent (${t.counted} cancellation${t.counted === 1 ? '' : 's'}, ${t.nights} nights)</td></tr>
      ${t.early ? `<tr><td class="lbl">Not counted</td><td>${t.early} cancelled 2 months or more ahead, with time to rebook</td></tr>` : ''}
      <tr><td class="lbl">Won back</td><td>${money(t.won)} from nights rebooked by other guests</td></tr>
      <tr><td class="lbl">Booking fees kept</td><td>${money(t.fees)} ($${pricesCfg().fee} each)</td></tr></table>
      <table><tr><th>If the rule was…</th><th>Rent kept</th><th>Net loss</th></tr>
      <tr><td>14 days (current)</td><td>${money(t.kept.now)}</td><td>${money(t.loss.now)}</td></tr>
      <tr><td>1 month (preferred)</td><td>${money(t.kept.month)}</td><td>${money(t.loss.month)}</td></tr>
      <tr><td>Old rule: 1 month, 50% at 1–2 months</td><td>${money(t.kept.old)}</td><td>${money(t.loss.old)}</td></tr></table>
      <p class="muted">Net loss = rent the cancelled stays were worth, less rent kept under the rule, less rent won back by rebooking. A minus figure means the baches came out ahead: rent was kept and the nights were rebooked too. Prices: summer (${MONTH_NAMES[pricesCfg().from - 1]} to ${MONTH_NAMES[pricesCfg().to - 1]}) and winter nightly rates per bach for ${pricesCfg().base} guests, plus $${pricesCfg().extra} per extra guest per night. Where the guest count isn't known, only the base rate is used.</p>` : ''}
    <h2>Notice given</h2><table><tr><th>Notice</th><th>Cancellations</th></tr>${st.bands.map(([n, v]) => `<tr><td>${n}</td><td>${v}</td></tr>`).join('')}</table>
    <h2>All cancellations</h2><table><tr>${hide ? '' : '<th>Guest</th>'}<th>Bach</th><th>Stay</th><th>Nights</th><th>Booked</th><th>Cancelled</th><th>Notice</th><th>Rebooked</th>${t ? '<th>Worth</th><th>Loss</th>' : ''}</tr>
      ${rows.map(c => `<tr>${hide ? '' : `<td>${esc(c.name)}</td>`}<td>${c.bach}</td><td>${fmtFull(c.start_date)}</td><td>${c.nights}</td><td>${c.booked_on ? fmtFull(c.booked_on) : '–'}</td><td>${c.cancelled_from && diffDays(c.cancelled_from, c.cancelled_on) > 1 ? `${fmtShort(c.cancelled_from)} – ${fmtShort(c.cancelled_on)}` : fmtFull(c.cancelled_on)}</td><td>${noticeText(c)}</td><td>${reletOf(c).length ? (hide ? 'Yes' : esc(reletOf(c).join(', '))) + ` (${Math.min(c.nights, reletNightsOf(c))}/${c.nights})` : 'No'}</td>${t ? (m => m.early ? '<td colspan="2">not counted</td>' : `<td>${money(m.value)}</td><td>${money(m.loss.now)}</td>`)(cxMoney(c)) : ''}</tr>`).join('')}</table>`);
}

/* ---------- cancellation money: what a cancelled stay was worth, what was kept, what was won back ---------- */
const DEFAULT_PRICES = { from: 11, to: 3, fee: 50, base: 2, extra: 20 }; // nightly rate covers 2 guests; $20 per extra guest per night // summer 1 Nov to end of March; $50 booking fee always kept
const pricesCfg = () => ({ ...DEFAULT_PRICES, ...(S.prices || {}) });
const havePrices = () => BACHES.some(b => +pricesCfg()[b]?.summer || +pricesCfg()[b]?.winter);
const isSummerM = (m, P) => P.from <= P.to ? m >= P.from && m <= P.to : m >= P.from || m <= P.to;
const priceOn = (bach, date) => { const P = pricesCfg(), p = P[bach] || {}; return +(isSummerM(+date.slice(5, 7), P) ? p.summer : p.winter) || 0; };
const stayValue = (bach, from, nights, guests) => { const P = pricesCfg(), extra = Math.max(0, (guests || 0) - P.base) * P.extra; return [...Array(nights)].reduce((s, _, i) => s + priceOn(bach, addDays(from, i)) + extra, 0); };
const money = n => (n < 0 ? '−' : '') + '$' + Math.abs(Math.round(n)).toLocaleString('en-NZ');
// nights of a cancelled stay that someone else rebooked
// each rebooked night, with the new guests' own guest count (null until a CSV brings it in)
function reletNightMap(c) {
  const nights = new Map();
  for (const b of bookingsNow()) {
    if (b.bach !== c.bach || b.blocked || !b.name || normName(b.name) === normName(c.name)) continue;
    if (b.enquiry && c.cancelled_from && cxEnq(b.enquiry) < c.cancelled_from) continue;
    for (let i = 0; i < b.nights; i++) { const d = addDays(b.start, i); if (d >= c.start_date && d < c.end_date && !nights.has(d)) nights.set(d, guestsOf(b)); }
  }
  return nights;
}
function reletNightsOf(c) {
  if (c.source === 'history') return c.relet_nights || 0;
  return reletNightMap(c).size;
}
// rent won back: each rebooked night at that night's price, plus extra guests for the new booking's own guest count
// (the cancelled booking's count until the new count is known; old guide rows only have a number of nights)
function wonBack(c, value) {
  if (c.source === 'history') return c.nights ? value * Math.min(c.nights, c.relet_nights || 0) / c.nights : 0;
  const P = pricesCfg(); let won = 0, est = false;
  for (const [d, g] of reletNightMap(c)) { if (g == null) est = true; won += priceOn(c.bach, d) + Math.max(0, ((g ?? c.guests) || 0) - P.base) * P.extra; }
  return { won, est };
}
// rent kept under a rule, using the notice midpoint when old exports only give a range
function keptUnder(c, rule, value) {
  const n = noticeOf(c), d = (n.lo + n.hi) / 2;
  if (rule === 'now') return d < POLICY.now ? value : 0;
  if (rule === 'month') return d < POLICY.ideal ? value : 0;
  if (rule === 'old') return d < POLICY.ideal ? value : d < POLICY.half ? value / 2 : 0;
  return 0;
}
// cancelled 2 months or more ahead: no rule would ever keep rent, and there's time to rebook, so it isn't counted as a loss
const cxCounts = c => { const n = noticeOf(c); return (n.lo + n.hi) / 2 < POLICY.half; };
function cxMoney(c) {
  if (!cxCounts(c)) return { value: 0, won: 0, rn: 0, kept: { now: 0, month: 0, old: 0 }, loss: { now: 0, month: 0, old: 0 }, estimate: false, early: true };
  const value = stayValue(c.bach, c.start_date, c.nights, c.guests), rn = Math.min(c.nights, reletNightsOf(c));
  const wb = wonBack(c, value), won = typeof wb === 'number' ? wb : wb.won;
  const kept = { now: keptUnder(c, 'now', value), month: keptUnder(c, 'month', value), old: keptUnder(c, 'old', value) };
  // net loss = rent the stay was worth, less rent kept, less rent won back from rebooking.
  // Below zero means the bach came out ahead (rent kept and the nights rebooked as well).
  const loss = r => value - kept[r] - won;
  return { value, won, rn, kept, loss: { now: loss('now'), month: loss('month'), old: loss('old') }, estimate: noticeOf(c).hi - noticeOf(c).lo > 1, wonEst: typeof wb === 'object' && wb.est };
}
function cxMoneyTotals(cx) {
  const t = { value: 0, won: 0, fees: cx.length * pricesCfg().fee, kept: { now: 0, month: 0, old: 0 }, loss: { now: 0, month: 0, old: 0 }, est: 0 };
  t.early = 0; t.counted = 0; t.nights = 0;
  for (const c of cx) { const m = cxMoney(c); if (m.early) { t.early++; continue; } t.counted++; t.nights += c.nights; if (m.wonEst) t.wonEst = (t.wonEst || 0) + 1; t.value += m.value; t.won += m.won; for (const r of ['now', 'month', 'old']) { t.kept[r] += m.kept[r]; t.loss[r] += m.loss[r]; } if (m.estimate) t.est++; }
  return t;
}
const CX_RULES = {
  now: { label: '14 days', short: '14-day rule', desc: 'Current rule: no refund if cancelled less than 14 days before the stay.' },
  month: { label: '1 month', short: '1-month rule', desc: "What you'd like: no refund if cancelled less than a month before the stay." },
  old: { label: 'Old rule', short: 'old rule', desc: 'Old rule: no refund under 1 month, 50% refund at 1 to 2 months, full refund at 2 months or more.' },
};
// the refund the guest would have had under the old rule
const oldRefund = c => { const n = noticeOf(c), d = (n.lo + n.hi) / 2; return d < POLICY.ideal ? '0%' : d < POLICY.half ? '50%' : '100%'; };
function cxMoneyHTML(cx) {
  if (!havePrices()) return `<div class="card"><h2>💲 Money</h2><p class="sub">Add the nightly prices in Settings › Prices to see what cancellations cost.</p><button class="btn sec" data-tab="settings">Add prices</button></div>`;
  const t = cxMoneyTotals(cx), R = ui.cxRule || 'now', RL = CX_RULES[R];
  return `<div class="card"><h2>💲 Money</h2>
    <div class="seg" style="margin:6px 0 4px">${Object.entries(CX_RULES).map(([k, r]) => `<button data-cxrule="${k}" class="${R === k ? 'on' : ''}">${r.label}</button>`).join('')}</div>
    <p class="sub" style="margin:0 0 8px">${RL.desc}</p>
    <div class="tiles">
      <div class="tile"><div class="tv">${money(t.value)}</div><div class="tl">cancelled within 2 months</div></div>
      <div class="tile"><div class="tv">${money(t.won)}</div><div class="tl">won back by rebooking</div></div>
      <div class="tile"><div class="tv">${money(t.kept[R])}</div><div class="tl">rent kept (${RL.short})</div></div>
      <div class="tile"><div class="tv" style="color:var(--dbl-ink)">${money(t.loss[R])}</div><div class="tl">net loss (${RL.short})</div></div>
    </div>
    <p class="sub">Plus ${money(t.fees)} in $${pricesCfg().fee} booking fees kept. Net loss = booking value − rent kept − rent won back from rebooking. A minus figure means the bach came out ahead. Only cancellations made less than 2 months before the stay are counted.${t.early ? ` ${t.early} cancellation${t.early > 1 ? 's were' : ' was'} made 2 months or more before the stay, so ${t.early > 1 ? 'they are' : 'it is'} listed but not counted as a loss.` : ''}</p>
    <table class="cxrules"><tr><th>If the rule was…</th><th>Rent kept</th><th>Net loss</th></tr>
      <tr><td><b>14 days</b><div class="sub">current</div></td><td>${money(t.kept.now)}</td><td>${money(t.loss.now)}</td></tr>
      <tr><td><b>1 month</b><div class="sub">what you'd like</div></td><td>${money(t.kept.month)}</td><td>${money(t.loss.month)}</td></tr>
      <tr><td><b>Old rule</b><div class="sub">1 month, plus 50% at 1–2 months</div></td><td>${money(t.kept.old)}</td><td>${money(t.loss.old)}</td></tr></table>
    ${t.est ? `<p class="sub">${t.est} cancellation${t.est > 1 ? 's' : ''} only have a range of dates, so the middle of the range is used. Treat these as estimates.</p>` : ''}
    <p class="sub">Rebooked nights are valued at that night's price plus extra guests for the new booking's own guest count.${t.wonEst ? ` ${t.wonEst} rebooking${t.wonEst > 1 ? 's don\'t' : ' doesn\'t'} have a guest count yet, so the cancelled booking's count is used until the next CSV upload.` : ''}</p></div>`;
}
function pricesSettingsHTML() {
  const P = pricesCfg();
  return `<div class="card"><h2>💲 Prices</h2><p class="sub">Nightly prices, used to work out what cancellations cost. Not shown to guests.</p>
    <div class="coveradd"><label>Summer starts<select id="prFrom">${MONTH_NAMES.map((m, i) => `<option value="${i + 1}" ${P.from === i + 1 ? 'selected' : ''}>1 ${m}</option>`).join('')}</select></label>
      <label>Summer ends<select id="prTo">${MONTH_NAMES.map((m, i) => `<option value="${i + 1}" ${P.to === i + 1 ? 'selected' : ''}>end of ${m}</option>`).join('')}</select></label></div>
    <table class="cxrules"><tr><th>Per night</th><th>☀️ Summer</th><th>❄️ Winter</th></tr>
      ${BACHES.map(b => `<tr><td><b>Bach ${b}</b></td><td><input type="number" min="0" inputmode="decimal" class="fin" data-pr="${b}|summer" value="${P[b]?.summer ?? ''}" placeholder="$"></td><td><input type="number" min="0" inputmode="decimal" class="fin" data-pr="${b}|winter" value="${P[b]?.winter ?? ''}" placeholder="$"></td></tr>`).join('')}</table>
    <div class="coveradd"><label>Price covers<input type="number" min="1" id="prBase" value="${P.base}"></label><label>Each extra guest, per night<input type="number" min="0" id="prExtra" value="${P.extra}"></label></div>
    <div class="coveradd"><label>Booking fee (always kept)<input type="number" min="0" id="prFee" value="${P.fee}"></label></div>
    <div class="btns"><button class="btn pri" data-act="saveprices">Save prices</button></div></div>`;
}
async function savePrices() {
  const value = { from: +document.getElementById('prFrom').value, to: +document.getElementById('prTo').value, fee: +document.getElementById('prFee').value || 0, base: +document.getElementById('prBase').value || 2, extra: +document.getElementById('prExtra').value || 0 };
  for (const el of document.querySelectorAll('[data-pr]')) { const [b, k] = el.dataset.pr.split('|'); (value[b] ||= {})[k] = el.value === '' ? null : +el.value; }
  const { error } = await put({ table: 'rihct_settings', op: 'upsert', row: { key: 'prices', value, updated_at: new Date().toISOString() }, dedupe: 'set:prices' });
  if (error) return toast('Could not save: ' + (error.message || error));
  S.prices = value; saveCache(); render(); toast('Prices saved.');
}

let toastT;
let queuedAt = 0;
function toast(msg) {
  if (Date.now() - queuedAt < 4000 && !/sync|signal/i.test(msg)) msg += " Saved on this phone, and it'll sync when you're back in range."; const t = document.getElementById('toast'); t.textContent = msg; t.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), 4500); }

/* ---------- events ---------- */
document.addEventListener('click', async e => {
  if (e.target.closest('[data-stop]') || e.target.matches('input[type=checkbox]')) return;
  const meBtn = e.target.closest('[data-me]');
  if (meBtn) { L.me = meBtn.dataset.me; saveLocal(); render(); toast(`This phone will sign texts as ${L.me}.`); return; }
  const kb = e.target.closest('[data-kind]');
  if (kb) { ui.sheetKind = { key: kb.dataset.key, kind: kb.dataset.kind }; openBooking(kb.dataset.key); return; }
  const rb = e.target.closest('[data-ret]');
  if (rb && isOwner()) {
    const b = bookingsNow().find(x => bkKey(x) === rb.dataset.key); if (!b) return;
    const value = { ...(S.returning || {}), [regKey(b.name)]: rb.dataset.ret };
    const { error } = await put({ table: 'rihct_settings', op: 'upsert', row: { key: 'returning', value, updated_at: new Date().toISOString() }, dedupe: 'set:returning' });
    if (error) return toast('Could not save: ' + error.message);
    S.returning = value; saveCache(); ui.sheetKind = null; render(); openBooking(rb.dataset.key);
    toast(rb.dataset.ret === 'no' ? `${firstName(b.name)} will get the first-time text.` : `${firstName(b.name)} marked as been before.`);
    return;
  }
  const gnb = e.target.closest('[data-gnform],[data-gnpromote],[data-gnissue],[data-gnremove]');
  if (gnb && isOwner()) { e.preventDefault(); await gnAction(gnb); return; }
  const blb = e.target.closest('[data-blform],[data-blpdf],[data-blcopy],[data-blremove]');
  if (blb && isOwner()) { e.preventDefault(); await blAction(blb); return; }
  const cxs = e.target.closest('[data-cxsrc]');
  if (cxs) { ui.cxSrc = cxs.dataset.cxsrc; render(); return; }
  const cxr = e.target.closest('[data-cxrule]');
  if (cxr) { ui.cxRule = cxr.dataset.cxrule; render(); return; }
  const chc = e.target.closest('[data-chgcat]');
  if (chc) { ui.chgCat = chc.dataset.chgcat; redrawChg(); return; }
  const chb = e.target.closest('[data-chgbach]');
  if (chb) { ui.chgBach = chb.dataset.chgbach; document.querySelectorAll('[data-chgbach]').forEach(x => x.classList.toggle('on', x === chb)); redrawChg(); return; }
  const cxb = e.target.closest('[data-cxbach]');
  if (cxb) { ui.cxBach = cxb.dataset.cxbach; render(); return; }
  const fa = e.target.closest('[data-fixadd]');
  if (fa) { e.preventDefault(); openFixForm(fa.dataset.fixadd || ''); return; }
  const mb = e.target.closest('[data-mlog],[data-mdel],[data-mjobdel],[data-medit]');
  if (mb) { e.preventDefault(); await maintAction(mb); return; }
  const ap = e.target.closest('[data-addphone]');
  if (ap && isOwner()) { e.preventDefault(); await savePhone(ap.dataset.addphone, !!ap.dataset.clear); return; }
  const pb = e.target.closest('[data-approve],[data-decline],[data-addcover],[data-uncover],[data-rmhelper]');
  if (pb && isOwner()) { await peopleAction(pb); return; }
  const el = e.target.closest('[data-tab],[data-open],[data-act],[data-cal],[data-month],[data-week],[data-reg],[data-rmpasskey],[data-rmcode]');
  if (!el) { if (e.target.id === 'modal') closeModal(); return; }
  const d = el.dataset;
  if (el.tagName === 'A') e.preventDefault();
  if (d.tab) { ui.tab = d.tab; ui.sheetKind = null; closeModal(); render(); window.scrollTo(0, 0); }
  else if (d.open) openBooking(d.open);
  else if (d.cal) { ui.calMode = d.cal; render(); }
  else if (d.month !== undefined) {
    const n = +d.month, t = todayStr();
    if (!n) ui.monthAnchor = t.slice(0, 7) + '-01';
    else { const a = toD(ui.monthAnchor || t.slice(0, 7) + '-01'); a.setUTCMonth(a.getUTCMonth() + n); ui.monthAnchor = fromD(a); }
    render();
  }
  else if (d.week !== undefined) { const n = +d.week; ui.weekAnchor = n ? addDays(ui.weekAnchor || mondayOf(todayStr()), 7 * n) : null; render(); }
  else if (d.act === 'upload') document.getElementById('file').click();
  else if (d.act === 'check') checkNow(el);
  else if (d.act === 'close') { ui.sheetKind = null; closeModal(); }
  else if (d.act === 'chgOlder') chgOlder();
  else if (d.act === 'savetpl') {
    const value = Object.fromEntries([...document.querySelectorAll('[data-tpl]')].map(t => [t.dataset.tpl, t.value]));
    const { error } = await put({ table: 'rihct_settings', op: 'upsert', row: { key: 'templates', value, updated_at: new Date().toISOString() }, dedupe: 'set:templates' });
    if (error) toast('Could not save: ' + error.message); else { S.templates = value; saveCache(); toast('Messages saved for both phones.'); }
  }
  else if (d.act === 'saveMyPhone') { L.myPhone = document.getElementById('myPhone').value.trim() || null; saveLocal(); render(); toast(L.myPhone ? `Emails from this phone will include ${L.myPhone}.` : 'Number removed.'); }
  else if (d.act === 'savePhone') {
    L.me = document.getElementById('meName').value.trim() || null;
    L.partner = document.getElementById('partnerName').value.trim() || null;
    L.solo = document.getElementById('soloBox').checked; L.myPhone = document.getElementById('myPhone').value.trim() || null; saveLocal(); render();
    toast(`Texts will be signed by ${L.me || 'you'}${L.solo ? ', on your own' : L.partner ? ' with ' + L.partner : ''}.`);
  }
  else if (d.act === 'blsave') saveBl(el);
  else if (d.act === 'msave') saveMaint(el);
  else if (d.act === 'docback') closeDoc();
  else if (d.act === 'docprint') { const t = document.title; document.title = document.getElementById('docview')?.dataset.title || t; window.print(); setTimeout(() => { document.title = t; }, 1000); }
  else if (d.act === 'cxreport') cxReport();
  else if (d.act === 'saveprices') savePrices();
  else if (d.act === 'mreport') maintReport(document.getElementById('repMonth').value);
  else if (d.act === 'mremove') { const id = idOf(document.getElementById('mform').dataset.edit); if (id && confirm('Remove this entry?')) { closeModal(); await maintAction({ dataset: { mdel: id } }); } }
  else if (d.act === 'fxsave') saveFix(el);
  else if (d.act === 'mcfgsave') saveMaintCfg();
  else if (d.act === 'tidesload') loadTidesNow(el);
  else if (d.act === 'tidesfile') document.getElementById('tidefile').click();
  else if (d.act === 'copytides') { const txt = el.dataset.txt; try { await navigator.clipboard.writeText(txt); toast('Tides copied. Paste them into your message.'); } catch { toast(txt); } }
  else if (d.act === 'gnsave') saveGn(el);
  else if (d.act === 'blview') { closeModal(); ui.tab = 'blacklist'; render(); window.scrollTo(0, 0); }
  else if (d.act === 'saveseason') {
    const value = { from: +document.getElementById('seaFrom').value, to: +document.getElementById('seaTo').value,
      summer: document.getElementById('seaSummer').value.trim(), winter: document.getElementById('seaWinter').value.trim() };
    const { error } = await put({ table: 'rihct_settings', op: 'upsert', row: { key: 'season', value, updated_at: new Date().toISOString() }, dedupe: 'set:season' });
    if (error) toast('Could not save: ' + error.message); else { S.season = value; saveCache(); render(); toast('Season notes saved for both phones.'); }
  }
  else if (d.act === 'saveregs') {
    const names = document.getElementById('regList').value.split('\n').map(regKey).filter(Boolean);
    const value = Object.fromEntries(Object.entries(S.regulars || {}).filter(([, v]) => !v));
    for (const n of names) value[n] = true;
    await saveRegulars(value, 'Regulars saved for both phones.');
  }
  else if (d.reg) {
    const b = bookingsNow().find(x => bkKey(x) === d.reg);
    if (b) { const now = !isRegular(b); await saveRegulars({ ...(S.regulars || {}), [regKey(b.name)]: now }, now ? `${firstName(b.name)} is now a regular ★` : `${firstName(b.name)} is no longer a regular.`); openBooking(d.reg); }
  }
  else if (d.act === 'signout') { signingOut = true; delete L.user; delete L.pendingTicks; saveLocal(); await sb.auth.signOut().catch(() => {}); session = null; member = null; needCode = needPassword = false; sec = { codes: [], passkeys: null, setup: null }; signingOut = false; role = 'owner'; cover = []; delete L.role; delete L.cover; saveLocal(); S = { snapshots: {}, ticks: {}, changes: [], template: DEFAULT_TEMPLATE }; saveCache(); ui.tab = 'today'; }
  else if (d.act === 'recheck') boot();
  else if (d.act === 'alertsOn') enableAlerts(el);
  else if (d.act === 'alertsOff') disableAlerts();
  else if (d.act === 'alertTest') { const { data, error } = await sb.functions.invoke('rihct-ical-sync', { body: { reason: 'test-push' } }); toast(error ? 'Test failed: ' + error.message : `Test alert sent to ${data.sent} phone${data.sent === 1 ? '' : 's'}.`); }
  else if (d.act === 'passkeyAdd' || d.act === 'codeSetup' || d.act === 'codeCancel' || d.rmpasskey || d.rmcode) await securityAction(el);
  else if (d.act === 'passkeyIn') {
    const msg = document.getElementById('authMsg');
    try { const { error } = await sb.auth.signInWithPasskey({ options: takeCaptcha() }); msg.textContent = error ? authError(error) : ''; }
    catch (x) { msg.textContent = authError(x); }
  }
  else if (d.act === 'toSignup') { ui.auth = 'signup'; render(); }
  else if (d.act === 'toSignin') { ui.auth = 'signin'; render(); }
  else if (d.act === 'forgot') {
    const email = document.querySelector('#authForm [name=email]').value.trim();
    if (!email) return (document.getElementById('authMsg').textContent = 'Type your email above first.');
    let cap; try { cap = takeCaptcha(); } catch (x) { return (document.getElementById('authMsg').textContent = x.message); }
    const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname, ...cap });
    document.getElementById('authMsg').textContent = error ? error.message : 'Check your email for a reset link.';
  }
});
document.addEventListener('submit', async e => {
  const id = e.target.id;
  if (!['authForm', 'codeForm', 'codeSetupForm', 'passForm'].includes(id)) return;
  e.preventDefault();
  if (id !== 'authForm') {
    const v = new FormData(e.target), code = String(v.get('code') || '').replace(/\s/g, '');
    const out = e.target.querySelector('p[id$=Msg]'), btn = e.target.querySelector('[type=submit]');
    out.textContent = '…'; btn.disabled = true;
    try {
      if (id === 'codeForm') {
        const error = await verifyCode(code); if (error) throw error;
        needCode = false; document.getElementById('main').innerHTML = ''; await boot();
      } else if (id === 'codeSetupForm') {
        const { error } = await sb.auth.mfa.challengeAndVerify({ factorId: sec.setup.id, code }); if (error) throw error;
        sec.setup = null; await loadCodes(); render(); toast('Codes are on. Other devices will need to sign in again.');
        await sb.auth.signOut({ scope: 'others' });
      } else {
        const password = v.get('password'), bad = await newPasswordProblem(password); if (bad) throw new Error(bad);
        const { error } = await sb.auth.updateUser({ password }); if (error) throw error;
        needPassword = false; document.getElementById('main').innerHTML = ''; render(); toast('Password changed. Other devices will need to sign in again.');
        await sb.auth.signOut({ scope: 'others' });
      }
    } catch (x) { out.textContent = x.message; btn.disabled = false; }
    return;
  }
  const f = new FormData(e.target), email = f.get('email').trim(), password = f.get('password');
  const msg = document.getElementById('authMsg');
  msg.textContent = '…';
  if (ui.auth === 'signup') { const bad = await newPasswordProblem(password); if (bad) { msg.textContent = bad; return; } }
  let cap; try { cap = takeCaptcha(); } catch (x) { msg.textContent = x.message; return; }
  if (ui.auth === 'signup') {
    const { data, error } = await sb.auth.signUp({ email, password, options: { emailRedirectTo: location.origin + location.pathname, ...cap } });
    msg.textContent = error ? error.message : data.session ? '' : 'Check your email and tap the confirmation link, then come back and sign in.';
  } else {
    const { error } = await sb.auth.signInWithPassword({ email, password, options: cap });
    msg.textContent = error ? (error.message === 'Email not confirmed' ? 'Please tap the confirmation link in your email first.' : error.message) : '';
  }
});
document.addEventListener('change', async e => {
  if (e.target.dataset?.season) {
    const key = e.target.dataset.season; ui.noSeason ||= new Set();
    const b = bookingsNow().find(x => bkKey(x) === key);
    if (b) { if (e.target.checked) ui.noSeason.delete(bkKey(b)); else ui.noSeason.add(bkKey(b)); }
    render(); openBooking(key); return;
  }
  if (e.target.id === 'soloBox') {
    const p = document.getElementById('partnerName'); if (p) p.disabled = e.target.checked;
    if (isOwner()) { L.solo = e.target.checked; saveLocal(); toast(L.solo ? 'Texts from this phone will say you are on your own.' : `Texts will mention ${partnerName()} again.`); }
    return;
  }
  if (e.target.dataset?.gnphotos) {
    const id = idOf(e.target.dataset.gnphotos), x = S.guestNotes.find(y => y.id === id), files = [...e.target.files];
    if (!files.length) return;
    toast('Uploading photos…');
    const r = await put({ table: 'rihct_guest_notes', op: 'photos', id, prefix: 'notes/' }, files);
    if (r.error) return toast('Could not upload: ' + (r.error.message || r.error));
    if (r.data?.photos) x.photos = r.data.photos; else x.pendingPhotos = (x.pendingPhotos || 0) + files.length;
    saveCache(); render(); toast('Photos added.');
    return;
  }
  if (e.target.dataset?.blphotos) {
    const id = idOf(e.target.dataset.blphotos), x = S.blacklist.find(y => y.id === id), files = [...e.target.files];
    if (!files.length) return;
    toast('Uploading photos…');
    const r = await put({ table: 'rihct_blacklist', op: 'photos', id, prefix: '' }, files);
    if (r.error) return toast('Could not upload: ' + (r.error.message || r.error));
    if (r.data?.photos) x.photos = r.data.photos; else x.pendingPhotos = (x.pendingPhotos || 0) + files.length;
    saveCache(); render(); toast('Photos added.');
    return;
  }
  if (e.target.dataset?.fixdone) return tickFix(e.target);
  if (e.target.id === 'cxPeriod') { ui.cxPeriod = e.target.value; render(); return; }
  if (e.target.id === 'cxHide') { ui.cxHide = e.target.checked; return; }
  if (e.target.id === 'fxPhotos') { const n = e.target.files.length; document.getElementById('fxPhotoLbl').textContent = n ? `${n} photo${n > 1 ? 's' : ''} added ✓` : 'Add photos'; return; }
  if (!e.target.matches('[data-tick]')) return;
  const id = e.target.dataset.tick, on = e.target.checked;
  e.target.closest('.task').classList.toggle('done', on);
  const at = on ? new Date().toISOString() : null;
  if (on) S.ticks[id] = at; else delete S.ticks[id];
  saveCache();
  L.pendingTicks = { ...(L.pendingTicks || {}), [id]: at }; saveLocal();
  try { if (session?.offline) throw new Error('offline'); await withTimeout(flushTicks(), 10000); }
  catch { online = false; toast("No signal. Saved on this phone, and it'll sync when you're back in range."); renderNav(); }
});
document.addEventListener('input', e => { if (e.target.id === 'chgSearch') chgSearch(e.target.value); });
document.getElementById('uploadBtn').addEventListener('click', () => document.getElementById('file').click());
document.getElementById('tidefile').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) uploadTides(f); });
document.getElementById('file').addEventListener('change', e => { const f = [...e.target.files]; e.target.value = ''; if (f.length) importFiles(f); });
document.addEventListener('dragover', e => { e.preventDefault(); document.getElementById('drop')?.classList.add('over'); });
document.addEventListener('dragleave', () => document.getElementById('drop')?.classList.remove('over'));
document.addEventListener('drop', e => { e.preventDefault(); document.getElementById('drop')?.classList.remove('over'); const f = [...(e.dataTransfer?.files || [])]; if (f.length) importFiles(f); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') { closeModal(); closeDoc(); } });
let lastW = window.innerWidth;
window.addEventListener('resize', () => { if ((lastW >= 820) !== (window.innerWidth >= 820) && !ui.calMode && ui.tab === 'calendar') render(); lastW = window.innerWidth; });
let sx = null, sy = null;
document.addEventListener('touchstart', e => { if (ui.tab !== 'calendar') return; sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
document.addEventListener('touchend', e => {
  if (sx == null) return;
  const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy; sx = null;
  if (Math.abs(dx) < 60 || Math.abs(dy) > Math.abs(dx)) return;
  const dir = dx < 0 ? 1 : -1;
  if (calMode() === 'week') ui.weekAnchor = addDays(ui.weekAnchor || mondayOf(todayStr()), 7 * dir);
  else { const a = toD(ui.monthAnchor || todayStr().slice(0, 7) + '-01'); a.setUTCMonth(a.getUTCMonth() + dir); ui.monthAnchor = fromD(a); }
  render();
}, { passive: true });
// coming back to the app: refresh
document.addEventListener('visibilitychange', () => { if (!document.hidden && member) queueReload(); });

if (location.hash === '#changes') ui.tab = 'changes';
// open straight to the saved copy if this phone was signed in last time (no sign-in flash while we check)
try {
  const stored = JSON.parse(localStorage.getItem('sb-vszmctacjjcuzxhnylof-auth-token') || 'null');
  if (stored?.user || L.user) { session = stored?.user ? stored : offlineSession(); online = true; if (Object.keys(S.snapshots || {}).length) member = true; }
} catch {}
render();
start();
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
