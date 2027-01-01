-- Security hardening. Apply BEFORE deploying the matching rihct-ical-sync function.
-- Safe to run more than once.

-- 1. Accounts with an authenticator app must have entered a code (aal2) before they see or change anything.
--    Accounts without one carry on as before.
create or replace function public.rihct_mfa_ok() returns boolean language sql stable security definer set search_path to ''
as $$ select coalesce((select auth.jwt()) ->> 'aal', 'aal1') = 'aal2'
      or not exists (select 1 from auth.mfa_factors f where f.user_id = (select auth.uid()) and f.status = 'verified') $$;

create or replace function public.rihct_is_owner() returns boolean language sql stable security definer set search_path to ''
as $$ select public.rihct_mfa_ok() and exists (select 1 from public.rihct_members m where m.user_id = (select auth.uid()) and m.role = 'owner') $$;
create or replace function public.rihct_is_member() returns boolean language sql stable security definer set search_path to ''
as $$ select public.rihct_mfa_ok() and exists (select 1 from public.rihct_members m where m.user_id = (select auth.uid())) $$;
create or replace function public.rihct_cover_from() returns date language sql stable security definer set search_path to ''
as $$ select min(c.start_date) - 1 from public.rihct_cover c join public.rihct_members m on m.user_id = c.user_id
      where c.user_id = (select auth.uid()) and m.role = 'helper' and public.rihct_mfa_ok()
        and public.rihct_today() between c.start_date - 1 and c.end_date $$;

-- 2. Security Advisor: these helpers were callable without signing in.
revoke execute on function public.rihct_mfa_ok(), public.rihct_is_owner(), public.rihct_is_member(),
  public.rihct_cover_from(), public.rihct_can_view(), public.rihct_today() from public, anon;
grant execute on function public.rihct_is_owner(), public.rihct_is_member(),
  public.rihct_cover_from(), public.rihct_can_view(), public.rihct_today() to authenticated;
revoke execute on function public.rls_auto_enable() from public, anon, authenticated;
alter policy "members read past stays" on public.rihct_past_stays to authenticated;
alter policy "owners write past stays" on public.rihct_past_stays to authenticated;

-- 3. Someone added without a stated role should get the least access, not full access.
alter table public.rihct_members alter column role set default 'helper';

-- 4. An access request must carry the requester's own confirmed email, so nobody can pose as a helper.
alter policy "ask for access" on public.rihct_requests
  with check (user_id = (select auth.uid()) and lower(email) = lower((select auth.jwt()) ->> 'email'));

-- 5. The daily calendar check could be triggered by anyone, and its answer includes guest names.
--    The timer now sends a random key that only the database knows.
insert into public.rihct_secrets (key, value)
values ('cron_key', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
on conflict (key) do nothing;
select cron.schedule('rihct-ical-sync', '0 17-21 * * *', $cron$
  select net.http_post(
    url := 'https://vszmctacjjcuzxhnylof.supabase.co/functions/v1/rihct-ical-sync',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-cron-key', (select value from public.rihct_secrets where key = 'cron_key')),
    body := '{"reason":"cron"}'::jsonb,
    timeout_milliseconds := 60000)
$cron$);
