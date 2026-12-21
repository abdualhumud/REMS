-- ════════════════════════════════════════════════════════════════════
-- REMS — حسابات اختبار "عبدالله العامر" (Staging / Production / Admin)
-- Test accounts. Run in Supabase → SQL Editor AFTER schema.sql. Safe to re-run.
-- ════════════════════════════════════════════════════════════════════
-- ⚠ Replace the three CHANGE_ME_* passwords below BEFORE running, and NEVER commit real passwords.
-- Emails use the reserved example.com domain (no real mailbox is contacted; emails are pre-confirmed).
-- Roles that exist in REMS: owner (property owner) and admin (allowlist in public.admins).
-- ════════════════════════════════════════════════════════════════════
create extension if not exists pgcrypto;

with seed(email, pw, full_name, company, plan, sub_status, is_admin) as (
  values
   ('abdullah.alamer.owner.stg@example.com',  'CHANGE_ME_STAGING', 'عبدالله العامر - مالك شقة',  'شقق العامر',        'basic',      'trial',  false),
   ('abdullah.alamer.owner.prod@example.com', 'CHANGE_ME_PROD',    'عبدالله العامر - مالك',       'العامر للعقارات',   'pro',        'active', false),
   ('abdullah.alamer.admin@example.com',      'CHANGE_ME_ADMIN',   'عبدالله العامر - أدمن',       'إدارة ريمز',         'enterprise', 'active', true)
),
new_users as (
  insert into auth.users (
    instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
    raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
    confirmation_token, recovery_token, email_change_token_new, email_change)
  select '00000000-0000-0000-0000-000000000000', gen_random_uuid(), 'authenticated', 'authenticated',
         s.email, crypt(s.pw, gen_salt('bf')), now(),
         '{"provider":"email","providers":["email"]}'::jsonb,
         jsonb_build_object('full_name', s.full_name, 'company_name', s.company),
         now(), now(), '', '', '', ''
  from seed s
  where not exists (select 1 from auth.users u where lower(u.email) = lower(s.email))
  returning id, email
)
insert into auth.identities (id, user_id, provider_id, provider, identity_data, last_sign_in_at, created_at, updated_at)
select gen_random_uuid(), n.id, n.id::text, 'email',
       jsonb_build_object('sub', n.id::text, 'email', n.email, 'email_verified', true),
       now(), now(), now()
from new_users n;

-- Profiles are created by the on_auth_user_created trigger; now set billing state (SQL editor = postgres, bypasses grants).
update public.profiles p
   set full_name           = s.full_name,
       company_name        = s.company,
       plan                = s.plan,
       onboarding_done     = true,
       subscription_status = s.sub_status,
       trial_ends_at       = case when s.sub_status = 'trial'  then now() + interval '14 days' else p.trial_ends_at end,
       paid_until          = case when s.sub_status = 'active' then now() + interval '365 days' else p.paid_until end
  from (values
   ('abdullah.alamer.owner.stg@example.com',  'عبدالله العامر - مالك شقة', 'شقق العامر',      'basic',      'trial'),
   ('abdullah.alamer.owner.prod@example.com', 'عبدالله العامر - مالك',     'العامر للعقارات', 'pro',        'active'),
   ('abdullah.alamer.admin@example.com',      'عبدالله العامر - أدمن',     'إدارة ريمز',       'enterprise', 'active')
  ) as s(email, full_name, company, plan, sub_status)
  join auth.users u on lower(u.email) = lower(s.email)
 where p.id = u.id;

insert into public.admins (user_id)
select id from auth.users where lower(email) = 'abdullah.alamer.admin@example.com'
on conflict (user_id) do nothing;

-- Verify
select u.email, p.full_name, p.plan, p.subscription_status, p.onboarding_done,
       exists (select 1 from public.admins a where a.user_id = u.id) as is_admin
from auth.users u join public.profiles p on p.id = u.id
where u.email like 'abdullah.alamer.%@example.com' order by u.email;
