/**
 * leads-service.ts — lead capture for the REMS landing page
 *
 *   1. localStorage  — always persisted (feeds the Super-Admin view on this browser)
 *   2. Edge Function `submit-lead` — validation + per-IP rate limit + DB insert + email + Google Sheets,
 *      all with SERVER-side secrets (see supabase/functions/submit-lead/index.ts)
 *   3. Fallback — EmailJS direct (public key only) when the function is not deployed yet
 */

export type LeadSource = 'demo' | 'contact';
export type LeadStatus = 'new' | 'contacted' | 'converted' | 'closed';

export interface Lead {
  id: string;
  name: string;
  email: string;
  phone: string;
  business: string;
  message: string;
  source: LeadSource;
  status: LeadStatus;
  createdAt: string;
}

export interface SubmitResult {
  ok: boolean;
  /** true when the server refused because this IP sent too many requests — ask the user to retry later. */
  rateLimited?: boolean;
  channels: { localStorage: boolean; email: boolean; sheets: boolean; supabase: boolean };
}

/* ── Storage ─────────────────────────────────────────────────────────────── */

const LEADS_KEY = 'rems-leads';

export function getLeads(): Lead[] {
  try {
    return JSON.parse(localStorage.getItem(LEADS_KEY) ?? '[]') as Lead[];
  } catch { return []; }
}

export function updateLeadStatus(id: string, status: LeadStatus): void {
  const leads = getLeads();
  const idx = leads.findIndex(l => l.id === id);
  if (idx === -1) return;
  leads[idx] = { ...leads[idx], status };
  localStorage.setItem(LEADS_KEY, JSON.stringify(leads));
}

export function deleteLead(id: string): void {
  const leads = getLeads().filter(l => l.id !== id);
  localStorage.setItem(LEADS_KEY, JSON.stringify(leads));
}

function saveLead(lead: Lead): void {
  const leads = getLeads();
  leads.unshift(lead);
  localStorage.setItem(LEADS_KEY, JSON.stringify(leads.slice(0, 500)));
}

/* ── Remote leads (Supabase) — authenticated admin only (RLS) ───────────── */

import { supabase, isSupabaseConfigured } from '@/lib/supabase';

type LeadRow = {
  id: string; name: string; email: string; phone: string | null; business: string | null;
  message: string | null; source: LeadSource; status: LeadStatus; created_at: string;
};

export async function hasRemoteSession(): Promise<boolean> {
  if (!isSupabaseConfigured()) return false;
  const { data } = await supabase.auth.getSession();
  return !!data.session;
}

export async function signInRemote(email: string, password: string): Promise<string | null> {
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  return error ? error.message : null;
}

export async function signOutRemote(): Promise<void> { await supabase.auth.signOut(); }

export async function fetchRemoteLeads(): Promise<Lead[]> {
  const { data, error } = await supabase
    .from('leads').select('*').order('created_at', { ascending: false }).limit(500);
  if (error) throw new Error(error.message);
  return ((data ?? []) as unknown as LeadRow[]).map(r => ({
    id: r.id, name: r.name, email: r.email, phone: r.phone ?? '', business: r.business ?? '',
    message: r.message ?? '', source: r.source, status: r.status, createdAt: r.created_at,
  }));
}

export async function updateRemoteLeadStatus(id: string, status: LeadStatus): Promise<void> {
  const { error } = await (supabase.from('leads') as ReturnType<typeof supabase.from>)
    .update({ status }).eq('id', id);
  if (error) throw new Error(error.message);
}

export async function deleteRemoteLead(id: string): Promise<void> {
  const { error } = await supabase.from('leads').delete().eq('id', id);
  if (error) throw new Error(error.message);
}

/* ── Server intake (Edge Function `submit-lead`) ─────────────────────────── */

/**
 * All remote delivery goes through ONE trusted door: the `submit-lead` Edge Function validates,
 * rate-limits per IP, stores the lead and sends the email / Google Sheets notification using
 * server-side secrets. No notification secret or recipient address ships in the browser bundle.
 */
class RateLimitedError extends Error {}

async function sendToServer(lead: Lead, website: string): Promise<void> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || url.includes('placeholder') || !key || key.includes('placeholder')) throw new Error('not-configured');
  const res = await fetch(`${url}/functions/v1/submit-lead`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: key, Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      name: lead.name, email: lead.email, phone: lead.phone, business: lead.business,
      message: lead.message, source: lead.source, website,
    }),
  });
  if (res.status === 429) throw new RateLimitedError('rate-limited');
  if (!res.ok) throw new Error(`submit-lead ${res.status}`);
}

