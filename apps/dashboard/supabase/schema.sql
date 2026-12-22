-- ============================================================
-- REMS — Supabase Database Schema
-- Run this in: Supabase Dashboard → SQL Editor → New query
-- ============================================================

-- Enable UUID generation
create extension if not exists "pgcrypto";

-- ── profiles ──────────────────────────────────────────────────
-- One row per registered user, linked to auth.users via id.
-- Created automatically on sign-up via the trigger below.
create table if not exists public.profiles (
  id              uuid primary key references auth.users(id) on delete cascade,
  email           text not null,
  full_name       text not null default '',
  company_name    text,
  phone           text,
  national_id     text,
  cr_number       text,
  vat_number      text,
  city            text,
  district        text,
  street          text,
  plan            text not null default 'basic',
  promo_code      text,
  onboarding_done boolean not null default false,
  created_at      timestamptz not null default now()
);

-- Auto-create a profile row when a new user signs up
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  -- Only descriptive metadata is copied (with email confirmation ON there is no session
  -- yet, so the client cannot UPDATE the profile). plan / promo / subscription are NEVER
  -- taken from client-controlled metadata — the payment webhook sets them.
  insert into public.profiles (id, email, full_name, company_name)
  values (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data->>'full_name', ''),
    nullif(new.raw_user_meta_data->>'company_name', '')
  );
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute procedure public.handle_new_user();

-- RLS: users can only read/write their own profile
alter table public.profiles enable row level security;

create policy "profiles: owner read"
  on public.profiles for select
  using (auth.uid() = id);

create policy "profiles: owner update"
  on public.profiles for update
  using (auth.uid() = id);


