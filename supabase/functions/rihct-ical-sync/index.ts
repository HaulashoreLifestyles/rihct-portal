// RIHCT daily calendar check.
// Reads each bach's Holiday Houses calendar link, compares it with the last copy,
// saves the new copy and writes any new / cancelled / moved bookings to rihct_changes.
// Called by pg_cron every hour from 17:00 to 21:00 UTC; runs only at the check hour in NZ (rihct_settings.check_hour, default 8),
// and by the app's "Check now" button.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";
import { parseICS, applySnapshot, nzHour, todayStr, addDays } from "./logic.js";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const body = await req.json().catch(() => ({}));
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  if (body.reason === "cron") {
    const { data: recent } = await db.from("rihct_feeds").select("last_checked").order("last_checked", { ascending: false, nullsFirst: false }).limit(1);
    const last = recent?.[0]?.last_checked;
    // first ever run goes straight through; after that once a day at the check hour (NZ time, default 8 am)
    const { data: hs } = await db.from("rihct_settings").select("value").eq("key", "check_hour").maybeSingle();
    const hour = Number(hs?.value ?? 8);
    if (last && nzHour() !== hour) return json({ skipped: `not ${hour}:00 in NZ` });
    if (last && Date.now() - new Date(last).getTime() < 600_000) return json({ skipped: "already checked" });
  } else {
    // "Check now" from the app: only signed-in members, at most every 2 minutes
    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u } = await db.auth.getUser(token);
    if (!u?.user) return json({ error: "Please sign in." }, 401);
    const { data: m } = await db.from("rihct_members").select("user_id").eq("user_id", u.user.id).maybeSingle();
    if (!m) return json({ error: "Your account hasn't been given access yet." }, 403);
    const { data: recent } = await db.from("rihct_feeds").select("last_checked").order("last_checked", { ascending: false, nullsFirst: false }).limit(1);
    const last = recent?.[0]?.last_checked;
    if (body.reason === "test-push") {
      const sent = await sendAlerts(db, "Test alert", "Alerts are working on this phone. You'll hear from the 8 am check when a booking changes.");
      return json({ sent });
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
      const r = applySnapshot(snaps, f.bach, "ics", parsed.bookings, at);
      snaps = r.snaps;
      const { error: se } = await db.from("rihct_snapshots").upsert({ bach: f.bach, kind: "ics", at, bookings: r.snap.bookings, coverage: r.snap.coverage });
      if (se) throw new Error(se.message);
      if (r.changes.length) {
        const { error: ce } = await db.from("rihct_changes").insert(r.changes.map((c: any) => ({
          at: c.at, bach: c.bach, type: c.type, name: c.name, start_date: c.start, end_date: c.end,
          nights: c.nights, was: c.was ?? null, detail: c.detail ?? null, source: "ics",
        })));
        if (ce) throw new Error(ce.message);
      }
      await db.from("rihct_feeds").update({ last_checked: at, last_status: `ok: ${parsed.bookings.length} entries, ${r.changes.length} changes` }).eq("bach", f.bach);
      results.push({ bach: f.bach, ok: true, entries: parsed.bookings.length, changes: r.changes });
    } catch (e) {
      await db.from("rihct_feeds").update({ last_checked: at, last_status: `error: ${(e as Error).message}` }).eq("bach", f.bach);
      results.push({ bach: f.bach, ok: false, error: (e as Error).message });
    }
  }
  // Alert both phones about changes in the next 30 days
  const soon = addDays(todayStr(), 30);
  const all = results.flatMap((r: any) => r.changes || []);
  const near = all.filter((c: any) => c.start <= soon || (c.was && c.was.start <= soon));
  let sent = 0;
  if (near.length) {
    const label: Record<string, string> = { new: "New", cancelled: "Cancelled", moved: "Moved", updated: "Updated" };
    const fmt = (d: string) => new Date(d + "T00:00:00Z").toLocaleDateString("en-NZ", { day: "numeric", month: "short", timeZone: "UTC" });
    const lines = near.slice(0, 4).map((c: any) => `${label[c.type]}: Bach ${c.bach}, ${c.name}, ${fmt(c.start)}`);
    if (near.length > 4) lines.push(`+${near.length - 4} more`);
    const title = near.length === 1 ? "1 booking change" : `${near.length} booking changes`;
    sent = await sendAlerts(db, title, lines.join("\n"));
  }
  return json({ results, alerts: sent });
});

async function sendAlerts(db: any, title: string, body: string) {
  const { data: keys } = await db.from("rihct_secrets").select("key,value").in("key", ["vapid_public", "vapid_private"]);
  const k = Object.fromEntries((keys || []).map((x: any) => [x.key, x.value]));
  if (!k.vapid_public || !k.vapid_private) return 0;
  webpush.setVapidDetails("https://haulashorelifestyles.github.io/rihct-portal/", k.vapid_public, k.vapid_private);
  const { data: subs } = await db.from("rihct_push_subs").select("endpoint,subscription");
  let sent = 0;
  for (const s of subs || []) {
    try {
      await webpush.sendNotification(s.subscription, JSON.stringify({ title, body, url: "./#changes" }), { TTL: 86400 });
      sent++;
    } catch (e: any) {
      if (e?.statusCode === 404 || e?.statusCode === 410) await db.from("rihct_push_subs").delete().eq("endpoint", s.endpoint);
    }
  }
  return sent;
}
