// Shared booking logic for the RIHCT Portal.
// Used by the app (browser) and by the daily calendar check (Supabase Edge Function),
// so both always agree on what a booking, a change and a to-do are.

export const BACHES = ['78', '114', '52'];
export const TZ = 'Pacific/Auckland';
export const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

/* ---------- dates: 'YYYY-MM-DD' strings, maths in UTC ---------- */
export const pad = n => String(n).padStart(2, '0');
export const toD = s => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
export const fromD = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
export const addDays = (s, n) => { const d = toD(s); d.setUTCDate(d.getUTCDate() + n); return fromD(d); };
export const diffDays = (a, b) => Math.round((toD(b) - toD(a)) / 86400000);
export const dow = s => toD(s).getUTCDay();
export const mondayOf = s => addDays(s, -((dow(s) + 6) % 7));
/** Today's date in New Zealand, whatever the device or server clock zone. */
export function todayStr(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(now).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}
export function nzHour(now = new Date()) {
  return +new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(now);
}
export function parseCsvDate(s) { // "30 Nov 2026"
  const m = String(s || '').trim().match(/^(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{4})$/);
  if (!m) return null;
  const mi = MONTHS.findIndex(x => x.toLowerCase() === m[2].toLowerCase());
  return mi < 0 ? null : `${m[3]}-${pad(mi + 1)}-${pad(+m[1])}`;
}

/* ---------- text ---------- */
export const normName = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
export function cleanPhone(raw) {
  const m = String(raw || '').match(/\+?\d[\d\s\-().]{6,}\d/);
  return m ? m[0].replace(/[^\d+]/g, '') : '';
}
export const guestsOf = b => (b.adults == null && b.children == null) ? null : (b.adults || 0) + (b.children || 0);
export const bkKey = b => `${b.bach}|${b.start}|${normName(b.name)}`;

/* ---------- CSV ---------- */
export function parseCSV(text) {
  text = text.replace(/^﻿/, '');
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; }
      else f += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(f); rows.push(row); row = []; f = '';
    } else f += c;
  }
  if (f !== '' || row.length) { row.push(f); rows.push(row); }
  return rows.filter(r => r.some(x => x.trim() !== ''));
}
export function bookingsFromCSV(text) {
  const rows = parseCSV(text);
  if (!rows.length) throw new Error('The file is empty.');
  const H = rows[0].map(h => h.trim().toLowerCase());
  const col = n => H.indexOf(n);
  for (const n of ['house name', 'renter', 'first night', 'nights'])
    if (col(n) < 0) throw new Error(`This doesn't look like a Holiday Houses bookings CSV (no "${n}" column).`);
  const out = []; let bach = null;
  for (const r of rows.slice(1)) {
    const g = n => (col(n) >= 0 ? (r[col(n)] || '') : '').trim();
    const hm = g('house name').match(/bach\s*(\d+)/i);
    if (hm) bach = bach || hm[1];
    const start = parseCsvDate(g('first night'));
    const nights = parseInt(g('nights'), 10);
    if (!start || !nights) continue;
    const num = v => v === '' ? null : (parseInt(v, 10) || 0);
    out.push(mkBooking({
      name: g('renter'), start, nights,
      phone: cleanPhone(g('phone')), phoneRaw: g('phone'), email: g('email'),
      adults: num(g('adults')), children: num(g('children')),
      enquiry: g('enquiry date'), notes: g('notes'), houseId: g('house id'), houseName: g('house name'),
    }, 'csv'));
  }
  if (!bach) throw new Error('Could not tell which bach this CSV is for.');
  return { bach, bookings: out };
}