-- ── units ──────────────────────────────────────────────────────
create table if not exists public.units (
  id                uuid primary key default gen_random_uuid(),
  owner_id          uuid not null references public.profiles(id) on delete cascade,
  name              text not null,
  name_ar           text,
  type              text not null default 'APARTMENT',
  city              text not null default '',
  district          text not null default '',
  street            text,
  lat               float8 not null default 24.7136,
  lng               float8 not null default 46.6753,
  beds              int not null default 1,
  baths             int not null default 1,
  size              int not null default 0,
  floor             int,
  base_price        int not null default 0,
  weekend_surge     int not null default 0,
  seasonal_peak     int not null default 0,
  cleaning_fee      int not null default 0,
  security_deposit  int not null default 0,
  min_stay          int not null default 1,
  channels          text[] not null default '{}',
  amenities         text[] not null default '{}',
  status            text not null default 'ACTIVE',
  occupancy         int not null default 0,
  revenue           int not null default 0,
  photos            text[] not null default '{}',
  insurance_provider text,
  color             text not null default '#3B82F6',
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

alter table public.units enable row level security;

create policy "units: owner read"
  on public.units for select
  using (auth.uid() = owner_id);

create policy "units: owner insert"
  on public.units for insert
  with check (auth.uid() = owner_id);   -- tightened to require an active subscription in the BILLING section below

create policy "units: owner update"
  on public.units for update
  using (auth.uid() = owner_id);

create policy "units: owner delete"
  on public.units for delete
  using (auth.uid() = owner_id);

-- Auto-update updated_at
create or replace function public.set_updated_at()
returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end;
$$;

create trigger units_updated_at
  before update on public.units
  for each row execute procedure public.set_updated_at();


-- ── bookings ───────────────────────────────────────────────────
create table if not exists public.bookings (
  id            uuid primary key default gen_random_uuid(),
  owner_id      uuid not null references public.profiles(id) on delete cascade,
  unit_id       uuid references public.units(id) on delete set null,
  guest_name    text not null,
  guest_phone   text,
  guest_email   text,
  channel       text not null default 'Direct',
  channel_color text,
  check_in      date not null,
  check_out     date not null,
  nights        int not null default 1,
  amount        int not null default 0,
  status        text not null default 'PENDING',
  notes         text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

alter table public.bookings enable row level security;

create policy "bookings: owner read"
  on public.bookings for select
  using (auth.uid() = owner_id);

create policy "bookings: owner insert"
  on public.bookings for insert
  with check (auth.uid() = owner_id);

create policy "bookings: owner update"
  on public.bookings for update
  using (auth.uid() = owner_id);

create policy "bookings: owner delete"
  on public.bookings for delete
  using (auth.uid() = owner_id);

create trigger bookings_updated_at
  before update on public.bookings
  for each row execute procedure public.set_updated_at();


-- ── cleaning_requests ──────────────────────────────────────────
create table if not exists public.cleaning_requests (
  id            uuid primary key default gen_random_uuid(),
  owner_id      uuid not null references public.profiles(id) on delete cascade,
  unit_id       uuid references public.units(id) on delete set null,
  booking_id    uuid references public.bookings(id) on delete set null,
  guest_name    text not null,
  checkout_date date not null,
  status        text not null default 'PENDING',
  provider      text,
  notes         text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

alter table public.cleaning_requests enable row level security;

create policy "cleaning: owner read"
  on public.cleaning_requests for select
  using (auth.uid() = owner_id);

create policy "cleaning: owner insert"
  on public.cleaning_requests for insert
  with check (auth.uid() = owner_id);

create policy "cleaning: owner update"
  on public.cleaning_requests for update
  using (auth.uid() = owner_id);

create policy "cleaning: owner delete"
  on public.cleaning_requests for delete
  using (auth.uid() = owner_id);

create trigger cleaning_updated_at
  before update on public.cleaning_requests
  for each row execute procedure public.set_updated_at();


-- ── admins ────────────────────────────────────────────────────
-- Allowlist of admin user ids. RLS on with NO policies = no client access at all;
-- rows are added only from the SQL Editor:
--   insert into public.admins (user_id) select id from auth.users where email = 'you@example.com';
create table if not exists public.admins (
  user_id uuid primary key references auth.users(id) on delete cascade
);
alter table public.admins enable row level security;

create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.admins where user_id = auth.uid());
$$;

-- ── promo_codes ────────────────────────────────────────────────
-- Managed by super-admin only. RLS: anon can read (to validate),
-- only service_role can write (via super-admin API route).
create table if not exists public.promo_codes (
  code        text primary key,
  discount    int not null check (discount between 0 and 100),
  max_uses    int,           -- null = unlimited
  used_count  int not null default 0,
  expires_at  date,
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);

alter table public.promo_codes enable row level security;

-- Codes must NOT be enumerable by customers/anon (they are discount secrets).
-- Only admins can read/write the table; customers validate a single code via validate_promo().
drop policy if exists "promo_codes: public read"  on public.promo_codes;
drop policy if exists "promo_codes: auth insert"  on public.promo_codes;
drop policy if exists "promo_codes: auth update"  on public.promo_codes;
drop policy if exists "promo_codes: auth delete"  on public.promo_codes;
drop policy if exists "promo_codes: admin all"    on public.promo_codes;
create policy "promo_codes: admin all"
  on public.promo_codes for all
  using (public.is_admin())
  with check (public.is_admin());

-- Validate ONE code without exposing the table. Returns the discount % or null.
create or replace function public.validate_promo(p_code text)
returns int language sql stable security definer set search_path = public as $$
  select discount from public.promo_codes
  where code = upper(trim(p_code)) and active
    and (expires_at is null or expires_at >= current_date)
    and (max_uses is null or used_count < max_uses);
$$;
grant execute on function public.validate_promo(text) to authenticated;
revoke execute on function public.validate_promo(text) from anon;

-- Atomic increment helper — called by promo-service-db.ts redeemPromoCode()
-- Uses SQL UPDATE so the increment is safe under concurrent requests.
create or replace function public.increment_promo_used_count(promo_code text)
returns void language sql security definer set search_path = public as $$
  update public.promo_codes
  set    used_count = used_count + 1
  where  code = upper(trim(promo_code)) and active
    and (max_uses is null or used_count < max_uses);
$$;

-- Only signed-in users (checkout flow) may call the RPC — never anon
revoke execute on function public.increment_promo_used_count(text) from anon, public;
grant execute on function public.increment_promo_used_count(text) to authenticated;

-- ── Leads (landing page capture) ─────────────────────────────────────────
create table if not exists public.leads (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  email       text not null,
  phone       text,
  business    text,
  message     text,
  source      text not null check (source in ('demo','contact')),
  status      text not null default 'new' check (status in ('new','contacted','converted','closed')),
  notes       text,
  created_at  timestamptz not null default now()
);

-- Public INSERT so the landing page (no auth) can create leads
alter table public.leads enable row level security;
drop policy if exists "Anyone can submit a lead" on public.leads;
create policy "Anyone can submit a lead"
  on public.leads for insert
  with check (
    status = 'new'
    and char_length(name)  between 1 and 120
    and char_length(email) between 3 and 160
    and coalesce(char_length(phone), 0)    <= 30
    and coalesce(char_length(business), 0) <= 160
    and coalesce(char_length(message), 0)  <= 2000
    and notes is null
  );

-- Only admins (rows in public.admins) can read, update, and delete leads.
-- A plain customer account is 'authenticated' too, so auth.role() is NOT enough.
-- Anon users (landing page visitors) can only INSERT via the policy above.
drop policy if exists "Authenticated can read leads" on public.leads;
create policy "Authenticated can read leads"
  on public.leads for select
  using (public.is_admin());

drop policy if exists "Authenticated can update leads" on public.leads;
create policy "Authenticated can update leads"
  on public.leads for update
  using (public.is_admin());

drop policy if exists "Authenticated can delete leads" on public.leads;
create policy "Authenticated can delete leads"
  on public.leads for delete
  using (public.is_admin());

-- Seed default promo codes
insert into public.promo_codes (code, discount, max_uses, expires_at, active)
values
  ('REMS2026',   20, 100, '2026-12-31', true),
  ('LAUNCH50',   50,  50, '2026-06-30', true),
  ('EARLYBIRD',  30, null, null,         true),
  ('PARTNER15',  15, 200, null,          false)
on conflict (code) do nothing;


-- ═══════════════════════════════════════════════════════════════
-- BILLING — server-verified subscriptions (Moyasar webhook)
-- ═══════════════════════════════════════════════════════════════
-- Flow: client pays with Moyasar.js (metadata: user_id, plan, promo_code) →
--       Moyasar calls the `moyasar-webhook` Edge Function → function re-fetches the payment
--       from Moyasar, checks amount vs plan_prices (+ promo), then (service role) activates.
-- Clients can NOT write plan / onboarding_done / subscription_* any more.

alter table public.profiles
  add column if not exists subscription_status text not null default 'none'
    check (subscription_status in ('none','trial','active','canceled')),
  add column if not exists paid_until     timestamptz,
  add column if not exists trial_ends_at  timestamptz;

-- Authoritative plan prices (SAR / month). Readable by everyone, writable by nobody (service role only).
create table if not exists public.plan_prices (
  plan      text primary key,
  price_sar int  not null check (price_sar > 0)
);
alter table public.plan_prices enable row level security;
drop policy if exists "plan_prices: public read" on public.plan_prices;
create policy "plan_prices: public read" on public.plan_prices for select using (true);
insert into public.plan_prices (plan, price_sar) values ('basic',149), ('pro',349), ('enterprise',799)
  on conflict (plan) do update set price_sar = excluded.price_sar;

-- Payment ledger (idempotency key = Moyasar payment id). Owners can read their own rows.
create table if not exists public.payments (
  moyasar_id      text primary key,
  user_id         uuid not null references auth.users(id) on delete cascade,
  status          text not null,
  plan            text,
  amount_halalas  int,
  promo_code      text,
  created_at      timestamptz not null default now()
);
alter table public.payments enable row level security;
drop policy if exists "payments: owner read" on public.payments;
create policy "payments: owner read" on public.payments for select using (auth.uid() = user_id);
drop policy if exists "payments: admin read" on public.payments;
create policy "payments: admin read" on public.payments for select using (public.is_admin());

-- Customers may edit contact details only. Billing columns are server-owned.
revoke update on public.profiles from authenticated;
grant update (full_name, company_name, phone, national_id, cr_number, vat_number,
              city, district, street)
  on public.profiles to authenticated;

-- Is the current user entitled to use the product right now?
create or replace function public.has_active_subscription()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles p
    where p.id = auth.uid()
      and ( (p.subscription_status = 'active' and p.paid_until   > now())
         or (p.subscription_status = 'trial'  and p.trial_ends_at > now()) )
  );
$$;
grant execute on function public.has_active_subscription() to authenticated;

-- Free trial (Staging). Server-clocked, one-time, can't be extended or repeated.
create or replace function public.start_trial()
returns void language plpgsql security definer set search_path = public as $$
begin
  update public.profiles
     set subscription_status = 'trial',
         trial_ends_at       = now() + interval '14 days',
         onboarding_done     = true
   where id = auth.uid() and subscription_status = 'none';
end;
$$;
revoke execute on function public.start_trial() from anon, public;
grant  execute on function public.start_trial() to authenticated;

-- Service-role-only helpers used by the webhook.
create or replace function public.validate_promo_service(p_code text)
returns int language sql stable security definer set search_path = public as $$
  select discount from public.promo_codes
  where code = upper(trim(p_code)) and active
    and (expires_at is null or expires_at >= current_date)
    and (max_uses is null or used_count < max_uses);
$$;
create or replace function public.increment_promo_used_count_service(promo_code text)
returns void language sql security definer set search_path = public as $$
  update public.promo_codes set used_count = used_count + 1
  where code = upper(trim(promo_code)) and active and (max_uses is null or used_count < max_uses);
$$;
revoke execute on function public.validate_promo_service(text)              from anon, authenticated, public;
revoke execute on function public.increment_promo_used_count_service(text)  from anon, authenticated, public;
grant  execute on function public.validate_promo_service(text)              to service_role;
grant  execute on function public.increment_promo_used_count_service(text)  to service_role;
-- The old client-callable counter let any customer burn a code's quota.
revoke execute on function public.increment_promo_used_count(text) from authenticated;

-- One-time backfill for accounts created before billing existed: give them a 14-day trial.
update public.profiles
   set subscription_status = 'trial', trial_ends_at = now() + interval '14 days'
 where subscription_status = 'none' and onboarding_done;

-- Adding properties requires an active subscription or trial (defined above, so it can be referenced here).
drop policy if exists "units: owner insert" on public.units;
create policy "units: owner insert"
  on public.units for insert
  with check (auth.uid() = owner_id and public.has_active_subscription());


-- ═══════════════════════════════════════════════════════════════
-- LEAD INTAKE — rate limiting + closing the anonymous direct-insert door
-- ═══════════════════════════════════════════════════════════════
-- Leads now arrive ONLY through the `submit-lead` Edge Function (validation, per-IP rate limit,
-- server-side notifications). The anon INSERT policy is therefore removed.
-- ⚠ Deploy the function BEFORE running this block, or the website's contact form will stop saving to Supabase.
create table if not exists public.lead_rate_limits (
  ip_hash      text        not null,
  window_start timestamptz not null,
  hits         int         not null default 1,
  primary key (ip_hash, window_start)
);
alter table public.lead_rate_limits enable row level security;   -- no policies: service role only

create or replace function public.check_lead_rate(p_ip_hash text, p_max int, p_window_minutes int)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  w timestamptz := date_trunc('hour', now())
                 + (floor(extract(minute from now()) / p_window_minutes) * p_window_minutes) * interval '1 minute';
  h int;
begin
  -- opportunistic cleanup of expired windows
  delete from public.lead_rate_limits where window_start < now() - interval '1 day';
  insert into public.lead_rate_limits (ip_hash, window_start, hits) values (p_ip_hash, w, 1)
    on conflict (ip_hash, window_start) do update set hits = lead_rate_limits.hits + 1
    returning hits into h;
  return h <= p_max;
end;
$$;
revoke execute on function public.check_lead_rate(text, int, int) from anon, authenticated, public;
grant  execute on function public.check_lead_rate(text, int, int) to service_role;

drop policy if exists "Anyone can submit a lead" on public.leads;   -- the function inserts with the service role
