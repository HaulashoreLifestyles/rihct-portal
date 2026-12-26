// Turns detected booking changes into rows for the cancellations record (rihct_cancellations).
// Shared by the app (CSV uploads) and the daily calendar check, so both record them the same way.
const norm = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
const p2 = n => String(n).padStart(2, '0');
// Holiday Houses "Enquiry Date" is d/m/yyyy, which is when the booking was made
export function enquiryDate(s) {
  const m = String(s || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return m ? `${m[3]}-${p2(m[2])}-${p2(m[1])}` : null;
}
/** changes: from applySnapshot; before: that bach's bookings before the change; today: NZ date; lastCheck: date of the previous check */
export function cancellationRows(changes, before, today, lastCheck, source) {
  const out = [];
  for (const c of changes) {
    if (c.type !== 'cancelled' && c.type !== 'moved') continue;
    const start = c.type === 'moved' && c.was ? c.was.start : c.start;
    const b = before.find(x => x.start === start && norm(x.name) === norm(c.name)) || {};
    const end = c.type === 'moved' && c.was ? c.was.end : c.end;
    const guests = b.adults == null && b.children == null ? null : (b.adults || 0) + (b.children || 0);
    out.push({
      bach: c.bach, kind: c.type, name: String(c.name || '').trim(), start_date: start, end_date: end,
      nights: Math.round((Date.parse(end) - Date.parse(start)) / 86400000), guests, booked_on: enquiryDate(b.enquiry),
      cancelled_from: lastCheck && lastCheck < today ? lastCheck : today, cancelled_on: today,
      moved_to: c.type === 'moved' ? c.start : null, source,
    });
  }
  return out;
}
