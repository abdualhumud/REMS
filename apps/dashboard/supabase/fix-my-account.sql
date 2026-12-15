-- ════════════════════════════════════════════════════════════════════
-- REMS — حسابي لا يعمل بعد قفل الفوترة  /  Account repair (run in Supabase SQL Editor)
-- ════════════════════════════════════════════════════════════════════
-- Why it broke: after the billing lock-down, customers can't write plan / onboarding_done /
-- subscription_* themselves, `units` INSERT needs an active subscription/trial, and leads are
-- admin-only. An account created BEFORE billing has subscription_status='none' until the
-- backfill ran. This script diagnoses and repairs YOUR account. The SQL Editor runs as
-- `postgres`, so it bypasses RLS and the column grants — that is intended for repair.
--
-- 1) Put your login email below (ONE place), 2) run STEP A and read the result,
-- 3) run STEP B (repair), 4) run STEP C to confirm. Safe to re-run.
-- ════════════════════════════════════════════════════════════════════

-- ── STEP A — diagnose ───────────────────────────────────────────────
select u.id, u.email, u.email_confirmed_at is not null as email_confirmed,
       p.id is not null           as has_profile,
       p.onboarding_done, p.plan, p.subscription_status, p.paid_until, p.trial_ends_at,
       exists (select 1 from public.admins a where a.user_id = u.id) as is_admin
from auth.users u
left join public.profiles p on p.id = u.id
where lower(u.email) = lower('PUT_YOUR_EMAIL_HERE');
-- Reading it:
--   no row                      → wrong email, or you never registered in THIS Supabase project
--   email_confirmed = false     → confirm the email (or run the optional line in STEP B)
--   has_profile = false         → STEP B creates it
--   subscription_status='none'  → this is the lock; STEP B fixes it
--   is_admin = false            → STEP B adds you (needed for leads / promo codes / payments)

-- ── STEP B — repair ─────────────────────────────────────────────────
-- (optional) mark the email as confirmed if the confirmation mail never arrived:
-- update auth.users set email_confirmed_at = coalesce(email_confirmed_at, now())
--  where lower(email) = lower('PUT_YOUR_EMAIL_HERE');

-- B1. make sure the profile row exists
insert into public.profiles (id, email, full_name)
select u.id, u.email, coalesce(u.raw_user_meta_data->>'full_name', '')
from auth.users u
where lower(u.email) = lower('PUT_YOUR_EMAIL_HERE')
on conflict (id) do nothing;

-- B2. owner account: finished onboarding, top plan, active for one year
update public.profiles p
   set onboarding_done     = true,
       plan                = 'enterprise',
       subscription_status = 'active',
       paid_until          = now() + interval '365 days'
  from auth.users u
 where p.id = u.id and lower(u.email) = lower('PUT_YOUR_EMAIL_HERE');

-- B3. admin (leads, promo codes, payments ledger)
insert into public.admins (user_id)
select id from auth.users where lower(email) = lower('PUT_YOUR_EMAIL_HERE')
on conflict (user_id) do nothing;

-- ── STEP C — verify (expect: onboarding_done=true, active, is_admin=true, can_add_units=true) ──
select u.email, p.onboarding_done, p.plan, p.subscription_status, p.paid_until,
       exists (select 1 from public.admins a where a.user_id = u.id) as is_admin,
       (p.subscription_status = 'active' and p.paid_until > now())   as can_add_units
from auth.users u join public.profiles p on p.id = u.id
where lower(u.email) = lower('PUT_YOUR_EMAIL_HERE');

-- ── EVERYONE ELSE locked out? (existing customers created before billing) ─────────────────
-- Gives every not-yet-billed account that already finished onboarding a 14-day trial:
-- update public.profiles
--    set subscription_status = 'trial', trial_ends_at = now() + interval '14 days'
--  where subscription_status = 'none' and onboarding_done;
