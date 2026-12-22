/** leads.ts — pure lead validation (no Deno/Node APIs). Shared by the Edge Function and the Node tests. */

export type LeadSource = 'demo' | 'contact';
export interface CleanLead {
  name: string; email: string; phone: string; business: string; message: string; source: LeadSource;
}
export type LeadVerdict =
  | { ok: true; lead: CleanLead }
  | { ok: false; reason: 'BAD_BODY' | 'HONEYPOT' | 'NAME' | 'EMAIL' | 'PHONE' | 'SOURCE' };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE = /^[\d\s+\-()]{7,20}$/;
const clip = (v: unknown, n: number) => (typeof v === 'string' ? v : '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, n);

export function validateLead(body: unknown): LeadVerdict {
  if (!body || typeof body !== 'object') return { ok: false, reason: 'BAD_BODY' };
  const b = body as Record<string, unknown>;
  // Honeypot: a hidden field real users never fill — bots do.
  if (typeof b.website === 'string' && b.website.trim() !== '') return { ok: false, reason: 'HONEYPOT' };
  const lead: CleanLead = {
    name: clip(b.name, 120), email: clip(b.email, 160).toLowerCase(), phone: clip(b.phone, 30),
    business: clip(b.business, 160), message: clip(b.message, 2000), source: b.source as LeadSource,
  };
  if (lead.source !== 'demo' && lead.source !== 'contact') return { ok: false, reason: 'SOURCE' };
  if (!lead.name) return { ok: false, reason: 'NAME' };
  if (!EMAIL.test(lead.email)) return { ok: false, reason: 'EMAIL' };
  if (lead.phone && !PHONE.test(lead.phone)) return { ok: false, reason: 'PHONE' };
  return { ok: true, lead };
}

/** Escape text for the Sheets/email payloads that might be rendered as HTML downstream. */
export const plain = (s: string) => s.replace(/[<>]/g, c => (c === '<' ? '‹' : '›'));

export const RATE_LIMIT = { max: 5, windowMinutes: 60 };
