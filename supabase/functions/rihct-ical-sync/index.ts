// RIHCT daily calendar check.
// Reads each bach's Holiday Houses calendar link, compares it with the last copy,
// saves the new copy and writes any new / cancelled / moved bookings to rihct_changes.
// Called by pg_cron every hour from 17:00 to 21:00 UTC; runs only at the check hour in NZ (rihct_settings.check_hour, default 8),
// and by the app's "Check now" button.
// It also keeps the Auckland tide table topped up from LINZ (reason "tides", or automatically in the daily run).
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";
import { parseICS, applySnapshot, combineBach, nzHour, todayStr, addDays } from "./logic.js";
import { parseTideCSV, tideUrl } from "./tides.js";
import { cancellationRows } from "./cancels.js";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

// assurance level from a token getUser() has already checked: aal2 = signed in with an authenticator code
function aalOf(token: string) {
  try { return JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).aal; } catch { return null; }
}

async function loadTides(db: any, years: number[]) {
  const out: any[] = [];
  for (const y of years) {
    try {
      const res = await fetch(tideUrl(y), { headers: { "User-Agent": "RIHCT-tides/1.0" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const rows = parseTideCSV(await res.text()).filter((r: any) => r.day.startsWith(String(y)));
      if (!rows.length) throw new Error("no tide rows found in the file");
      for (let i = 0; i < rows.length; i += 500) {
        const { error } = await db.from("rihct_tides").upsert(rows.slice(i, i + 500).map((r: any) => ({ day: r.day, seq: r.seq, t: r.t, h: r.h, kind: r.kind })));
        if (error) throw new Error(error.message);
      }
      out.push({ year: y, ok: true, tides: rows.length, first: rows[0], last: rows.at(-1) });
    } catch (e) {
      out.push({ year: y, ok: false, error: (e as Error).message });
    }
  }
  return out;
}
async function tidesNeeded(db: any) {
  const { data } = await db.from("rihct_tides").select("day").order("day", { ascending: false }).limit(1);
  const last = data?.[0]?.day;
  return !last || last < addDays(todayStr(), 60);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const body = await req.json().catch(() => ({}));
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  if (body.reason === "cron") {
    // the function is open to the internet, so the timer proves itself with a key only the database holds
    const { data: ck } = await db.from("rihct_secrets").select("value").eq("key", "cron_key").maybeSingle();
    if (!ck?.value || req.headers.get("x-cron-key") !== ck.value) return json({ error: "Not allowed." }, 401);
    const { data: recent } = await db.from("rihct_feeds").select("last_checked").order("last_checked", { ascending: false, nullsFirst: false }).limit(1);
    const last = recent?.[0]?.last_checked;
    const { data: hs } = await db.from("rihct_settings").select("value").eq("key", "check_hour").maybeSingle();
    const hour = Number(hs?.value ?? 8);
    if (last && nzHour() !== hour) return json({ skipped: `not ${hour}:00 in NZ` });
    if (last && Date.now() - new Date(last).getTime() < 600_000) return json({ skipped: "already checked" });
  } else {
    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u } = await db.auth.getUser(token);
    if (!u?.user) return json({ error: "Please sign in." }, 401);
    // this function bypasses the database's own rules, so repeat the "code needed" one here
    if (u.user.factors?.some((f: any) => f.status === "verified") && aalOf(token) !== "aal2") return json({ error: "Please enter your sign-in code first." }, 403);
    const { data: m } = await db.from("rihct_members").select("user_id,role").eq("user_id", u.user.id).maybeSingle();
    if (!m) return json({ error: "Your account hasn't been given access yet." }, 403);
    const { data: recent } = await db.from("rihct_feeds").select("last_checked").order("last_checked", { ascending: false, nullsFirst: false }).limit(1);
    const last = recent?.[0]?.last_checked;
    if (body.reason === "test-push") {
      const sent = await sendAlerts(db, "Test alert", "Alerts are working on this phone. You'll hear from the 8 am check when a booking changes.", u.user.id);
      return json({ sent });
    }
    if (m.role !== "owner") return json({ error: "Only Quincy's account can do this." }, 403);
    if (body.reason === "tides") {
      const y = Number(todayStr().slice(0, 4));
      return json({ tides: await loadTides(db, [y, y + 1]) });
    }
    if (last && Date.now() - new Date(last).getTime() < 120_000) return json({ skipped: "checked in the last 2 minutes", results: [] });
  }

  const { data: feeds, error: fe } = await db.from("rihct_feeds").select("bach,url");
  if (fe) return json({ error: fe.message }, 500);
  const { data: rows } = await db.from("rihct_snapshots").select("bach,kind,at,bookings,coverage");
  let snaps: Record<string, Record<string, unknown>> = {};
  for (const r of rows || []) (snaps[r.bach] ||= {})[r.kind] = { at: r.at, bookings: r.bookings, coverage: r.coverage };

  const results = [];
  for (const f of feeds || []) {
    const at = new Date().toISOString();
    try {
      const res = await fetch(f.url, { headers: { "User-Agent": "RIHCT-calendar-check/1.0" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const parsed = parseICS(await res.text());
      const before = combineBach(f.bach, snaps), prevAt = (snaps[f.bach] as any)?.ics?.at;
      const r = applySnapshot(snaps, f.bach, "ics", parsed.bookings, at);
      snaps = r.snaps;
      const { error: se } = await db.from("rihct_snapshots").upsert({ bach: f.bach, kind: "ics", at, bookings: r.snap.bookings, coverage: r.snap.coverage });
      if (se) throw new Error(se.message);
      // stays that have started are kept in a "past" copy so they stay on the calendar
      if (r.past) { const { error: pe } = await db.from("rihct_snapshots").upsert({ bach: f.bach, kind: "past", at, bookings: r.past.bookings, coverage: null }); if (pe) throw new Error(pe.message); }
      if (r.changes.length) {
        const { error: ce } = await db.from("rihct_changes").insert(r.changes.map((c: any) => ({
          at: c.at, bach: c.bach, type: c.type, name: c.name, start_date: c.start, end_date: c.end,
          nights: c.nights, was: c.was ?? null, detail: c.detail ?? null, source: "ics",
        })));
        if (ce) throw new Error(ce.message);
        // keep a permanent record of cancellations and date changes, with when the booking was made
        const cx = cancellationRows(r.changes, before, todayStr(), prevAt ? todayStr(new Date(prevAt)) : null, "daily");
        if (cx.length) await db.from("rihct_cancellations").upsert(cx, { onConflict: "bach,name,start_date,kind", ignoreDuplicates: true });
      }
      await db.from("rihct_feeds").update({ last_checked: at, last_status: `ok: ${parsed.bookings.length} entries, ${r.changes.length} changes` }).eq("bach", f.bach);
      results.push({ bach: f.bach, ok: true, entries: parsed.bookings.length, changes: r.changes });
    } catch (e) {
      await db.from("rihct_feeds").update({ last_checked: at, last_status: `error: ${(e as Error).message}` }).eq("bach", f.bach);
      results.push({ bach: f.bach, ok: false, error: (e as Error).message });
    }
  }
  const soon = addDays(todayStr(), 30);
  const all = results.flatMap((r: any) => r.changes || []);
  const near = all.filter((c: any) => c.start <= soon || (c.was && c.was.start <= soon));
  let sent = 0;
  // fix-it jobs marked "before next check-in" that are still open on a bach's check-in day (daily run only)
  let fixLines: string[] = [];
  if (body.reason === "cron") {
    const today = todayStr();
    const { data: fx } = await db.from("rihct_fixit").select("bach,what,bring").is("done_at", null).eq("urgent", true);
    fixLines = (fx || []).filter((x: any) => combineBach(x.bach, snaps).some((b: any) => !b.blocked && b.start === today))
      .map((x: any) => `🛠 Bach ${x.bach}, check-in today: ${x.what}${x.bring ? ` (bring ${x.bring})` : ""}`);
  }
  if (near.length || fixLines.length) {
    const label: Record<string, string> = { new: "New", cancelled: "Cancelled", moved: "Moved", updated: "Updated" };
    const fmt = (d: string) => new Date(d + "T00:00:00Z").toLocaleDateString("en-NZ", { day: "numeric", month: "short", timeZone: "UTC" });
    // flag guests on the blacklist or with a guest note (matched by name; the calendar has no phone or email)
    const { data: bl } = await db.from("rihct_blacklist").select("name");
    const norm = (n: string) => String(n || "").toLowerCase().replace(/[^a-z ]/g, "").replace(/\s+/g, " ").trim();
    const black = new Set((bl || []).map((x: any) => norm(x.name)));
    const { data: gn } = await db.from("rihct_guest_notes").select("name");
    const noted = new Set((gn || []).map((x: any) => norm(x.name)));
    near.sort((a: any, b: any) => Number(black.has(norm(b.name)) && b.type === "new") - Number(black.has(norm(a.name)) && a.type === "new"));
    const lines = [...fixLines.slice(0, 3)];
    if (near.length) lines.push(...near.slice(0, 4).map((c: any) => `${black.has(norm(c.name)) && c.type !== "cancelled" ? "⚠️ BLACKLISTED " : noted.has(norm(c.name)) && c.type !== "cancelled" ? "🔔 " : ""}${label[c.type]}: Bach ${c.bach}, ${c.name}, ${fmt(c.start)}`));
    if (near.length > 4) lines.push(`+${near.length - 4} more`);
    const title = !near.length ? "Fix before check-in today" : near.length === 1 ? "1 booking change" : `${near.length} booking changes`;
    sent = await sendAlerts(db, title, lines.join("\n"));
  }
  // keep at least two months of tides ahead (loads this year and next from LINZ when running low)
  let tides;
  if (body.reason === "cron" && await tidesNeeded(db)) {
    const y = Number(todayStr().slice(0, 4));
    tides = await loadTides(db, [y, y + 1]);
  }
  return json({ results, alerts: sent, tides });
});

async function recipients(db: any): Promise<Set<string>> {
  const today = todayStr();
  const { data: ms } = await db.from("rihct_members").select("user_id,role");
  const { data: cv } = await db.from("rihct_cover").select("user_id,start_date,end_date");
  const ok = new Set<string>();
  for (const m of ms || []) {
    if (m.role === "owner") ok.add(m.user_id);
    else if ((cv || []).some((c: any) => c.user_id === m.user_id && addDays(c.start_date, -1) <= today && today <= c.end_date)) ok.add(m.user_id);
  }
  return ok;
}

async function sendAlerts(db: any, title: string, body: string, onlyUser?: string) {
  const { data: keys } = await db.from("rihct_secrets").select("key,value").in("key", ["vapid_public", "vapid_private"]);
  const k = Object.fromEntries((keys || []).map((x: any) => [x.key, x.value]));
  if (!k.vapid_public || !k.vapid_private) return 0;
  webpush.setVapidDetails("https://haulashorelifestyles.github.io/rihct-portal/", k.vapid_public, k.vapid_private);
  const { data: subs } = await db.from("rihct_push_subs").select("endpoint,subscription,user_id");
  const allowed = onlyUser ? new Set([onlyUser]) : await recipients(db);
  let sent = 0;
  for (const s of subs || []) {
    if (!allowed.has(s.user_id)) continue;
    try {
      await webpush.sendNotification(s.subscription, JSON.stringify({ title, body, url: "./#changes" }), { TTL: 86400 });
      sent++;
    } catch (e: any) {
      if (e?.statusCode === 404 || e?.statusCode === 410) await db.from("rihct_push_subs").delete().eq("endpoint", s.endpoint);
    }
  }
  return sent;
}
