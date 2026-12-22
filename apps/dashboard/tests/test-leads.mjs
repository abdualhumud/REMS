// Unit tests for the lead-intake validation used by the submit-lead Edge Function.
// Run: node apps/dashboard/tests/test-leads.mjs   (Node ≥ 22.18)
import assert from 'node:assert/strict';
import { validateLead, plain, RATE_LIMIT } from '../supabase/functions/_shared/leads.ts';
let p = 0, f = 0; const t = (n, fn) => { try { fn(); p++; console.log('  ✓', n); } catch (e) { f++; console.log('  ✗', n, '\n    ', e.message); } };
const ok = { name: 'عبدالله العامر', email: 'A@Example.com', phone: '+966 50 123 4567', business: 'شقق', message: 'مرحبا', source: 'contact' };

console.log('\n▸ validateLead');
t('valid lead is accepted; email lower-cased', () => { const r = validateLead(ok); assert.equal(r.ok, true); assert.equal(r.lead.email, 'a@example.com'); });
t('honeypot filled → rejected as HONEYPOT', () => assert.equal(validateLead({ ...ok, website: 'http://spam' }).reason, 'HONEYPOT'));
t('honeypot empty/whitespace is fine', () => assert.equal(validateLead({ ...ok, website: '  ' }).ok, true));
t('missing name / bad email / bad phone / bad source', () => {
  assert.equal(validateLead({ ...ok, name: '  ' }).reason, 'NAME');
  assert.equal(validateLead({ ...ok, email: 'nope' }).reason, 'EMAIL');
  assert.equal(validateLead({ ...ok, phone: 'abc' }).reason, 'PHONE');
  assert.equal(validateLead({ ...ok, source: 'hack' }).reason, 'SOURCE');
});
t('non-object bodies rejected', () => { for (const b of [null, undefined, 'x', 5]) assert.equal(validateLead(b).reason, 'BAD_BODY'); });
t('fields are length-capped', () => { const r = validateLead({ ...ok, name: 'x'.repeat(500), message: 'm'.repeat(9000) }); assert.equal(r.lead.name.length, 120); assert.equal(r.lead.message.length, 2000); });
t('control characters are stripped', () => assert.equal(validateLead({ ...ok, name: 'Ab\u0000c\u0007d' }).lead.name, 'Abcd'));
t('non-string fields do not throw', () => assert.equal(validateLead({ ...ok, business: { a: 1 }, message: 42 }).ok, true));
console.log('\n▸ helpers');
t('plain() neutralises angle brackets', () => assert.equal(plain('<script>x</script>'), '‹script›x‹/script›'));
t('rate limit is 5 per hour', () => { assert.equal(RATE_LIMIT.max, 5); assert.equal(RATE_LIMIT.windowMinutes, 60); });
console.log(`\nResults  ${p} passed  ${f} failed`); process.exit(f ? 1 : 0);
