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
  -- Sign-up metadata is copied here because with email confirmation ON there is no
  -- session yet, so the client cannot UPDATE the profile (RLS) right after signUp().
  insert into public.profiles (id, email, full_name, company_name, plan, promo_code)
  values (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data->>'full_name', ''),
    nullif(new.raw_user_meta_data->>'company_name', ''),
    coalesce(nullif(lower(new.raw_user_meta_data->>'plan'), ''), 'basic'),
    nullif(new.raw_user_meta_data->>'promo_code', '')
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
  with check (auth.uid() = owner_id);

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


-- ── profiles hardening ──────────────────────────────────────────
-- Customers may edit their contact details, but not email/id/created_at.
-- (plan / onboarding_done are written by the checkout flow; real payment
--  verification must be enforced server-side via a Moyasar webhook.)
revoke update on public.profiles from authenticated;
grant update (full_name, company_name, phone, national_id, cr_number, vat_number,
              city, district, street, plan, promo_code, onboarding_done)
  on public.profiles to authenticated;
