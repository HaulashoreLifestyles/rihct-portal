# RIHCT Portal

Bach bookings calendar and to-do list for Bach 52, 78 and 114, built from Holiday Houses data.

- `index.html`, `app.js`: the app (installable on phones, works offline).
- `logic.js`: booking rules shared by the app and the daily check (to-dos, turnovers, change detection).
- `security.js`: sign-in protection (CAPTCHA, leaked-password check).
- `supabase/migrations`: database changes, applied by hand. Apply these before deploying a function that depends on them.
- `supabase/functions/rihct-ical-sync`: the 6 am calendar check (deploy with a copy of `logic.js` beside it).

Guest data, phone numbers and the calendar links live only in the Supabase database, behind sign-in and row level security. Nothing private is stored in this repository.
