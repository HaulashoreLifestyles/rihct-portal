// Tide predictions for Auckland (Waitematā Harbour), from LINZ's yearly CSV tables.
// LINZ rows look like: 1,Fr,1,2027,02:04,2.9,08:15,0.7,14:24,3.0,20:38,0.7
// (day, weekday, month, year, then time/height pairs; times already in NZST/NZDT).
// The parser also accepts a date written as 2027-01-01 or 01/01/2027, so a re-saved spreadsheet still loads.
export const tideUrl = year => `https://static.charts.linz.govt.nz/tide-tables/maj-ports/csv/Auckland%20${year}.csv`;

const p2 = n => String(n).padStart(2, '0');
export function parseTideCSV(text) {
  const rows = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const f = raw.split(',').map(x => x.trim().replace(/^"|"$/g, ''));
    let day = null, rest = null;
    if (f.length >= 6 && /^\d{1,2}$/.test(f[0]) && /^[A-Za-z]{2,3}$/.test(f[1]) && /^\d{1,2}$/.test(f[2]) && /^\d{4}$/.test(f[3])) {
      day = `${f[3]}-${p2(f[2])}-${p2(f[0])}`; rest = f.slice(4);
    } else {
      const i = f.findIndex(x => /^\d{4}-\d{2}-\d{2}$/.test(x) || /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(x));
      if (i >= 0) {
        const d = f[i];
        day = d.includes('-') ? d : (([a, b, c]) => `${c}-${p2(b)}-${p2(a)}`)(d.split('/'));
        rest = f.slice(i + 1);
      }
    }
    if (!day) continue;
    for (let j = 0; j < rest.length - 1; j++) {
      const t = rest[j].match(/^(\d{1,2}):(\d{2})$/), h = rest[j + 1];
      if (t && /^-?\d+(\.\d+)?$/.test(h)) { rows.push({ day, t: `${p2(t[1])}:${t[2]}`, h: +h }); j++; }
    }
  }
  rows.sort((a, b) => (a.day + a.t < b.day + b.t ? -1 : 1));
  // high or low: higher than the tides either side is a high
  rows.forEach((r, i) => {
    const nb = [rows[i - 1], rows[i + 1]].filter(Boolean);
    r.kind = nb.length && nb.every(x => r.h > x.h) ? 'H' : nb.length && nb.every(x => r.h < x.h) ? 'L' : (r.h >= 1.8 ? 'H' : 'L');
  });
  let last = '', seq = 0;
  for (const r of rows) { seq = r.day === last ? seq + 1 : 0; last = r.day; r.seq = seq; }
  return rows;
}