/**
 * Transitional fallback for sites that have NOT deployed the Edge Function yet: EmailJS direct call.
 * The EmailJS *public* key is public by design; the recipient comes from NEXT_PUBLIC_LEADS_NOTIFY_EMAIL
 * (optional — omit it and configure the recipient inside the EmailJS template instead).
 */
async function sendEmailJSFallback(lead: Lead): Promise<void> {
  const serviceId  = process.env.NEXT_PUBLIC_EMAILJS_SERVICE_ID;
  const templateId = process.env.NEXT_PUBLIC_EMAILJS_TEMPLATE_ID;
  const publicKey  = process.env.NEXT_PUBLIC_EMAILJS_PUBLIC_KEY;
  if (!serviceId || !templateId || !publicKey) return;
  const res = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      service_id: serviceId, template_id: templateId, user_id: publicKey,
      template_params: {
        ...(process.env.NEXT_PUBLIC_LEADS_NOTIFY_EMAIL ? { to_email: process.env.NEXT_PUBLIC_LEADS_NOTIFY_EMAIL } : {}),
        lead_source:   lead.source === 'demo' ? 'Demo Request' : 'Contact Inquiry',
        lead_name:     lead.name,  lead_email: lead.email,
        lead_phone:    lead.phone || '—', lead_business: lead.business || '—', lead_message: lead.message || '—',
        lead_time:     new Date(lead.createdAt).toLocaleString('en-SA', { timeZone: 'Asia/Riyadh' }),
      },
    }),
  });
  if (!res.ok) throw new Error(`EmailJS ${res.status}`);
}

/* ── Validation ──────────────────────────────────────────────────────────── */

export interface ValidationErrors {
  name?: string;
  email?: string;
  phone?: string;
}

export function validateLeadForm(data: Partial<Lead>): ValidationErrors {
  const errors: ValidationErrors = {};
  if (!data.name?.trim()) errors.name = 'required';
  if (!data.email?.trim()) {
    errors.email = 'required';
  } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) {
    errors.email = 'invalid';
  }
  if (data.phone && !/^[\d\s+\-()]{7,20}$/.test(data.phone)) {
    errors.phone = 'invalid';
  }
  return errors;
}

/* ── Main Submission Entry Point ─────────────────────────────────────────── */

/**
 * Lead IDs must be valid UUIDs — the Supabase `leads.id` column is `uuid`,
 * so a custom "lead-<ts>-<rand>" string makes the REST insert fail with HTTP 400.
 */
function newLeadId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c?.randomUUID) return c.randomUUID();
  const b = new Uint8Array(16);
  c?.getRandomValues ? c.getRandomValues(b) : b.forEach((_, i) => { b[i] = Math.floor(Math.random() * 256); });
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export async function submitLead(
  data: { name: string; email: string; phone: string; business: string; message: string },
  source: LeadSource,
  /** honeypot value from the hidden form field — must be empty for real users */
  website = '',
): Promise<SubmitResult> {
  const cap = (v: string, n: number) => (v ?? '').trim().slice(0, n);
  data = {
    name: cap(data.name, 120), email: cap(data.email, 160), phone: cap(data.phone, 30),
    business: cap(data.business, 160), message: cap(data.message, 2000),
  };
  // Abuse guard: the same email submitted again within 30 s is a double-click/replay —
  // treat it as already delivered instead of spamming every channel.
  try {
    const last = JSON.parse(localStorage.getItem('rems-lead-last') ?? 'null') as { e: string; t: number } | null;
    if (last && last.e === data.email.toLowerCase() && Date.now() - last.t < 30_000) {
      return { ok: true, channels: { localStorage: true, email: true, sheets: true, supabase: true } };
    }
    localStorage.setItem('rems-lead-last', JSON.stringify({ e: data.email.toLowerCase(), t: Date.now() }));
  } catch { /* storage unavailable — skip dedupe */ }
  const lead: Lead = {
    id:        newLeadId(),
    ...data,
    source,
    status:    'new',
    createdAt: new Date().toISOString(),
  };

  let lsOk = false, emailOk = false, sheetsOk = false, supabaseOk = false;

  // 1. localStorage — always first, never fails
  try { saveLead(lead); lsOk = true; } catch { /* ignore */ }

  // 2. Remote delivery: server intake (preferred) → EmailJS fallback when the function isn't deployed.
  let rateLimited = false;
  try {
    await sendToServer(lead, website);
    supabaseOk = emailOk = sheetsOk = true;
  } catch (e) {
    if (e instanceof RateLimitedError) rateLimited = true;
    else {
      try { await sendEmailJSFallback(lead); emailOk = true; } catch { /* stored locally; nothing else to try */ }
    }
  }

  return {
    ok: lsOk && !rateLimited,
    rateLimited,
    channels: { localStorage: lsOk, email: emailOk, sheets: sheetsOk, supabase: supabaseOk },
  };
}
