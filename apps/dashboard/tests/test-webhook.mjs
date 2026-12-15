// Unit tests for the Moyasar webhook's pure billing logic (Node ≥ 22.18 strips TS types natively).
// Run: node apps/dashboard/tests/test-webhook.mjs
import assert from 'node:assert/strict';
import {
  expectedAmountHalalas, verifyPayment, nextPaidUntil, safeEqual, isUuid, normalizePlan, SUBSCRIPTION_DAYS,
} from '../supabase/functions/_shared/billing.ts';

let passed = 0, failed = 0;
const t = (name, fn) => { try { fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n    ', e.message); } };
const UID = '123e4567-e89b-42d3-a456-426614174000';
const pay = (o = {}) => ({ id: 'p1', status: 'paid', amount: 34900, currency: 'SAR', metadata: { user_id: UID, plan: 'pro' }, ...o });

console.log('\n▸ expectedAmountHalalas');
t('no promo: 349 SAR → 34900 halalas', () => assert.equal(expectedAmountHalalas(349, 0), 34900));
t('20% promo on 349 → 279 SAR (rounded)', () => assert.equal(expectedAmountHalalas(349, 20), 27900));
t('discount capped at 99%', () => assert.equal(expectedAmountHalalas(100, 150), 100));
t('negative / NaN discount ignored', () => { assert.equal(expectedAmountHalalas(100, -5), 10000); assert.equal(expectedAmountHalalas(100, NaN), 10000); });

console.log('\n▸ verifyPayment');
t('exact amount accepted', () => assert.deepEqual(verifyPayment(pay(), 34900), { ok: true }));
t('higher amount accepted', () => assert.equal(verifyPayment(pay({ amount: 99900 }), 34900).ok, true));
t('1 halala short rejected', () => assert.equal(verifyPayment(pay({ amount: 34899 }), 34900).reason, 'AMOUNT_TOO_LOW'));
t('paying Basic price for Pro rejected', () => assert.equal(verifyPayment(pay({ amount: 14900 }), 34900).reason, 'AMOUNT_TOO_LOW'));
t('unpaid statuses rejected', () => { for (const s of ['initiated', 'failed', 'authorized', 'refunded']) assert.equal(verifyPayment(pay({ status: s }), 1).reason, 'NOT_PAID'); });
t('non-SAR rejected', () => assert.equal(verifyPayment(pay({ currency: 'USD' }), 100).reason, 'WRONG_CURRENCY'));
t('missing metadata rejected', () => { assert.equal(verifyPayment(pay({ metadata: null }), 1).reason, 'MISSING_METADATA'); assert.equal(verifyPayment(pay({ metadata: { plan: 'pro' } }), 1).reason, 'MISSING_METADATA'); });
t('fractional amount rejected', () => assert.equal(verifyPayment(pay({ amount: 34900.5 }), 34900).reason, 'AMOUNT_TOO_LOW'));

console.log('\n▸ nextPaidUntil');
const now = new Date('2026-12-01T00:00:00Z');
t('first payment: now + 30 days', () => assert.equal(nextPaidUntil(now, null).toISOString(), '2026-12-31T00:00:00.000Z'));
t('expired subscription restarts from now', () => assert.equal(nextPaidUntil(now, '2026-11-01T00:00:00Z').toISOString(), '2026-12-31T00:00:00.000Z'));
t('early renewal stacks on remaining time', () => assert.equal(nextPaidUntil(now, '2026-12-11T00:00:00Z').toISOString(), '2027-01-10T00:00:00.000Z'));
t('constant is 30', () => assert.equal(SUBSCRIPTION_DAYS, 30));

console.log('\n▸ safeEqual / isUuid / normalizePlan');
t('equal secrets', () => assert.equal(safeEqual('abc123', 'abc123'), true));
t('different secrets / lengths', () => { assert.equal(safeEqual('abc123', 'abc124'), false); assert.equal(safeEqual('abc', 'abcd'), false); assert.equal(safeEqual('', 'x'), false); });
t('uuid validation', () => { assert.equal(isUuid(UID), true); assert.equal(isUuid("1' or '1'='1"), false); assert.equal(isUuid(undefined), false); });
t('plan normalised', () => assert.equal(normalizePlan(' Pro '), 'pro'));

console.log(`\nResults  ${passed} passed  ${failed} failed`);
process.exit(failed ? 1 : 0);