/* ---------- iCal ---------- */
export function parseICS(text) {
  const lines = text.replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '').split(/\r?\n/);
  const unesc = v => v.replace(/\\n/gi, '\n').replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\\\/g, '\\');
  let prodid = '', ev = null; const evs = [];
  for (const l of lines) {
    if (l.startsWith('PRODID')) prodid = l.slice(l.indexOf(':') + 1);
    if (l === 'BEGIN:VEVENT') ev = {};
    else if (l === 'END:VEVENT') { if (ev) evs.push(ev); ev = null; }
    else if (ev) {
      const m = l.match(/^([A-Z-]+)(;[^:]*)?:(.*)$/);
      if (m && !(m[1] in ev)) ev[m[1]] = unesc(m[3]);
    }
  }
  if (!/BEGIN:VCALENDAR/.test(text)) throw new Error('Not a calendar file.');
  const icsDate = v => { const m = String(v || '').match(/^(\d{4})(\d{2})(\d{2})/); return m ? `${m[1]}-${m[2]}-${m[3]}` : null; };
  const bookings = [];
  for (const e of evs) {
    const start = icsDate(e.DTSTART), end = icsDate(e.DTEND);
    if (!start || !end) continue;
    if (String(e.STATUS || '').toUpperCase() === 'CANCELLED') continue;
    const desc = (e.DESCRIPTION || '').trim(), summ = (e.SUMMARY || '').trim();
    bookings.push(mkBooking({ name: desc, start, nights: Math.max(1, diffDays(start, end)), notes: summ === 'Not available' ? '' : summ, uid: e.UID }, 'ics'));
  }
  const um = prodid.match(/\(([0-9a-f-]{36})\)/i);
  return { feedId: um ? um[1] : prodid, bookings };
}

export function mkBooking(b, source) {
  b.end = addDays(b.start, b.nights);
  const nm = normName(b.name);
  // "Empty night" = dates the booking coordinator has deliberately blocked out: shown as Blocked, no to-dos
  const emptyNight = /^empty night/.test(nm) || (!nm && /^\s*empty night/i.test(b.notes || ''));
  if (emptyNight) { b.name = ''; b.notes = b.notes || 'Empty night'; }
  if (coordinatorBlock(b)) { b.notes = b.notes || b.name; b.name = ''; }
  b.hidden = false;
  b.blocked = !normName(b.name);
  b.source = source;
  return b;
}
// The booking coordinator closes dates (e.g. "Blocked 1 year out", or a long note about a trust holiday).
// The calendar puts that text where a guest's name goes, so treat it as blocked, not as a guest.
export function coordinatorBlock(b) {
  const n = String(b.name || '').trim();
  if (!n) return false;
  return /^block/i.test(n) || /\n/.test(n) || n.length > 60 || (b.nights || 0) >= 28;
}

/* ---------- combine the CSV and calendar copies of one bach ---------- */
export function coverage(list) {
  if (!list.length) return null;
  let lo = list[0].start, hi = list[0].start;
  for (const b of list) { if (b.start < lo) lo = b.start; if (b.start > hi) hi = b.start; }
  return [lo, hi];
}
const sameGuest = (a, b) => normName(a.name) === normName(b.name) || !a.name || !b.name;
const FILL = ['phone', 'phoneRaw', 'email', 'adults', 'children', 'enquiry', 'houseId', 'houseName'];

