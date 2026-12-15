// Supabase Edge Function — Moyasar payment webhook (Deno runtime).
//
// Deploy:   supabase functions deploy moyasar-webhook --no-verify-jwt
// Secrets:  supabase secrets set MOYASAR_SECRET_KEY=sk_live_... MOYASAR_WEBHOOK_SECRET=<random>
//           (SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are injected automatically)
// Moyasar dashboard → Settings → Webhooks: URL = https://<ref>.functions.supabase.co/moyasar-webhook,
//           shared secret = MOYASAR_WEBHOOK_SECRET, events: payment_paid, payment_failed,
//           payment_refunded, payment_voided.
//
// Trust model: the webhook body is NEVER trusted for entitlement. We (1) check the shared
// secret_token, then (2) re-fetch the payment from Moyasar's API with the secret key and
// decide from THAT response + server-side plan prices + server-side promo discount.
import { createClient } from 'npm:@supabase/supabase-js@2';
import {
  expectedAmountHalalas, verifyPayment, nextPaidUntil, safeEqual, isUuid, normalizePlan,
  type MoyasarPayment,
} from '../_shared/billing.ts';

const env = (k: string) => Deno.env.get(k) ?? '';
const SB = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
  auth: { persistSession: false },
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function fetchPayment(id: string): Promise<MoyasarPayment | null> {
  const res = await fetch(`https://api.moyasar.com/v1/payments/${encodeURIComponent(id)}`, {
    headers: { Authorization: 'Basic ' + btoa(env('MOYASAR_SECRET_KEY') + ':') },
  });
  return res.ok ? ((await res.json()) as MoyasarPayment) : null;
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });

  let evt: { type?: string; secret_token?: string; data?: { id?: string } };
  try { evt = await req.json(); } catch { return json(400, { error: 'bad_json' }); }

  // 1) shared-secret check (constant time)
  const secret = env('MOYASAR_WEBHOOK_SECRET');
  if (!secret || !safeEqual(String(evt.secret_token ?? ''), secret)) return json(401, { error: 'unauthorized' });

  const paymentId = evt.data?.id;
  if (!paymentId || typeof paymentId !== 'string') return json(400, { error: 'missing_payment_id' });

  // 2) authoritative state from Moyasar
  const payment = await fetchPayment(paymentId);
  if (!payment) return json(502, { error: 'moyasar_lookup_failed' }); // Moyasar will retry

  const userId = payment.metadata?.user_id;
  if (!isUuid(userId)) return json(200, { ignored: 'no_valid_user' });

  // refunds / voids → end entitlement
  if (payment.status === 'refunded' || payment.status === 'voided') {
    await SB.from('payments').update({ status: payment.status }).eq('moyasar_id', payment.id);
    await SB.from('profiles').update({ subscription_status: 'canceled', paid_until: new Date().toISOString() })
      .eq('id', userId);
    return json(200, { ok: true, action: 'canceled' });
  }

  if (payment.status !== 'paid') {
    await SB.from('payments').upsert({ moyasar_id: payment.id, user_id: userId, status: payment.status,
      amount_halalas: payment.amount, plan: normalizePlan(payment.metadata?.plan ?? '') }, { onConflict: 'moyasar_id' });
    return json(200, { ok: true, action: 'recorded_unpaid' });
  }

  // 3) server-side price + promo
  const plan = normalizePlan(payment.metadata?.plan ?? '');
  const { data: priceRow } = await SB.from('plan_prices').select('price_sar').eq('plan', plan).maybeSingle();
  if (!priceRow) return json(200, { ignored: 'unknown_plan' });

  const promo = (payment.metadata?.promo_code ?? '').trim().toUpperCase();
  let discount = 0;
  if (promo) {
    const { data: d } = await SB.rpc('validate_promo_service', { p_code: promo });
    discount = typeof d === 'number' ? d : 0;
  }
  const verdict = verifyPayment(payment, expectedAmountHalalas(priceRow.price_sar, discount));
  if (!verdict.ok) {
    console.warn('payment rejected', payment.id, verdict.reason);
    return json(200, { ignored: verdict.reason }); // 200: do not make Moyasar retry a bad payment
  }

  // 4) idempotency: first insert wins; a replay changes nothing
  const { error: insErr } = await SB.from('payments').insert({
    moyasar_id: payment.id, user_id: userId, status: 'paid', plan,
    amount_halalas: payment.amount, promo_code: promo || null,
  });
  if (insErr) {
    if (insErr.code === '23505') return json(200, { ok: true, action: 'duplicate' });
    console.error('payments insert failed', insErr.message);
    return json(500, { error: 'db_error' });
  }

  // 5) activate
  const { data: prof } = await SB.from('profiles').select('paid_until').eq('id', userId).maybeSingle();
  const paidUntil = nextPaidUntil(new Date(), prof?.paid_until ?? null);
  const { error: upErr } = await SB.from('profiles').update({
    plan, promo_code: promo || null, onboarding_done: true,
    subscription_status: 'active', paid_until: paidUntil.toISOString(),
  }).eq('id', userId);
  if (upErr) { console.error('profile update failed', upErr.message); return json(500, { error: 'db_error' }); }

  if (promo) await SB.rpc('increment_promo_used_count_service', { promo_code: promo });
  return json(200, { ok: true, action: 'activated', plan, paid_until: paidUntil.toISOString() });
});
