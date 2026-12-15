/**
 * billing.ts — pure, runtime-agnostic billing logic (no Deno / Node APIs).
 * Imported by the Edge Function and unit-tested from Node (tests/test-webhook.mjs).
 */

export const SUBSCRIPTION_DAYS = 30;

export interface MoyasarPayment {
  id: string;
  status: string;                 // 'paid' | 'failed' | 'refunded' | 'voided' | ...
  amount: number;                 // halalas (SAR × 100)
  currency: string;
  metadata?: Record<string, string> | null;
}

/** Expected charge in halalas for a plan after an optional promo discount (percent). */
export function expectedAmountHalalas(priceSar: number, discountPct: number): number {
  const pct = Math.min(Math.max(Number.isFinite(discountPct) ? discountPct : 0, 0), 99);
  return Math.round(priceSar * (1 - pct / 100)) * 100;
}

export type Verdict =
  | { ok: true }
  | { ok: false; reason: 'NOT_PAID' | 'WRONG_CURRENCY' | 'AMOUNT_TOO_LOW' | 'MISSING_METADATA' };

/** Decide whether a payment fetched from Moyasar's API entitles the user to the plan. */
export function verifyPayment(p: MoyasarPayment, expectedHalalas: number): Verdict {
  if (p.status !== 'paid') return { ok: false, reason: 'NOT_PAID' };
  if (p.currency !== 'SAR') return { ok: false, reason: 'WRONG_CURRENCY' };
  if (!p.metadata?.user_id || !p.metadata?.plan) return { ok: false, reason: 'MISSING_METADATA' };
  if (!Number.isInteger(p.amount) || p.amount < expectedHalalas) return { ok: false, reason: 'AMOUNT_TOO_LOW' };
  return { ok: true };
}

/** New paid_until: extend from the later of (now, current paid_until) by SUBSCRIPTION_DAYS. */
export function nextPaidUntil(now: Date, currentPaidUntil: string | null): Date {
  const base = currentPaidUntil && new Date(currentPaidUntil) > now ? new Date(currentPaidUntil) : now;
  return new Date(base.getTime() + SUBSCRIPTION_DAYS * 86_400_000);
}

/** Constant-time string compare (secret_token check). */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const isUuid = (s: unknown): s is string => typeof s === 'string' && UUID.test(s);

/** Plans are stored lowercase server-side; the UI uses Basic / Pro / Enterprise. */
export const normalizePlan = (s: string) => s.trim().toLowerCase();