/** snaps = { [bach]: { csv?: {at, bookings, coverage}, ics?: {...} } } */
export function combineBach(bach, snaps) {
  const s = snaps[bach]; if (!s) return [];
  const have = ['csv', 'ics'].filter(k => s[k]);
  // stays that have already started are kept in a "past" copy, because new CSVs and the calendar drop them
  const addPast = out => {
    const P = s.past?.bookings; if (!P?.length) return out;
    const keys = new Set(out.map(pastKey)), starts = new Set(out.map(b => b.start));
    const byKey = new Map(out.map(b => [pastKey(b), b]));
    for (const b of P) {
      const x = byKey.get(pastKey(b));
      if (x) { for (const k of FILL) if ((x[k] == null || x[k] === '') && b[k] != null && b[k] !== '') x[k] = b[k]; }
      else if (!starts.has(b.start)) out.push({ ...b, bach });
    }
    return out;
  };
  if (!have.length) return addPast([]);
  // copies saved before Dec 2026 marked coordinator blocks as hidden: show them as blocked
  const fix = b => b.hidden ? { ...b, hidden: false, blocked: true } : !b.blocked && coordinatorBlock(b) ? { ...b, notes: b.notes || b.name, name: '', blocked: true } : b;
  if (have.length === 1) return addPast(s[have[0]].bookings.map(b => ({ ...fix(b), bach })));
  // the newer copy decides which bookings exist; the other fills in details
  const [pk, sk] = s.ics.at >= s.csv.at ? ['ics', 'csv'] : ['csv', 'ics'];
  const P = s[pk], Q = s[sk];
  const cov = P.coverage || coverage(P.bookings);
  const out = P.bookings.map(b0 => {
    const b = fix(b0);
    const m0 = Q.bookings.find(x => x.start === b.start && sameGuest(fix(x), b)), m = m0 && fix(m0);
    const r = { ...b, bach };
    if (m) {
      for (const k of FILL) if (r[k] == null || r[k] === '') r[k] = m[k];
      if (!r.notes && m.notes) r.notes = m.notes;
      if (!r.name && m.name) { r.name = m.name; r.blocked = false; }
    }
    return r;
  });
  // keep the other copy's bookings outside the newer copy's date range (e.g. past stays from a CSV)
  if (cov) for (const b of Q.bookings) if (b.start < cov[0] || b.start > cov[1]) out.push({ ...fix(b), bach });
  return addPast(out);
}
const pastKey = b => `${b.start}|${normName(b.name)}`;
/** Every stay that has started by today is copied into the past copy, with its guest details, so later copies can't drop it.
 *  Returns the new list, or null if nothing changed. */
export function mergePast(oldPast, before, today) {
  const m = new Map((oldPast || []).map(b => [pastKey(b), { ...b }]));
  let changed = false;
  for (const b of before) {
    if (b.start >= today || b.hidden) continue;
    const k = pastKey(b), x = m.get(k);
    if (!x) { const { bach, ...r } = b; m.set(k, r); changed = true; continue; }
    for (const f of FILL) if ((x[f] == null || x[f] === '') && b[f] != null && b[f] !== '') { x[f] = b[f]; changed = true; }
  }
  return changed ? [...m.values()].sort((a, b) => a.start.localeCompare(b.start)) : null;
}
export function allBookings(snaps) {
  const out = [];
  for (const bach of Object.keys(snaps)) out.push(...combineBach(bach, snaps));
  return out.filter(b => !b.hidden)
    .sort((a, b) => a.start.localeCompare(b.start) || BACHES.indexOf(a.bach) - BACHES.indexOf(b.bach));
}

