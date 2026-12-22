// Supabase Edge Function — public lead intake (Deno).
//
// Why: everything NEXT_PUBLIC_* is readable by anyone, and the leads table is open to anon INSERT.
// This function is the single trusted door: it validates, rate-limits per IP, stores the lead with the
// service role, then notifies by email (EmailJS, PRIVATE key) and Google Sheets (HMAC) — all secrets
// live in Supabase secrets, none in the browser bundle.
//
// Deploy:  supabase functions deploy submit-lead            (JWT verification stays ON: the site sends the anon key)
// Secrets: supabase secrets set LEADS_NOTIFY_EMAIL=you@example.com IP_HASH_SALT=<random> \
//            EMAILJS_SERVICE_ID=... EMAILJS_TEMPLATE_ID=... EMAILJS_PUBLIC_KEY=... EMAILJS_PRIVATE_KEY=... \
//            SHEETS_WEBHOOK_URL=https://script.google.com/... SHEETS_HMAC_SECRET=<random>
//          (EMAILJS_* / SHEETS_* are optional; missing ones are skipped.)
import { createClient } from 'npm:@supabase/supabase-js@2';
import { validateLead, plain, RATE_LIMIT } from '../_shared/leads.ts';

const env = (k: string) => Deno.env.get(k) ?? '';
const SB = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });

// Only the real site may call this from a browser. Set ALLOWED_ORIGINS="https://a.example,https://b.example".
const ALLOWED = env('ALLOWED_ORIGINS').split(',').map(s => s.trim()).filter(Boolean);
const cors = (origin: string | null) => ({
  'Access-Control-Allow-Origin': origin && (ALLOWED.length === 0 || ALLOWED.includes(origin)) ? origin : (ALLOWED[0] ?? '*'),
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Vary': 'Origin',
});
const json = (status: number, body: unknown, origin: string | null) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...cors(origin) } });

const hex = (buf: ArrayBuffer) => Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
async function sha256(s: string) { return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))); }
async function hmac(secret: string, body: string) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(body)));
}

Deno.serve(async (req) => {
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(origin) });
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' }, origin);
  if (ALLOWED.length && (!origin || !ALLOWED.includes(origin))) return json(403, { error: 'forbidden_origin' }, origin);

  const len = Number(req.headers.get('content-length') ?? 0);
  if (len > 10_000) return json(413, { error: 'too_large' }, origin);
  let raw: unknown; try { raw = await req.json(); } catch { return json(400, { error: 'bad_json' }, origin); }

  const v = validateLead(raw);
  if (!v.ok) {
    // Honeypot hits look like success so bots don't learn the trap.
    return v.reason === 'HONEYPOT' ? json(200, { ok: true }, origin) : json(422, { error: v.reason }, origin);
  }

  // Per-IP rate limit (IP is hashed with a secret salt; the raw IP is never stored).
  const ip = (req.headers.get('cf-connecting-ip') ?? req.headers.get('x-forwarded-for') ?? 'unknown').split(',')[0].trim();
  const ipHash = await sha256(env('IP_HASH_SALT') + '|' + ip);
  const { data: allowed, error: rlErr } = await SB.rpc('check_lead_rate', { p_ip_hash: ipHash, p_max: RATE_LIMIT.max, p_window_minutes: RATE_LIMIT.windowMinutes });
  if (rlErr) { console.error('rate-limit rpc failed', rlErr.message); return json(500, { error: 'server_error' }, origin); }
  if (allowed === false) return json(429, { error: 'rate_limited' }, origin);

  const lead = v.lead;
  const { error: insErr } = await SB.from('leads').insert({
    name: lead.name, email: lead.email, phone: lead.phone || null, business: lead.business || null,
    message: lead.message || null, source: lead.source, status: 'new',
  });
  if (insErr) { console.error('lead insert failed', insErr.message); return json(500, { error: 'server_error' }, origin); }

  // Notifications are best-effort: the lead is already safely stored.
  const when = new Date().toLocaleString('en-SA', { timeZone: 'Asia/Riyadh' });
  const label = lead.source === 'demo' ? 'Demo Request' : 'Contact Inquiry';
  const tasks: Promise<unknown>[] = [];
  if (env('EMAILJS_SERVICE_ID') && env('EMAILJS_TEMPLATE_ID') && env('EMAILJS_PUBLIC_KEY') && env('LEADS_NOTIFY_EMAIL')) {
    tasks.push(fetch('https://api.emailjs.com/api/v1.0/email/send', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        service_id: env('EMAILJS_SERVICE_ID'), template_id: env('EMAILJS_TEMPLATE_ID'),
        user_id: env('EMAILJS_PUBLIC_KEY'), accessToken: env('EMAILJS_PRIVATE_KEY') || undefined,
        template_params: {
          to_email: env('LEADS_NOTIFY_EMAIL'), lead_source: label, lead_name: plain(lead.name), lead_email: lead.email,
          lead_phone: lead.phone || '—', lead_business: plain(lead.business) || '—', lead_message: plain(lead.message) || '—', lead_time: when,
        },
      }),
    }).then(r => { if (!r.ok) console.error('emailjs', r.status); }));
  }
  if (env('SHEETS_WEBHOOK_URL')) {
    const body = JSON.stringify({ timestamp: when, name: lead.name, email: lead.email, phone: lead.phone, business: lead.business, message: lead.message, source: label, status: 'New' });
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (env('SHEETS_HMAC_SECRET')) headers['X-REMS-Signature'] = 'sha256=' + await hmac(env('SHEETS_HMAC_SECRET'), body);
    tasks.push(fetch(env('SHEETS_WEBHOOK_URL'), { method: 'POST', headers, body }).then(r => { if (!r.ok) console.error('sheets', r.status); }));
  }
  await Promise.allSettled(tasks);
  return json(200, { ok: true }, origin);
});