/* ---------- change detection ---------- */
export function bachCoverage(snaps, bach) {
  const s = snaps[bach]; if (!s) return null;
  let lo = null, hi = null;
  for (const k of ['csv', 'ics']) if (s[k]) {
    const c = s[k].coverage || coverage(s[k].bookings);
    if (c) { lo = !lo || c[0] < lo ? c[0] : lo; hi = !hi || c[1] > hi ? c[1] : hi; }
  }
  return lo ? [lo, hi] : null;
}
export function diffBach(bach, before, after, newCov, oldCov, source, at = new Date().toISOString()) {
  const today = todayStr();
  if (!oldCov || !newCov) return [];
  const lo = newCov[0] > oldCov[0] ? newCov[0] : oldCov[0];
  const hi = newCov[1] < oldCov[1] ? newCov[1] : oldCov[1];
  const inWin = b => b.start >= lo && b.start <= hi && b.end >= today;
  const real = l => l.filter(b => !b.hidden && !b.blocked);
  const A = real(before).filter(inWin), B = real(after).filter(inWin);
  const out = [];
  const base = b => ({ at, bach, source, name: b.name, start: b.start, end: b.end, nights: b.nights });
  for (const b of [...B]) { // same guest, same first night
    const i = A.findIndex(a => a.start === b.start && normName(a.name) === normName(b.name));
    if (i < 0) continue;
    const a = A[i]; A.splice(i, 1); B.splice(B.indexOf(b), 1);
    const det = [];
    if (a.nights !== b.nights) det.push(`nights ${a.nights} → ${b.nights}`);
    const ga = guestsOf(a), gb = guestsOf(b);
    if (ga != null && gb != null && ga !== gb) det.push(`guests ${ga} → ${gb}`);
    if (det.length) out.push({ ...base(b), type: 'updated', detail: det.join(', ') });
  }
  for (const b of [...B]) { // same guest, different dates
    const i = A.findIndex(a => normName(a.name) === normName(b.name));
    if (i < 0) continue;
    const a = A[i]; A.splice(i, 1); B.splice(B.indexOf(b), 1);
    out.push({ ...base(b), type: 'moved', was: { start: a.start, end: a.end } });
  }
  for (const b of B) out.push({ ...base(b), type: 'new' });
  for (const a of A) out.push({ ...base(a), type: 'cancelled' });
  return out;
}
/** Apply a new copy of one bach's bookings. Returns the new snapshot and the changes it caused. */
export function applySnapshot(snaps, bach, kind, bookings, at = new Date().toISOString()) {
  const before = combineBach(bach, snaps);
  const oldCov = bachCoverage(snaps, bach);
  const snap = { at, bookings, coverage: coverage(bookings) };
  let next = { ...snaps, [bach]: { ...(snaps[bach] || {}), [kind]: snap } };
  const pl = mergePast(snaps[bach]?.past?.bookings, before, todayStr());
  const past = pl && { at, bookings: pl, coverage: null };
  if (past) next = { ...next, [bach]: { ...next[bach], past } };
  const after = combineBach(bach, next);
  return { snaps: next, snap, past, changes: diffBach(bach, before, after, snap.coverage, oldCov, kind, at) };
}

/* ---------- to-do rules ---------- */
// check-in -> text the guest; check-out -> clean; out + in at the same bach -> turnover;
// two or more baches with a turnover on the same day -> one double turnover.
export function tasksFor(date, bookings) {
  const live = bookings.filter(b => !b.blocked && !b.hidden);
  const ins = live.filter(b => b.start === date), outs = live.filter(b => b.end === date);
  const tasks = [];
  // one text per guest: the same person checking in to several baches on the same day gets a single message
  const byGuest = new Map();
  for (const b of ins) { const k = normName(b.name) || b.uid || b.bach; (byGuest.get(k) || byGuest.set(k, []).get(k)).push(b); }
  for (const [k, list] of byGuest) {
    if (list.length === 1) { const b = list[0]; tasks.push({ id: `${date}|text|${b.bach}|${normName(b.name)}`, kind: 'text', bach: b.bach, b }); continue; }
    const baches = BACHES.filter(x => list.some(b => b.bach === x));
    const main = list.find(b => b.phone) || list[0];
    const b = { ...main, phone: main.phone || list.find(x => x.phone)?.phone, baches };
    tasks.push({ id: `${date}|text|${baches.join('+')}|${k}`, kind: 'text', bach: main.bach, b });
  }
  const turns = [], cleans = [];
  for (const bach of BACHES) {
    const o = outs.some(b => b.bach === bach), i = ins.some(b => b.bach === bach);
    if (o && i) turns.push(bach); else if (o) cleans.push(bach);
  }
  if (turns.length >= 2) tasks.push({ id: `${date}|dbl|${turns.join('+')}`, kind: 'dbl', baches: turns });
  else if (turns.length === 1) tasks.push({ id: `${date}|turn|${turns[0]}`, kind: 'turn', baches: turns });
  for (const bach of cleans) tasks.push({ id: `${date}|clean|${bach}`, kind: 'clean', baches: [bach] });
  return tasks;
}
