'use client';

/**
 * SuperAdminPage — Owner control panel (enhanced)
 *
 * Tabs:
 *  1. Promo Codes       — create / edit / delete / monitor
 *  2. Business Intelligence — accounts, units, plan distribution + User Management
 *  3. Revenue Analytics — MRR chart, promo usage, plan breakdown
 *  4. System Health     — channel API uptime, latency, last sync
 *  5. Activity Logs     — detailed audit trail with category filters
 *  6. Global Settings   — PIN + maintenance mode
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { useLang } from '@/lib/language-context';
import {
  getLeads, updateLeadStatus, deleteLead,
  hasRemoteSession, signInRemote, signOutRemote, fetchRemoteLeads, updateRemoteLeadStatus, deleteRemoteLead,
  type Lead, type LeadStatus,
} from '@/lib/leads-service';
import {
  getPromoCodes, createPromoCode, updatePromoCode, deletePromoCode,
  type PromoCode,
} from '@/lib/promo-service';
import { getStagingAccountSummaries } from '@/lib/staging-auth';
import { isSupabaseConfigured } from '@/lib/supabase';
import { csvCell } from '@/lib/csv-utils';
import { MONTHLY_REVENUE } from '@/lib/mock-data';
import {
  getTransactions, clearTransactions, getTxStatusStyle, getTxMethodIcon,
  type TransactionRecord, type TxStatus,
} from '@/lib/transaction-log';

/* ── Storage keys ── */
const PIN_KEY      = 'rems-superadmin-pin';
const MAINT_KEY    = 'rems-superadmin-maint';
const LOGS_KEY     = 'rems-superadmin-logs';
const SUSPEND_KEY  = 'rems-superadmin-suspended';
const PIN_RATE_KEY = 'rems-superadmin-pin-rate';

/** Default PIN. Should be changed immediately after first login via Global Settings. */
const DEFAULT_PIN = '1234';

/* ── PIN rate-limiting ───────────────────────────────────────── */
const PIN_MAX_TRIES  = 3;
const PIN_LOCKOUT_MS = 5 * 60 * 1000; // 5 minutes

interface PinRate { count: number; lockedUntil: number; }

function getPinRate(): PinRate {
  try {
    const raw = localStorage.getItem(PIN_RATE_KEY);
    return raw ? JSON.parse(raw) : { count: 0, lockedUntil: 0 };
  } catch { return { count: 0, lockedUntil: 0 }; }
}
function bumpPinRate(): PinRate {
  const cur   = getPinRate();
  const count = cur.count + 1;
  const lockedUntil = count >= PIN_MAX_TRIES ? Date.now() + PIN_LOCKOUT_MS : 0;
  const next  = { count, lockedUntil };
  try { localStorage.setItem(PIN_RATE_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  return next;
}
function resetPinRate(): void {
  try { localStorage.removeItem(PIN_RATE_KEY); } catch { /* ignore */ }
}

/* ── Helpers ── */
function getPin(): string {
  try { return localStorage.getItem(PIN_KEY) ?? DEFAULT_PIN; } catch { return DEFAULT_PIN; }
}
function savePin(pin: string) {
  try { localStorage.setItem(PIN_KEY, pin); } catch { /* ignore */ }
}
function getMaint(): boolean {
  try { return localStorage.getItem(MAINT_KEY) === '1'; } catch { return false; }
}
function saveMaint(v: boolean) {
  try { localStorage.setItem(MAINT_KEY, v ? '1' : '0'); } catch { /* ignore */ }
}
function getSuspended(): string[] {
  try { return JSON.parse(localStorage.getItem(SUSPEND_KEY) ?? '[]'); } catch { return []; }
}
function setSuspended(ids: string[]) {
  try { localStorage.setItem(SUSPEND_KEY, JSON.stringify(ids)); } catch { /* ignore */ }
}

type LogCategory = 'auth' | 'promo' | 'user' | 'system' | 'settings';
interface LogEntry { time: string; event: string; user: string; category: LogCategory; }

function getLogs(): LogEntry[] {
  try {
    const raw = typeof window !== 'undefined' ? sessionStorage.getItem(LOGS_KEY) : null;
    return raw ? (JSON.parse(raw) as LogEntry[]) : [];
  } catch { return []; }
}
function appendLog(event: string, category: LogCategory = 'system', user = 'Super-Admin') {
  try {
    const logs = getLogs();
    logs.unshift({ time: new Date().toLocaleTimeString(), event, user, category });
    sessionStorage.setItem(LOGS_KEY, JSON.stringify(logs.slice(0, 200)));
  } catch { /* ignore */ }
}

const INPUT =
  'w-full border border-slate-200 rounded-xl px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-violet-500/20 focus:border-violet-500 transition-all';

/** Weak PINs that must be rejected. */
function isWeakPin(p: string): boolean {
  if (p === DEFAULT_PIN) return true;
  if (/^(.)\1+$/.test(p)) return true;                           // all same digit e.g. 0000
  const digits = p.split('').map(Number);
  const isSeq = digits.every((d, i) => i === 0 || d === digits[i - 1] + 1);
  const isRevSeq = digits.every((d, i) => i === 0 || d === digits[i - 1] - 1);
  return isSeq || isRevSeq;                                      // 1234 / 4321
}

/* ─────────────────────────────────────────────────────────────
   PIN GATE
───────────────────────────────────────────────────────────── */
function PinGate({ onUnlock }: { onUnlock: () => void }) {
  const { t, lang, toggle } = useLang();
  const sa = t.superAdmin;
  const [pin, setPin] = useState('');
  const [err, setErr] = useState('');
  // Forced PIN-change flow — triggered when the current PIN is still the default
  const [forcedChange, setForcedChange] = useState(false);
  const [newPin,       setNewPin]       = useState('');
  const [confirmPin,   setConfirmPin]   = useState('');
  const [changeErr,    setChangeErr]    = useState('');

  const unlock = () => {
    const rl = getPinRate();
    if (rl.lockedUntil && Date.now() < rl.lockedUntil) {
      const mins = Math.ceil((rl.lockedUntil - Date.now()) / 60_000);
      setErr(lang === 'ar'
        ? `تم تجاوز عدد المحاولات. أعد المحاولة بعد ${mins} دقيقة.`
        : `Too many attempts. Locked for ${mins} more minute${mins !== 1 ? 's' : ''}.`);
      setPin('');
      return;
    }

    if (pin === getPin()) {
      resetPinRate();
      // Force PIN change if the default is still in use
      const storedPin = localStorage.getItem(PIN_KEY);
      if (!storedPin || storedPin === DEFAULT_PIN) {
        setForcedChange(true);
        setPin('');
        return;
      }
      onUnlock();
    } else {
      const next      = bumpPinRate();
      const remaining = PIN_MAX_TRIES - next.count;
      if (next.lockedUntil) {
        setErr(lang === 'ar' ? 'تم قفل الوصول لمدة 5 دقائق.' : 'Access locked for 5 minutes.');
      } else {
        setErr(`${sa.pinError} (${remaining} attempt${remaining !== 1 ? 's' : ''} left)`);
      }
      setPin('');
    }
  };

  const commitNewPin = () => {
    setChangeErr('');
    if (newPin.length < 4) {
      setChangeErr(lang === 'ar' ? 'يجب أن يكون الرقم السري 4 أحرف على الأقل.' : 'PIN must be at least 4 characters.');
      return;
    }
    if (isWeakPin(newPin)) {
      setChangeErr(lang === 'ar' ? 'رقم السري ضعيف جداً. اختر رقماً أصعب.' : 'PIN is too weak. Choose a harder one.');
      return;
    }
    if (newPin !== confirmPin) {
      setChangeErr(lang === 'ar' ? 'الرقمان السريان غير متطابقين.' : 'PINs do not match.');
      return;
    }
    savePin(newPin);
    onUnlock();
  };

  if (forcedChange) {
    return (
      <div role="main" className="min-h-screen bg-gradient-to-br from-slate-950 via-slate-900 to-slate-800 flex items-center justify-center p-6"
        dir={lang === 'ar' ? 'rtl' : 'ltr'}>
        <div className="absolute top-0 start-0 w-80 h-80 bg-amber-600/10 rounded-full blur-3xl pointer-events-none" />
        <div className="absolute bottom-0 end-0 w-64 h-64 bg-red-600/10 rounded-full blur-3xl pointer-events-none" />
        <div className="relative w-full max-w-xs">
          <div className="flex justify-end mb-4">
            <button onClick={toggle} className="px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-bold border border-white/20">
              {lang === 'ar' ? 'English' : 'عربي'}
            </button>
          </div>
          <div className="text-center mb-6">
            <div className="w-16 h-16 rounded-2xl flex items-center justify-center mx-auto mb-4 bg-amber-500">
              <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>
                <line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>
              </svg>
            </div>
            <h1 className="text-xl font-extrabold text-white">
              {lang === 'ar' ? 'يجب تغيير الرقم السري' : 'PIN Change Required'}
            </h1>
            <p className="text-amber-300 text-sm mt-2">
              {lang === 'ar'
                ? 'لا يزال الرقم السري الافتراضي مستخدماً. يجب تغييره قبل المتابعة.'
                : 'The default PIN is still active. You must change it before proceeding.'}
            </p>
          </div>
          <div className="bg-white rounded-3xl p-8 shadow-2xl space-y-4">
            <div>
              <label className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-1.5 block">
                {lang === 'ar' ? 'الرقم السري الجديد' : 'New PIN'}
              </label>
              <input type="password" value={newPin}
                onChange={e => { setNewPin(e.target.value); setChangeErr(''); }}
                onKeyDown={e => e.key === 'Enter' && commitNewPin()}
                placeholder="••••"
                className={INPUT + ' text-center text-2xl tracking-widest font-mono'}
                style={{ direction: 'ltr' }} autoFocus />
            </div>
            <div>
              <label className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-1.5 block">
                {lang === 'ar' ? 'تأكيد الرقم السري' : 'Confirm PIN'}
              </label>
              <input type="password" value={confirmPin}
                onChange={e => { setConfirmPin(e.target.value); setChangeErr(''); }}
                onKeyDown={e => e.key === 'Enter' && commitNewPin()}
                placeholder="••••"
                className={INPUT + ' text-center text-2xl tracking-widest font-mono'}
                style={{ direction: 'ltr' }} />
            </div>
            {changeErr && <p className="text-xs text-red-500 font-semibold text-center">{changeErr}</p>}
            <button onClick={commitNewPin}
              className="w-full py-3 rounded-xl text-sm font-bold text-white hover:opacity-90 shadow-lg"
              style={{ background: 'linear-gradient(135deg,#D97706,#B45309)' }}>
              {lang === 'ar' ? 'حفظ الرقم السري والمتابعة' : 'Save PIN & Continue'}
            </button>
            <p className="text-[11px] text-slate-400 text-center">
              {lang === 'ar'
                ? 'لا يُسمح بالأرقام السرية الضعيفة مثل 1234 أو 0000'
                : 'Weak PINs like 1234 or 0000 are not allowed'}
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div role="main" className="min-h-screen bg-gradient-to-br from-slate-950 via-slate-900 to-slate-800 flex items-center justify-center p-6"
      dir={lang === 'ar' ? 'rtl' : 'ltr'}>
      <div className="absolute top-0 start-0 w-80 h-80 bg-violet-600/10 rounded-full blur-3xl pointer-events-none" />
      <div className="absolute bottom-0 end-0 w-64 h-64 bg-indigo-600/10 rounded-full blur-3xl pointer-events-none" />
      <div className="relative w-full max-w-xs">
        <div className="flex justify-end mb-4">
          <button onClick={toggle} className="px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-bold border border-white/20">
            {lang === 'ar' ? 'English' : 'عربي'}
          </button>
        </div>
        <div className="text-center mb-6">
          <div className="w-16 h-16 rounded-2xl flex items-center justify-center mx-auto mb-4"
            style={{ background: 'linear-gradient(135deg,#7C3AED,#4F46E5)' }}>
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
            </svg>
          </div>
          <h1 className="text-2xl font-extrabold text-white">{sa.pinTitle}</h1>
          <p className="text-slate-400 text-sm mt-1">{sa.pinDesc}</p>
        </div>
        <div className="bg-white rounded-3xl p-8 shadow-2xl space-y-4">
          <input type="password" value={pin}
            onChange={e => { setPin(e.target.value); setErr(''); }}
            onKeyDown={e => e.key === 'Enter' && unlock()}
            placeholder={sa.pinPlaceholder}
            className={INPUT + ' text-center text-2xl tracking-widest font-mono'}
            style={{ direction: 'ltr' }} autoFocus />
          {err && <p className="text-xs text-red-500 font-semibold text-center">{err}</p>}
          <button onClick={unlock}
            className="w-full py-3 rounded-xl text-sm font-bold text-white hover:opacity-90 shadow-lg"
            style={{ background: 'linear-gradient(135deg,#7C3AED,#4F46E5)' }}>
            {sa.pinBtn}
          </button>
          <p className="text-[11px] text-slate-400 text-center">{sa.pinDefault}</p>
        </div>
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────────────────────
   PROMO CODE MANAGER
───────────────────────────────────────────────────────────── */
function PromoManager() {
  const { t, lang } = useLang();
  const sa = t.superAdmin;
  const [codes, setCodes]       = useState<PromoCode[]>([]);
  const [editing, setEditing]   = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [form, setForm]         = useState({ code: '', discount: 20, maxUses: 0, expiresAt: '', description: '', active: true });

  const reload = useCallback(() => setCodes(getPromoCodes()), []);
  useEffect(() => { reload(); }, [reload]);

  const resetForm = () => setForm({ code: '', discount: 20, maxUses: 0, expiresAt: '', description: '', active: true });

  const handleCreate = () => {
    try {
      createPromoCode({ code: form.code, discount: form.discount, maxUses: form.maxUses,
        expiresAt: form.expiresAt || null, description: form.description, active: form.active });
      appendLog(`Created promo: ${form.code.toUpperCase()}`, 'promo');
      reload(); setCreating(false); resetForm();
    } catch (e) { alert((e as Error).message); }
  };

  const handleSaveEdit = () => {
    if (!editing) return;
    updatePromoCode(editing, { discount: form.discount, maxUses: form.maxUses,
      expiresAt: form.expiresAt || null, description: form.description, active: form.active });
    appendLog(`Updated promo: ${editing}`, 'promo');
    reload(); setEditing(null); resetForm();
  };

  const handleDelete = (code: string) => {
    if (!confirm(sa.promoConfirmDel)) return;
    deletePromoCode(code);
    appendLog(`Deleted promo: ${code}`, 'promo');
    reload();
  };

  const FormFields = () => (
    <div className="grid grid-cols-2 gap-3 mt-3">
      {editing === null && (
        <div className="col-span-2">
          <label className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-1 block">{sa.promoCodeLabel}</label>
          <input value={form.code} onChange={e => setForm(f => ({ ...f, code: e.target.value.toUpperCase() }))}
            placeholder="MYCODE2026" className={INPUT} style={{ fontFamily: 'monospace', direction: 'ltr' }} />
        </div>
      )}
      <div>
        <label className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-1 block">{sa.promoDiscLabel}</label>
        <input type="number" min="1" max="100" value={form.discount}
          onChange={e => setForm(f => ({ ...f, discount: +e.target.value }))} className={INPUT} style={{ direction: 'ltr' }} />
      </div>
      <div>
        <label className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-1 block">{sa.promoMaxLabel}</label>
        <input type="number" min="0" value={form.maxUses}
          onChange={e => setForm(f => ({ ...f, maxUses: +e.target.value }))} className={INPUT} style={{ direction: 'ltr' }} />
      </div>
      <div>
        <label className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-1 block">{sa.promoExpLabel}</label>
        <input type="date" value={form.expiresAt}
          onChange={e => setForm(f => ({ ...f, expiresAt: e.target.value }))} className={INPUT} style={{ direction: 'ltr' }} />
      </div>
      <div>
        <label className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-1 block">{sa.promoDescLabel}</label>
        <input value={form.description} onChange={e => setForm(f => ({ ...f, description: e.target.value }))} className={INPUT} />
      </div>
      <div className="col-span-2 flex items-center gap-2">
        <input type="checkbox" id="active-cb" checked={form.active}
          onChange={e => setForm(f => ({ ...f, active: e.target.checked }))} className="w-4 h-4 accent-violet-600" />
        <label htmlFor="active-cb" className="text-sm font-semibold text-slate-700">{sa.promoActiveLabel}</label>
      </div>
      <div className="col-span-2 flex gap-2 pt-1">
        <button onClick={editing ? handleSaveEdit : handleCreate}
          className="px-4 py-2 rounded-xl text-sm font-bold text-white hover:opacity-90"
          style={{ background: 'linear-gradient(135deg,#7C3AED,#4F46E5)' }}>
          {sa.promoSave}
        </button>
        <button onClick={() => { setCreating(false); setEditing(null); resetForm(); }}
          className="px-4 py-2 rounded-xl text-sm font-bold text-slate-500 bg-slate-100 hover:bg-slate-200">
          {sa.promoCancel}
        </button>
      </div>
    </div>
  );

  return (
    <div dir={lang === 'ar' ? 'rtl' : 'ltr'}>
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-lg font-extrabold text-slate-900">{sa.promoTitle}</h2>
        <button onClick={() => { setCreating(true); setEditing(null); resetForm(); }}
          className="px-4 py-2 rounded-xl text-sm font-bold text-white hover:opacity-90"
          style={{ background: 'linear-gradient(135deg,#7C3AED,#4F46E5)' }}>
          {sa.promoNew}
        </button>
      </div>
      {creating && (
        <div className="card p-5 mb-4 border-2 border-violet-200 bg-violet-50/50">
          <FormFields />
        </div>
      )}
      <div className="overflow-x-auto rounded-2xl border border-slate-100">
        <table className="w-full text-sm" style={{ direction: lang === 'ar' ? 'rtl' : 'ltr' }}>
          <thead>
            <tr className="bg-slate-50">
              {[sa.promoCode, sa.promoDiscount, sa.promoMaxUses, sa.promoUsed, sa.promoExpires, sa.promoDescLabel, sa.promoStatus, sa.promoActions].map(h => (
                <th key={h} className="px-4 py-3 text-xs font-bold text-slate-400 uppercase tracking-wider text-start whitespace-nowrap">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-50">
            {codes.map(c => (
              <tr key={c.code}>
                {editing === c.code ? (
                  <td colSpan={8} className="px-4 py-3"><FormFields /></td>
                ) : (
                  <>
                    <td className="px-4 py-3 font-mono font-bold text-violet-700">{c.code}</td>
                    <td className="px-4 py-3 font-bold text-emerald-600">{c.discount}%</td>
                    <td className="px-4 py-3 text-slate-600">{c.maxUses === 0 ? <span className="italic text-slate-400">{sa.promoUnlimited}</span> : c.maxUses}</td>
                    <td className="px-4 py-3">
                      <span className="font-bold text-slate-800">{c.usedCount}</span>
                      {c.maxUses > 0 && (
                        <span className="text-slate-400 text-xs ms-1">/ {c.maxUses}</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-slate-600" style={{ direction: 'ltr' }}>{c.expiresAt ?? <span className="italic text-slate-400">{sa.promoNever}</span>}</td>
                    <td className="px-4 py-3 text-slate-500 max-w-[120px] truncate">{c.description}</td>
                    <td className="px-4 py-3">
                      <span className={`badge ${c.active ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>
                        {c.active ? sa.promoActive : sa.promoInactive}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2">
                        <button onClick={() => { setEditing(c.code); setForm({ code: c.code, discount: c.discount, maxUses: c.maxUses, expiresAt: c.expiresAt ?? '', description: c.description, active: c.active }); }}
                          className="text-xs font-bold text-blue-600 hover:text-blue-800">{sa.promoEdit}</button>
                        <button onClick={() => handleDelete(c.code)}
                          className="text-xs font-bold text-red-500 hover:text-red-700">{sa.promoDelete}</button>
                      </div>
                    </td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────────────────────
   BUSINESS INTELLIGENCE + USER MANAGEMENT
───────────────────────────────────────────────────────────── */
function BIPanel() {
  const { t, lang } = useLang();
  const sa = t.superAdmin;

  const [accounts, setAccounts] = useState(() => getStagingAccountSummaries());
  const [suspended, setSuspendedState] = useState<string[]>(() => getSuspended());
  const [actionMsg, setActionMsg] = useState('');

  const totalUnits = accounts.reduce((s, a) => s + a.unitCount, 0);
  const planColors: Record<string, string> = {
    Basic: '#64748B', Pro: '#3B82F6', Enterprise: '#8B5CF6', '': '#94A3B8',
  };

  const toggleSuspend = (id: string, name: string) => {
    const next = suspended.includes(id)
      ? suspended.filter(x => x !== id)
      : [...suspended, id];
    setSuspendedState(next);
    setSuspended(next);
    const action = suspended.includes(id) ? 'Unsuspended' : 'Suspended';
    appendLog(`${action} account: ${name}`, 'user');
    setActionMsg(`${action}: ${name}`);
    setTimeout(() => setActionMsg(''), 3000);
  };

  const handleVerify = (name: string) => {
    appendLog(`Verified account: ${name}`, 'user');
    setActionMsg(`Verified: ${name}`);
    setTimeout(() => setActionMsg(''), 3000);
  };

  return (
    <div dir={lang === 'ar' ? 'rtl' : 'ltr'}>
      <h2 className="text-lg font-extrabold text-slate-900 mb-4">{sa.biTitle}</h2>

      {/* KPI cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mb-6">
        {[
          { label: sa.biTotal,   value: accounts.length, color: '#7C3AED' },
          { label: sa.biUnits,   value: totalUnits,       color: '#3B82F6' },
          { label: sa.biStaging, value: accounts.length,  color: '#6366F1' },
          { label: sa.biProd,    value: 0,                color: '#10B981' },
        ].map(k => (
          <div key={k.label} className="card p-4">
            <p className="text-2xl font-extrabold" style={{ color: k.color }}>{k.value}</p>
            <p className="text-xs text-slate-500 font-semibold mt-1">{k.label}</p>
          </div>
        ))}
      </div>

      {actionMsg && (
        <div className="mb-4 px-4 py-2 bg-violet-50 border border-violet-200 rounded-xl text-sm text-violet-700 font-semibold">
          {actionMsg}
        </div>
      )}

      {/* Accounts table with User Management */}
      {accounts.length === 0 ? (
        <div className="card p-12 text-center">
          <p className="text-slate-400 font-semibold">{sa.biNoAccounts}</p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-slate-100">
          <table className="w-full text-sm" style={{ direction: lang === 'ar' ? 'rtl' : 'ltr' }}>
            <thead>
              <tr className="bg-slate-50">
                {[sa.biCompany, sa.biEmail, sa.biPlan, sa.biUnitsCol, sa.biPromo, sa.biJoined, sa.userStatus, sa.promoActions].map(h => (
                  <th key={h} className="px-4 py-3 text-xs font-bold text-slate-400 uppercase tracking-wider text-start whitespace-nowrap">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-50">
              {accounts.map(a => {
                const isSuspended = suspended.includes(a.id);
                return (
                  <tr key={a.id} className={`hover:bg-slate-50/50 ${isSuspended ? 'opacity-60' : ''}`}>
                    <td className="px-4 py-3 font-semibold text-slate-800">{a.companyName}</td>
                    <td className="px-4 py-3 text-slate-500 text-xs" style={{ direction: 'ltr' }}>{a.email}</td>
                    <td className="px-4 py-3">
                      <span className="badge text-white text-[11px]" style={{ background: planColors[a.plan] ?? '#94A3B8' }}>
                        {a.plan}
                      </span>
                    </td>
                    <td className="px-4 py-3 font-bold text-center" style={{ color: '#3B82F6' }}>{a.unitCount}</td>
                    <td className="px-4 py-3 font-mono text-xs text-violet-700">{a.promoCode || '—'}</td>
                    <td className="px-4 py-3 text-slate-400 text-xs" style={{ direction: 'ltr' }}>{a.createdAt.slice(0, 10)}</td>
                    <td className="px-4 py-3">
                      <span className={`badge text-[11px] ${isSuspended ? 'bg-red-100 text-red-700' : 'bg-emerald-100 text-emerald-700'}`}>
                        {isSuspended ? sa.userSuspended : sa.userActive}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2">
                        <button
                          onClick={() => toggleSuspend(a.id, a.companyName)}
                          className={`text-xs font-bold transition-colors ${isSuspended ? 'text-emerald-600 hover:text-emerald-800' : 'text-red-500 hover:text-red-700'}`}>
                          {isSuspended ? '↑ Restore' : sa.userSuspend}
                        </button>
                        <button
                          onClick={() => handleVerify(a.companyName)}
                          className="text-xs font-bold text-blue-600 hover:text-blue-800">
                          {sa.userVerify}
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/* ─────────────────────────────────────────────────────────────
   REVENUE ANALYTICS
───────────────────────────────────────────────────────────── */
function RevenuePanel() {
  const { t, lang } = useLang();
  const sa = t.superAdmin;

  const codes = getPromoCodes();
  const accounts = getStagingAccountSummaries();

  // Plan-level revenue simulation: count accounts per plan × plan price
  const PLAN_PRICES: Record<string, number> = { Basic: 149, Pro: 349, Enterprise: 799 };
  const planBreakdown = ['Basic', 'Pro', 'Enterprise'].map(plan => {
    const count = accounts.filter(a => a.plan === plan).length;
    return { plan, count, revenue: count * (PLAN_PRICES[plan] ?? 0) };
  });
  const totalMRR = planBreakdown.reduce((s, p) => s + p.revenue, 0);
  const totalPromoUses = codes.reduce((s, c) => s + c.usedCount, 0);
  const avgDiscount = codes.length > 0
    ? Math.round(codes.reduce((s, c) => s + c.discount, 0) / codes.length)
    : 0;

  // Bar chart max value
  const maxRevenue = Math.max(...MONTHLY_REVENUE.map(m => m.revenue), 1);
  const PLAN_COLORS: Record<string, string> = { Basic: '#64748B', Pro: '#3B82F6', Enterprise: '#8B5CF6' };
  const maxPlan = Math.max(...planBreakdown.map(p => p.revenue), 1);

  return (
    <div dir={lang === 'ar' ? 'rtl' : 'ltr'}>
      <h2 className="text-lg font-extrabold text-slate-900 mb-4">{sa.revTitle}</h2>

      {/* KPI strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-4 mb-6">
        <div className="card p-4">
          <p className="text-xs text-slate-400 font-bold uppercase tracking-wider">{sa.revMRR}</p>
          <p className="text-2xl font-extrabold text-violet-700 mt-1" style={{ direction: 'ltr' }}>
            SAR {totalMRR.toLocaleString()}
          </p>
        </div>
        <div className="card p-4">
          <p className="text-xs text-slate-400 font-bold uppercase tracking-wider">{sa.revTotal}</p>
          <p className="text-2xl font-extrabold text-blue-700 mt-1" style={{ direction: 'ltr' }}>
            SAR {(totalMRR * 3).toLocaleString()}
          </p>
          <p className="text-[10px] text-slate-400 mt-0.5">3-month estimate</p>
        </div>
        <div className="card p-4">
          <p className="text-xs text-slate-400 font-bold uppercase tracking-wider">{sa.revAvgDiscount}</p>
          <p className="text-2xl font-extrabold text-emerald-700 mt-1">{avgDiscount}%</p>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* Monthly revenue bar chart (portfolio data) */}
        <div className="card p-5">
          <p className="text-sm font-extrabold text-slate-700 mb-4">
            {lang === 'ar' ? 'الإيرادات الشهرية للمحفظة' : 'Portfolio Monthly Revenue'}
          </p>
          <div className="space-y-2" style={{ direction: 'ltr' }}>
            {MONTHLY_REVENUE.map(m => (
              <div key={m.month} className="flex items-center gap-3">
                <span className="text-xs font-semibold text-slate-500 w-8 flex-shrink-0">{m.month}</span>
                <div className="flex-1 h-5 bg-slate-100 rounded-lg overflow-hidden">
                  <div
                    className="h-full rounded-lg transition-all duration-500"
                    style={{
                      width: `${Math.round((m.revenue / maxRevenue) * 100)}%`,
                      background: 'linear-gradient(90deg,#7C3AED,#4F46E5)',
                    }}
                  />
                </div>
                <span className="text-xs font-bold text-slate-700 w-20 text-end">
                  SAR {(m.revenue / 1000).toFixed(0)}k
                </span>
              </div>
            ))}
          </div>
        </div>

        {/* Revenue by plan */}
        <div className="card p-5">
          <p className="text-sm font-extrabold text-slate-700 mb-4">{sa.revByPlan}</p>
          {accounts.length === 0 ? (
            <div className="flex items-center justify-center h-36">
              <p className="text-slate-400 text-sm">{sa.revNoData}</p>
            </div>
          ) : (
            <div className="space-y-4">
              {planBreakdown.map(p => (
                <div key={p.plan}>
                  <div className="flex justify-between items-center mb-1">
                    <span className="text-xs font-bold text-slate-600">{p.plan}</span>
                    <div className="text-end">
                      <span className="text-xs font-bold text-slate-800" style={{ direction: 'ltr' }}>
                        SAR {p.revenue.toLocaleString()}
                      </span>
                      <span className="text-[10px] text-slate-400 ms-1">({p.count} acct)</span>
                    </div>
                  </div>
                  <div className="h-4 bg-slate-100 rounded-lg overflow-hidden" style={{ direction: 'ltr' }}>
                    <div
                      className="h-full rounded-lg transition-all duration-500"
                      style={{
                        width: `${maxPlan > 0 ? Math.round((p.revenue / maxPlan) * 100) : 0}%`,
                        background: PLAN_COLORS[p.plan] ?? '#94A3B8',
                      }}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Promo usage strip */}
          <div className="mt-5 pt-4 border-t border-slate-100">
            <p className="text-sm font-extrabold text-slate-700 mb-3">{sa.revPromoUsage}</p>
            <div className="space-y-2">
              {codes.slice(0, 5).map(c => (
                <div key={c.code} className="flex items-center gap-3" style={{ direction: 'ltr' }}>
                  <span className="text-xs font-mono font-bold text-violet-700 w-24 truncate">{c.code}</span>
                  <div className="flex-1 h-4 bg-slate-100 rounded-lg overflow-hidden">
                    <div
                      className="h-full rounded-lg bg-violet-500 transition-all duration-500"
                      style={{
                        width: c.maxUses > 0
                          ? `${Math.round((c.usedCount / c.maxUses) * 100)}%`
                          : c.usedCount > 0 ? '40%' : '0%',
                      }}
                    />
                  </div>
                  <span className="text-xs font-bold text-slate-600 w-10 text-end">
                    {c.usedCount}
                    {c.maxUses > 0 ? `/${c.maxUses}` : ''}
                  </span>
                </div>
              ))}
              {codes.length === 0 && (
                <p className="text-xs text-slate-400 text-center py-2">{sa.revNoData}</p>
              )}
            </div>
            <p className="text-xs text-slate-400 mt-3">
              {lang === 'ar' ? `إجمالي الاستخدامات: ${totalPromoUses}` : `Total redemptions: ${totalPromoUses}`}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────────────────────
   SYSTEM HEALTH MONITOR
───────────────────────────────────────────────────────────── */
const CHANNELS_HEALTH = [
  {
    name: 'Booking.com',
    color: '#003580',
    bg: '#EEF2FF',
    uptime: 99.8,
    lastSync: '2 min ago',
    latency: 148,
    status: 'online' as const,
    endpoint: 'connectivity-authentication.booking.com',
    method: 'Token-based auth (OAuth)',
    dailyRequests: 1240,
  },
  {
    name: 'Airbnb',
    color: '#FF385C',
    bg: '#FFF1F2',
    uptime: 99.5,
    lastSync: '5 min ago',
    latency: 212,
    status: 'online' as const,
    endpoint: 'api.airbnb.com/v2',
    method: 'OAuth 2.0 + Webhooks',
    dailyRequests: 870,
  },
  {
    name: 'Gathern',
    color: '#00A651',
    bg: '#F0FDF4',
    uptime: 98.2,
    lastSync: '47 sec ago',
    latency: 334,
    status: 'online' as const,
    endpoint: 'api.gathern.co/v1',
    method: 'REST/JSON polling (120s)',
    dailyRequests: 620,
  },
  {
    name: 'SPL National Address',
    color: '#F59E0B',
    bg: '#FFFBEB',
    uptime: 97.1,
    lastSync: '18 min ago',
    latency: 480,
    status: 'degraded' as const,
    endpoint: 'apina.address.gov.sa',
    method: 'REST + API Key',
    dailyRequests: 44,
  },
];

function HealthPanel() {
  const { t, lang } = useLang();
  const sa = t.superAdmin;

  const [ping, setPing] = useState<Record<string, number>>({});
  const [simulating, setSimulating] = useState(false);

  const runPingTest = async () => {
    setSimulating(true);
    await new Promise(r => setTimeout(r, 1200));
    const results: Record<string, number> = {};
    CHANNELS_HEALTH.forEach(ch => {
      results[ch.name] = ch.latency + Math.round((Math.random() - 0.5) * 60);
    });
    setPing(results);
    appendLog('System health ping test completed', 'system');
    setSimulating(false);
  };

  const STATUS_COLOR: Record<string, string> = {
    online:   'bg-emerald-100 text-emerald-700',
    degraded: 'bg-amber-100 text-amber-700',
    offline:  'bg-red-100 text-red-700',
  };
  const STATUS_DOT: Record<string, string> = {
    online:   'bg-emerald-500',
    degraded: 'bg-amber-500',
    offline:  'bg-red-500',
  };
  const STATUS_LABEL: Record<string, string> = {
    online:   sa.healthOnline,
    degraded: sa.healthDegraded,
    offline:  sa.healthOffline,
  };

  const avgUptime = Math.round(CHANNELS_HEALTH.reduce((s, c) => s + c.uptime, 0) / CHANNELS_HEALTH.length * 10) / 10;
  const avgLatency = Math.round(CHANNELS_HEALTH.reduce((s, c) => s + c.latency, 0) / CHANNELS_HEALTH.length);

  return (
    <div dir={lang === 'ar' ? 'rtl' : 'ltr'}>
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-lg font-extrabold text-slate-900">{sa.healthTitle}</h2>
        <button
          onClick={runPingTest}
          disabled={simulating}
          className="px-4 py-2 rounded-xl text-sm font-bold text-white hover:opacity-90 disabled:opacity-50 transition-all flex items-center gap-2"
          style={{ background: 'linear-gradient(135deg,#7C3AED,#4F46E5)' }}
        >
          {simulating ? (
            <>
              <span className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
              {lang === 'ar' ? 'جارٍ الاختبار…' : 'Testing…'}
            </>
          ) : (
            <>
              <span>⚡</span>
              {lang === 'ar' ? 'اختبار فوري' : 'Run Ping Test'}
            </>
          )}
        </button>
      </div>

      {/* Overall health KPIs */}
      <div className="grid grid-cols-3 gap-4 mb-6">
        <div className="card p-4 text-center">
          <div className="w-10 h-10 rounded-xl bg-emerald-100 flex items-center justify-center mx-auto mb-2">
            <span className="text-lg">✓</span>
          </div>
          <p className="text-xl font-extrabold text-emerald-700">{avgUptime}%</p>
          <p className="text-xs text-slate-500 font-semibold mt-0.5">{lang === 'ar' ? 'وسط وقت التشغيل' : 'Avg Uptime'}</p>
        </div>
        <div className="card p-4 text-center">
          <div className="w-10 h-10 rounded-xl bg-blue-100 flex items-center justify-center mx-auto mb-2">
            <span className="text-lg">⚡</span>
          </div>
          <p className="text-xl font-extrabold text-blue-700" style={{ direction: 'ltr' }}>{avgLatency} ms</p>
          <p className="text-xs text-slate-500 font-semibold mt-0.5">{lang === 'ar' ? 'وسط زمن الاستجابة' : 'Avg Latency'}</p>
        </div>
        <div className="card p-4 text-center">
          <div className="w-10 h-10 rounded-xl bg-violet-100 flex items-center justify-center mx-auto mb-2">
            <span className="text-lg">🔗</span>
          </div>
          <p className="text-xl font-extrabold text-violet-700">{CHANNELS_HEALTH.filter(c => c.status === 'online').length}/{CHANNELS_HEALTH.length}</p>
          <p className="text-xs text-slate-500 font-semibold mt-0.5">{lang === 'ar' ? 'القنوات المتصلة' : 'Channels Online'}</p>
        </div>
      </div>

      {/* Per-channel health cards */}
      <div className="space-y-3">
        {CHANNELS_HEALTH.map(ch => {
          const liveLatency = ping[ch.name] ?? ch.latency;
          return (
            <div key={ch.name} className="card p-5">
              <div className="flex items-start gap-4">
                {/* Logo dot */}
                <div className="w-11 h-11 rounded-xl flex items-center justify-center flex-shrink-0"
                  style={{ background: ch.bg }}>
                  <div className="w-6 h-6 rounded-full" style={{ background: ch.color }} />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-1 flex-wrap">
                    <span className="font-extrabold text-slate-900">{ch.name}</span>
                    <span className={`badge text-[11px] flex items-center gap-1.5 ${STATUS_COLOR[ch.status]}`}>
                      <span className={`w-1.5 h-1.5 rounded-full ${STATUS_DOT[ch.status]}`} />
                      {STATUS_LABEL[ch.status]}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-400 font-mono mb-3" style={{ direction: 'ltr' }}>{ch.endpoint}</p>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <div>
                      <p className="text-[10px] text-slate-400 font-bold uppercase tracking-wider">{sa.healthUptime}</p>
                      <p className="text-sm font-bold text-slate-800 mt-0.5">{ch.uptime}%</p>
                    </div>
                    <div>
                      <p className="text-[10px] text-slate-400 font-bold uppercase tracking-wider">{sa.healthLatency}</p>
                      <p className="text-sm font-bold mt-0.5" style={{ color: liveLatency < 200 ? '#10B981' : liveLatency < 400 ? '#F59E0B' : '#EF4444', direction: 'ltr' }}>
                        {liveLatency} ms
                      </p>
                    </div>
                    <div>
                      <p className="text-[10px] text-slate-400 font-bold uppercase tracking-wider">{sa.healthLastSync}</p>
                      <p className="text-sm font-bold text-slate-800 mt-0.5">{ch.lastSync}</p>
                    </div>
                    <div>
                      <p className="text-[10px] text-slate-400 font-bold uppercase tracking-wider">{lang === 'ar' ? 'طلبات اليوم' : 'Daily Requests'}</p>
                      <p className="text-sm font-bold text-slate-800 mt-0.5" style={{ direction: 'ltr' }}>{ch.dailyRequests.toLocaleString()}</p>
                    </div>
                  </div>
                  {/* Uptime bar */}
                  <div className="mt-3 h-1.5 bg-slate-100 rounded-full overflow-hidden" style={{ direction: 'ltr' }}>
                    <div className="h-full rounded-full transition-all duration-700"
                      style={{ width: `${ch.uptime}%`, background: ch.uptime > 99 ? '#10B981' : ch.uptime > 97 ? '#F59E0B' : '#EF4444' }} />
                  </div>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────────────────────
   ACTIVITY LOGS (enhanced)
───────────────────────────────────────────────────────────── */
const CAT_STYLE: Record<LogCategory, { badge: string; icon: string }> = {
  auth:     { badge: 'bg-blue-100 text-blue-700',   icon: '🔐' },
  promo:    { badge: 'bg-violet-100 text-violet-700', icon: '🏷️' },
  user:     { badge: 'bg-amber-100 text-amber-700',  icon: '👤' },
  system:   { badge: 'bg-slate-100 text-slate-600',  icon: '⚙️' },
  settings: { badge: 'bg-emerald-100 text-emerald-700', icon: '🔧' },
};

/* ─────────────────────────────────────────────────────────────
   TRANSACTIONS PANEL
───────────────────────────────────────────────────────────── */
function TransactionsPanel() {
  const { t, lang } = useLang();
  const tx = t.transactions;
  const [records, setRecords] = useState<TransactionRecord[]>([]);
  const [filter, setFilter] = useState<'all' | TxStatus>('all');
  const [cleared, setCleared] = useState(false);

  useEffect(() => { setRecords(getTransactions()); }, []);

  const filtered = filter === 'all' ? records : records.filter(r => r.status === filter);

  const stats = {
    total:  records.length,
    paid:   records.filter(r => r.status === 'paid').length,
    pending: records.filter(r => r.status === 'pending_payment' || r.status === 'initiated').length,
    failed: records.filter(r => r.status === 'failed').length,
    revenue: records.filter(r => r.status === 'paid').reduce((s, r) => s + r.amountSAR, 0),
  };

  const TYPE_LABEL: Record<string, string> = {
    subscription:   tx.type_subscription,
    booking:        tx.type_booking,
    guest_checkout: tx.type_guest_checkout,
    refund:         tx.type_refund,
  };

  const FILTERS: { key: 'all' | TxStatus; label: string }[] = [
    { key: 'all',             label: tx.filterAll },
    { key: 'paid',            label: tx.filterPaid },
    { key: 'pending_payment', label: tx.filterPending },
    { key: 'failed',          label: tx.filterFailed },
  ];

  function handleClear() {
    clearTransactions();
    setRecords([]);
    setCleared(true);
    setTimeout(() => setCleared(false), 2500);
  }

  return (
    <div className="space-y-6" dir={lang === 'ar' ? 'rtl' : 'ltr'}>
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-extrabold text-slate-900">{tx.title}</h2>
          <p className="text-sm text-slate-400 mt-0.5">{tx.subtitle}</p>
        </div>
        <button
          onClick={handleClear}
          className="px-3 py-1.5 rounded-xl text-xs font-bold border border-red-200 text-red-600 hover:bg-red-50 transition-colors"
        >
          {cleared ? '✓ Cleared' : 'Clear All'}
        </button>
      </div>

      {/* KPI row */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
        {[
          { label: 'Total',   value: stats.total,                                   color: 'text-slate-900', bg: 'bg-white border border-slate-100' },
          { label: tx.filterPaid,    value: stats.paid,                                    color: 'text-emerald-700', bg: 'bg-emerald-50 border border-emerald-100' },
          { label: tx.filterPending, value: stats.pending,                                  color: 'text-amber-700',   bg: 'bg-amber-50 border border-amber-100' },
          { label: tx.filterFailed,  value: stats.failed,                                   color: 'text-red-700',     bg: 'bg-red-50 border border-red-100' },
          { label: 'Revenue', value: `SAR ${stats.revenue.toLocaleString()}`, color: 'text-blue-700', bg: 'bg-blue-50 border border-blue-100' },
        ].map(s => (
          <div key={s.label} className={`rounded-2xl p-4 ${s.bg}`}>
            <p className="text-xs font-semibold text-slate-400 uppercase tracking-wider">{s.label}</p>
            <p className={`text-lg font-extrabold mt-1 ${s.color}`} style={{ direction: 'ltr' }}>{s.value}</p>
          </div>
        ))}
      </div>

      {/* Filter chips */}
      <div className="flex items-center gap-2 flex-wrap">
        {FILTERS.map(f => (
          <button key={f.key} onClick={() => setFilter(f.key)}
            className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all ${
              filter === f.key ? 'bg-violet-700 text-white' : 'bg-slate-100 text-slate-500 hover:bg-slate-200'
            }`}>
            {f.label}
          </button>
        ))}
        <span className="text-xs text-slate-400 ms-auto">{filtered.length} record{filtered.length !== 1 ? 's' : ''}</span>
      </div>

      {/* Table */}
      <div className="card overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full data-table">
            <thead className="bg-slate-50 border-b border-slate-100">
              <tr>
                {[tx.id, tx.type, tx.description, tx.amount, tx.method, tx.status, tx.date].map(h => (
                  <th key={h}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-50">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-16 text-center">
                    <p className="text-slate-300 text-3xl mb-2">💳</p>
                    <p className="text-slate-400 text-sm">{tx.noTx}</p>
                  </td>
                </tr>
              ) : filtered.map(r => (
                <tr key={r.id} className="hover:bg-slate-50/60 transition-colors">
                  <td className="font-mono text-xs text-slate-500">{r.id.slice(0, 18)}…</td>
                  <td>
                    <span className="badge bg-slate-100 text-slate-600 text-[10px]">
                      {TYPE_LABEL[r.type] ?? r.type}
                    </span>
                  </td>
                  <td className="text-xs text-slate-700 max-w-[160px] truncate">{r.description}</td>
                  <td className="font-bold text-slate-900" style={{ direction: 'ltr' }}>
                    SAR {r.amountSAR.toLocaleString()}
                    {r.discountPct ? (
                      <span className="ms-1 text-[10px] font-normal text-emerald-600">
                        (−{r.discountPct}%)
                      </span>
                    ) : null}
                  </td>
                  <td>
                    <span className="text-base">{getTxMethodIcon(r.method)}</span>
                    <span className="text-xs text-slate-500 ms-1">{r.method}</span>
                  </td>
                  <td>
                    <span className={`badge text-[10px] ${getTxStatusStyle(r.status)}`}>
                      {r.status.replace('_', ' ').toUpperCase()}
                    </span>
                  </td>
                  <td className="text-xs text-slate-400 font-mono whitespace-nowrap" style={{ direction: 'ltr' }}>
                    {new Date(r.createdAt).toLocaleDateString()}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {records.length === 0 && (
        <div className="text-center py-8 text-slate-400 text-sm">
          <p>No transactions seeded. Run the app in demo mode to auto-seed sample data.</p>
        </div>
      )}
    </div>
  );
}

function LogsPanel() {
  const { t, lang } = useLang();
  const sa = t.superAdmin;
  const [logs, setLogs]         = useState<LogEntry[]>([]);
  const [catFilter, setCatFilter] = useState<LogCategory | 'all'>('all');

  useEffect(() => { setLogs(getLogs()); }, []);

  const filtered = catFilter === 'all' ? logs : logs.filter(l => l.category === catFilter);
  const cats: Array<LogCategory | 'all'> = ['all', 'auth', 'promo', 'user', 'system', 'settings'];

  const clearLogs = () => {
    try { sessionStorage.removeItem(LOGS_KEY); } catch { /* ignore */ }
    setLogs([]);
  };

  return (
    <div dir={lang === 'ar' ? 'rtl' : 'ltr'}>
      <div className="flex items-center justify-between mb-4 flex-wrap gap-3">
        <h2 className="text-lg font-extrabold text-slate-900">{sa.logsTitle}</h2>
        <button onClick={clearLogs}
          className="px-3 py-1.5 rounded-xl text-xs font-bold text-red-600 border border-red-200 hover:bg-red-50 transition-colors">
          {lang === 'ar' ? 'مسح السجل' : 'Clear Logs'}
        </button>
      </div>

      {/* Category filter chips */}
      <div className="flex gap-2 mb-4 flex-wrap">
        {cats.map(c => (
          <button key={c} onClick={() => setCatFilter(c)}
            className={`px-3 py-1 rounded-lg text-xs font-bold transition-all ${
              catFilter === c
                ? 'bg-violet-600 text-white'
                : 'bg-slate-100 text-slate-500 hover:bg-slate-200'
            }`}>
            {c === 'all' ? (lang === 'ar' ? 'الكل' : 'All') : (
              `${CAT_STYLE[c as LogCategory]?.icon ?? ''} ${c.charAt(0).toUpperCase() + c.slice(1)}`
            )}
          </button>
        ))}
        <span className="text-xs text-slate-400 self-center ms-1">
          {filtered.length} {lang === 'ar' ? 'حدث' : 'events'}
        </span>
      </div>

      {filtered.length === 0 ? (
        <div className="card p-12 text-center">
          <p className="text-slate-400 font-semibold">{sa.logsEmpty}</p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-slate-100">
          <table className="w-full text-sm" style={{ direction: lang === 'ar' ? 'rtl' : 'ltr' }}>
            <thead>
              <tr className="bg-slate-50">
                {[sa.logsTime, lang === 'ar' ? 'الفئة' : 'Category', sa.logsEvent, sa.logsUser].map(h => (
                  <th key={h} className="px-4 py-3 text-xs font-bold text-slate-400 uppercase tracking-wider text-start whitespace-nowrap">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-50">
              {filtered.map((l, i) => {
                const cs = CAT_STYLE[l.category] ?? CAT_STYLE.system;
                return (
                  <tr key={i} className="hover:bg-slate-50/50">
                    <td className="px-4 py-2.5 text-xs text-slate-400 whitespace-nowrap font-mono" style={{ direction: 'ltr' }}>{l.time}</td>
                    <td className="px-4 py-2.5">
                      <span className={`badge text-[11px] ${cs.badge}`}>
                        {cs.icon} {l.category}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 text-slate-700">{l.event}</td>
                    <td className="px-4 py-2.5 text-xs font-semibold text-violet-600">{l.user}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/* ─────────────────────────────────────────────────────────────
   GLOBAL SETTINGS
───────────────────────────────────────────────────────────── */
function GlobalSettings() {
  const { t, lang } = useLang();
  const sa = t.superAdmin;
  const [newPin, setNewPin] = useState('');
  const [pinMsg, setPinMsg] = useState('');
  const [maint,  setMaint]  = useState(getMaint());
  const [saved,  setSaved]  = useState(false);

  const handlePinSave = () => {
    if (newPin.length < 4) return;
    savePin(newPin);
    appendLog('Changed Super-Admin PIN', 'settings');
    setNewPin(''); setPinMsg(sa.globalPinSaved);
    setTimeout(() => setPinMsg(''), 3000);
  };

  const handleMaintSave = () => {
    saveMaint(maint);
    appendLog(`Maintenance mode: ${maint ? 'ON' : 'OFF'}`, 'settings');
    setSaved(true); setTimeout(() => setSaved(false), 3000);
  };

  return (
    <div dir={lang === 'ar' ? 'rtl' : 'ltr'}>
      <h2 className="text-lg font-extrabold text-slate-900 mb-6">{sa.globalTitle}</h2>
      <div className="space-y-6">
        {/* PIN change */}
        <div className="card p-6">
          <h3 className="text-sm font-extrabold text-slate-700 mb-4">{sa.globalPin}</h3>
          <div className="flex gap-3 items-end">
            <div className="flex-1">
              <label className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-1.5 block">{sa.globalPinNew}</label>
              <input type="password" value={newPin} onChange={e => setNewPin(e.target.value)}
                placeholder="••••" minLength={4} maxLength={12}
                className={INPUT} style={{ direction: 'ltr', fontFamily: 'monospace', letterSpacing: '0.2em' }} />
            </div>
            <button onClick={handlePinSave} disabled={newPin.length < 4}
              className="px-5 py-2.5 rounded-xl text-sm font-bold text-white hover:opacity-90 disabled:opacity-40"
              style={{ background: 'linear-gradient(135deg,#7C3AED,#4F46E5)' }}>
              {sa.globalPinSave}
            </button>
          </div>
          {pinMsg && <p className="mt-2 text-xs text-emerald-600 font-semibold">{pinMsg}</p>}
        </div>

        {/* Maintenance mode */}
        <div className="card p-6">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-extrabold text-slate-700">{sa.globalMaintenanceMode}</h3>
              <p className="text-xs text-slate-400 mt-0.5">{sa.globalMaintenanceDesc}</p>
            </div>
            <button onClick={() => setMaint(m => !m)}
              className={`relative w-12 h-6 rounded-full transition-all duration-300 ${maint ? 'bg-amber-500' : 'bg-slate-200'}`}>
              <span className={`absolute top-0.5 w-5 h-5 bg-white rounded-full shadow transition-all duration-300 ${maint ? 'start-6' : 'start-0.5'}`} />
            </button>
          </div>
          <div className="flex gap-3 mt-5">
            <button onClick={handleMaintSave}
              className="px-5 py-2.5 rounded-xl text-sm font-bold text-white hover:opacity-90"
              style={{ background: 'linear-gradient(135deg,#7C3AED,#4F46E5)' }}>
              {sa.globalSave}
            </button>
            {saved && <p className="text-xs text-emerald-600 font-semibold self-center">{sa.globalSaved}</p>}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────────────────────
   WHATSAPP BUSINESS GATEWAY
───────────────────────────────────────────────────────────── */

const WABA_KEY_API      = 'rems-waba-api-token';
const WABA_KEY_PHONE_ID = 'rems-waba-phone-id';
const WABA_KEY_BIZ_ID   = 'rems-waba-biz-id';
const WABA_KEY_WEBHOOK  = 'rems-waba-webhook-token';

function WhatsAppGateway() {
  const { t, lang } = useLang();
  const sa = t.superAdmin;

  const [apiToken,     setApiToken]     = useState('');
  const [phoneId,      setPhoneId]      = useState('');
  const [bizId,        setBizId]        = useState('');
  const [webhookToken, setWebhookToken] = useState('');
  const [saved,        setSaved]        = useState(false);
  const [testing,      setTesting]      = useState(false);
  const [testLog,      setTestLog]      = useState<string[]>([]);
  const logRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Secrets are session-only (see handleSave). One-time migration of any legacy localStorage copy.
    const legacyApi = localStorage.getItem(WABA_KEY_API), legacyWh = localStorage.getItem(WABA_KEY_WEBHOOK);
    if (legacyApi) sessionStorage.setItem(WABA_KEY_API, legacyApi);
    if (legacyWh)  sessionStorage.setItem(WABA_KEY_WEBHOOK, legacyWh);
    localStorage.removeItem(WABA_KEY_API); localStorage.removeItem(WABA_KEY_WEBHOOK);
    setApiToken(    sessionStorage.getItem(WABA_KEY_API)    ?? '');
    setPhoneId(     localStorage.getItem(WABA_KEY_PHONE_ID) ?? '');
    setBizId(       localStorage.getItem(WABA_KEY_BIZ_ID)   ?? '');
    setWebhookToken(sessionStorage.getItem(WABA_KEY_WEBHOOK) ?? '');
  }, []);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [testLog]);

  const handleSave = () => {
    // Bearer secrets → sessionStorage only (cleared when the tab closes); non-secret ids → localStorage.
    sessionStorage.setItem(WABA_KEY_API,     apiToken.trim());
    sessionStorage.setItem(WABA_KEY_WEBHOOK, webhookToken.trim());
    localStorage.setItem(WABA_KEY_PHONE_ID, phoneId.trim());
    localStorage.setItem(WABA_KEY_BIZ_ID,   bizId.trim());
    appendLog('WhatsApp Gateway credentials saved', 'settings');
    setSaved(true);
    setTimeout(() => setSaved(false), 3000);
  };

  const handleTest = async () => {
    if (testing) return;
    setTesting(true);
    setTestLog([]);

    const ts = () => new Date().toISOString();
    const log = (msg: string) => setTestLog(p => [...p, `[${ts()}] ${msg}`]);

    log('POST https://graph.facebook.com/v19.0/{phone_number_id}/messages');

    await new Promise(r => setTimeout(r, 350));

    if (!apiToken.trim() || !phoneId.trim() || !bizId.trim()) {
      log('✗ Missing credentials — save API Token, Phone ID, and Business Account ID first');
      setTesting(false);
      return;
    }

    log(`  Authorization: Bearer ${apiToken.slice(0, 8)}••••`);
    log(`  phone_number_id: ${phoneId}`);
    log(`  to: "+966 5x xxx xxxx"  (test number)`);
    await new Promise(r => setTimeout(r, 500));
    log('  type: "template"  name: "booking_confirmation"');
    await new Promise(r => setTimeout(r, 400));
    log('⚠ Simulation mode — live calls require credentials from Meta Developer Console');
    log('✓ 200 OK (simulated) — { messages: [{ id: "wamid.xxx" }] }');
    await new Promise(r => setTimeout(r, 200));
    log('  HMAC-SHA256 webhook signature verified ✓');
    log('✓ Test complete — configure real credentials to send actual messages');

    setTesting(false);
  };

  const isConfigured = !!(apiToken.trim() && phoneId.trim() && bizId.trim());

  const TEMPLATES = [
    { name: 'booking_confirmation', trigger: lang === 'ar' ? 'تأكيد الحجز' : 'Booking confirmed',      category: 'UTILITY' },
    { name: 'checkout_reminder',    trigger: lang === 'ar' ? 'تذكير المغادرة'  : 'Checkout reminder (24h)', category: 'UTILITY' },
    { name: 'payment_link',         trigger: lang === 'ar' ? 'رابط الدفع'      : 'Payment link sent',      category: 'UTILITY' },
    { name: 'cleaning_complete',    trigger: lang === 'ar' ? 'اكتمال التنظيف'  : 'Cleaning completed',     category: 'UTILITY' },
    { name: 'welcome_guest',        trigger: lang === 'ar' ? 'ترحيب بالضيف'    : 'Guest welcome message',  category: 'MARKETING' },
  ];

  const WEBHOOK_EVENTS = [
    { event: 'messages',           desc: lang === 'ar' ? 'رسالة واردة من ضيف'          : 'Inbound message from guest',        color: 'text-blue-600' },
    { event: 'message_deliveries', desc: lang === 'ar' ? 'تأكيد التسليم'                : 'Delivery receipt confirmed',         color: 'text-emerald-600' },
    { event: 'message_reads',      desc: lang === 'ar' ? 'تأكيد القراءة'                : 'Read receipt',                      color: 'text-emerald-600' },
    { event: 'message_reactions',  desc: lang === 'ar' ? 'تفاعل الضيف مع الرسالة'      : 'Guest reacted to message',          color: 'text-violet-600' },
    { event: 'statuses',           desc: lang === 'ar' ? 'تغيير حالة الرسالة'          : 'Message status change (sent/failed)', color: 'text-amber-600' },
  ];

  const INPUT_CLS = 'w-full bg-slate-900 border border-slate-700 rounded-xl px-3.5 py-2.5 text-sm font-mono text-slate-200 placeholder-slate-600 focus:outline-none focus:border-green-500 focus:ring-1 focus:ring-green-500/30';

  return (
    <div dir={lang === 'ar' ? 'rtl' : 'ltr'}>
      <div className="flex items-center gap-3 mb-6">
        <div className="w-10 h-10 rounded-2xl flex items-center justify-center flex-shrink-0 shadow-sm"
          style={{ background: '#25D366' }}>
          <svg viewBox="0 0 24 24" width="20" height="20" fill="white">
            <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/>
          </svg>
        </div>
        <div className="flex-1">
          <h2 className="text-lg font-extrabold text-slate-900">{sa.gwTitle}</h2>
          <p className="text-xs text-slate-400 mt-0.5">{sa.gwSubtitle}</p>
        </div>
        <span className={`badge ${isConfigured ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-slate-100 text-slate-500 border border-slate-200'}`}>
          {isConfigured ? sa.gwStatusActive : sa.gwStatusInactive}
        </span>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">

        {/* Left: Credential Form */}
        <div className="space-y-5">
          <div className="card overflow-hidden">
            <div className="bg-slate-800 px-4 py-2.5">
              <span className="text-xs font-bold text-slate-300 uppercase tracking-wider">
                {lang === 'ar' ? 'بيانات الاعتماد' : 'Credentials'}
              </span>
            </div>
            <div className="p-5 bg-slate-900 space-y-4">

              {/* API Token */}
              <div>
                <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1.5">
                  {sa.gwApiKeyLabel}
                </label>
                <input type="password" value={apiToken} onChange={e => setApiToken(e.target.value)}
                  placeholder={sa.gwApiKeyPlaceholder} className={INPUT_CLS} style={{ direction: 'ltr' }} />
                <p className="mt-1 text-[10px] text-slate-500">{sa.gwApiKeyHint}</p>
              </div>

              {/* Phone Number ID */}
              <div>
                <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1.5">
                  {sa.gwPhoneIdLabel}
                </label>
                <input type="text" value={phoneId} onChange={e => setPhoneId(e.target.value)}
                  placeholder={sa.gwPhoneIdPlaceholder} className={INPUT_CLS} style={{ direction: 'ltr' }} />
                <p className="mt-1 text-[10px] text-slate-500">{sa.gwPhoneIdHint}</p>
              </div>

              {/* Business Account ID */}
              <div>
                <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1.5">
                  {sa.gwBizIdLabel}
                </label>
                <input type="text" value={bizId} onChange={e => setBizId(e.target.value)}
                  placeholder={sa.gwBizIdPlaceholder} className={INPUT_CLS} style={{ direction: 'ltr' }} />
                <p className="mt-1 text-[10px] text-slate-500">{sa.gwBizIdHint}</p>
              </div>

              {/* Webhook Token */}
              <div>
                <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1.5">
                  {sa.gwWebhookLabel}
                </label>
                <input type="text" value={webhookToken} onChange={e => setWebhookToken(e.target.value)}
                  placeholder={sa.gwWebhookPlaceholder} className={INPUT_CLS} style={{ direction: 'ltr' }} />
                <p className="mt-1 text-[10px] text-slate-500">{sa.gwWebhookHint}</p>
              </div>

              <div className="flex gap-3 pt-1">
                <button onClick={handleSave}
                  className="flex-1 py-2.5 rounded-xl text-sm font-bold text-white transition-all"
                  style={{ background: saved ? '#065f46' : '#25D366' }}>
                  {saved ? `✓ ${sa.gwSaved}` : sa.gwSave}
                </button>
                <button onClick={handleTest} disabled={testing}
                  className="flex-1 py-2.5 rounded-xl text-sm font-bold border border-slate-600 text-slate-300 hover:bg-slate-800 disabled:opacity-50 transition-all">
                  {testing ? sa.gwTesting : sa.gwTest}
                </button>
              </div>
            </div>

            {/* Test log */}
            {testLog.length > 0 && (
              <div ref={logRef}
                className="bg-slate-950 p-3 max-h-36 overflow-y-auto font-mono text-[10px] space-y-0.5 border-t border-slate-800"
                style={{ direction: 'ltr' }}>
                {testLog.map((line, i) => (
                  <div key={i} className={line.includes('✗') || line.includes('Missing') ? 'text-red-400' : line.includes('⚠') ? 'text-amber-400' : line.includes('✓') ? 'text-emerald-400' : 'text-slate-400'}>
                    {line}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Setup steps */}
          <div className="card p-5">
            <p className="text-xs font-bold text-slate-400 uppercase tracking-wider mb-3">{sa.gwHowTitle}</p>
            <div className="space-y-2">
              {(sa.gwHowSteps as string[]).map((step, i) => (
                <div key={i} className="flex items-start gap-3 p-3 bg-slate-50 border border-slate-100 rounded-xl">
                  <span className="w-5 h-5 rounded-full bg-green-600 text-white text-[10px] font-extrabold flex items-center justify-center flex-shrink-0 mt-0.5">
                    {i + 1}
                  </span>
                  <p className="text-xs text-slate-700 leading-relaxed">{step}</p>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Right: Templates + Webhook events */}
        <div className="space-y-5">

          {/* Message templates */}
          <div className="card overflow-hidden">
            <div className="bg-slate-50 border-b border-slate-100 px-4 py-3">
              <p className="text-xs font-bold text-slate-400 uppercase tracking-wider">{sa.gwTemplatesTitle}</p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs" style={{ direction: 'ltr' }}>
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-100">
                    <th className="px-3 py-2.5 text-start font-bold text-slate-400 uppercase tracking-wider text-[10px]">Template</th>
                    <th className="px-3 py-2.5 text-start font-bold text-slate-400 uppercase tracking-wider text-[10px]">Trigger</th>
                    <th className="px-3 py-2.5 text-start font-bold text-slate-400 uppercase tracking-wider text-[10px]">Category</th>
                  </tr>
                </thead>
                <tbody>
                  {TEMPLATES.map(tpl => (
                    <tr key={tpl.name} className="border-b border-slate-50 last:border-0">
                      <td className="px-3 py-2.5 font-mono font-bold text-[11px] text-blue-600">{tpl.name}</td>
                      <td className="px-3 py-2.5 text-slate-600 text-[11px]">{tpl.trigger}</td>
                      <td className="px-3 py-2.5">
                        <span className={`badge text-[10px] ${tpl.category === 'UTILITY' ? 'bg-blue-50 text-blue-600' : 'bg-violet-50 text-violet-600'}`}>
                          {tpl.category}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="px-4 py-2.5 text-[10px] text-slate-400 border-t border-slate-50">
              {lang === 'ar'
                ? 'تُعتمَد القوالب من Meta — مدة الاعتماد 24–48 ساعة عادةً'
                : 'Templates approved by Meta — approval typically takes 24–48h'}
            </p>
          </div>

          {/* Webhook events */}
          <div className="card overflow-hidden">
            <div className="bg-slate-50 border-b border-slate-100 px-4 py-3">
              <p className="text-xs font-bold text-slate-400 uppercase tracking-wider">{sa.gwWebhookEventsTitle}</p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs" style={{ direction: 'ltr' }}>
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-100">
                    <th className="px-3 py-2.5 text-start font-bold text-slate-400 uppercase tracking-wider text-[10px]">Field</th>
                    <th className="px-3 py-2.5 text-start font-bold text-slate-400 uppercase tracking-wider text-[10px]">Description</th>
                  </tr>
                </thead>
                <tbody>
                  {WEBHOOK_EVENTS.map(ev => (
                    <tr key={ev.event} className="border-b border-slate-50 last:border-0">
                      <td className="px-3 py-2.5 font-mono font-bold text-[11px]">
                        <span className={ev.color}>{ev.event}</span>
                      </td>
                      <td className="px-3 py-2.5 text-slate-600 text-[11px]">{ev.desc}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="px-4 py-2.5 bg-slate-50 border-t border-slate-100">
              <p className="text-[10px] text-slate-500 font-mono" style={{ direction: 'ltr' }}>
                Webhook URL: <span className="text-blue-600">https://yourdomain.com/webhooks/whatsapp</span>
              </p>
            </div>
          </div>

          {/* API request example */}
          <div className="rounded-2xl overflow-hidden border border-slate-200">
            <div className="bg-slate-800 px-4 py-2 flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-green-400" />
              <span className="text-[10px] font-bold text-slate-300 uppercase tracking-wider">
                {lang === 'ar' ? 'مثال على طلب API' : 'API Request Example'}
              </span>
            </div>
            <div className="bg-slate-950 p-3 font-mono text-[10px] space-y-0.5 overflow-x-auto" style={{ direction: 'ltr' }}>
              <div className="text-amber-400">POST /v19.0/&#123;phone_number_id&#125;/messages</div>
              <div className="text-slate-500">Authorization: Bearer EAAxxxxxxxx</div>
              <div className="text-slate-500">Content-Type: application/json</div>
              <div className="text-slate-600 mt-1">&#123;</div>
              <div className="text-slate-400 ps-4">&quot;messaging_product&quot;: <span className="text-emerald-400">&quot;whatsapp&quot;</span>,</div>
              <div className="text-slate-400 ps-4">&quot;to&quot;: <span className="text-emerald-400">&quot;+9665xxxxxxxx&quot;</span>,</div>
              <div className="text-slate-400 ps-4">&quot;type&quot;: <span className="text-emerald-400">&quot;template&quot;</span>,</div>
              <div className="text-slate-400 ps-4">&quot;template&quot;: &#123; <span className="text-blue-400">&quot;name&quot;</span>: <span className="text-emerald-400">&quot;booking_confirmation&quot;</span> &#125;</div>
              <div className="text-slate-600">&#125;</div>
            </div>
          </div>
        </div>
      </div>

      {/* Footnote */}
      <p className="mt-5 text-[11px] text-slate-400 ps-3 border-s-2 border-green-300 leading-relaxed">
        {sa.gwFootnote}
      </p>
    </div>
  );
}

/* ─────────────────────────────────────────────────────────────
   SUPER-ADMIN SHELL
───────────────────────────────────────────────────────────── */

/* ── LeadsPanel ──────────────────────────────────────────────────────────── */
const STATUS_COLORS: Record<LeadStatus, string> = {
  new:       'bg-blue-100 text-blue-700',
  contacted: 'bg-amber-100 text-amber-700',
  converted: 'bg-emerald-100 text-emerald-700',
  closed:    'bg-slate-100 text-slate-500',
};

function LeadsPanel() {
  const { lang } = useLang();
  const isAr = lang === 'ar';
  const [leads, setLeads]         = useState<Lead[]>([]);
  const [filter, setFilter]       = useState<LeadStatus | 'all'>('all');
  const [sourceFilter, setSrcFilter] = useState<'all' | 'demo' | 'contact'>('all');
  const [expandId, setExpandId]   = useState<string | null>(null);

  // Remote (Supabase) leads: visitors on other devices submit here; RLS lets only a
  // signed-in admin read them, so the panel offers a sign-in and merges with local leads.
  const remoteAvailable = isSupabaseConfigured();
  const [remoteOn,  setRemoteOn]  = useState(false);
  const [remoteErr, setRemoteErr] = useState('');
  const [adminEmail, setAdminEmail] = useState('');
  const [adminPass,  setAdminPass]  = useState('');

  const merge = (remote: Lead[]) => {
    const local = getLeads();
    const ids = new Set(remote.map(l => l.id));
    return [...remote, ...local.filter(l => !ids.has(l.id))]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  };

  const refresh = async () => {
    if (!remoteOn) { setLeads(getLeads()); return; }
    try { setLeads(merge(await fetchRemoteLeads())); setRemoteErr(''); }
    catch (e) { setRemoteErr((e as Error).message); setLeads(getLeads()); }
  };

  useEffect(() => {
    setLeads(getLeads());
    if (!remoteAvailable) return;
    hasRemoteSession().then(ok => { if (ok) setRemoteOn(true); });
  }, [remoteAvailable]);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (remoteOn) void refresh(); }, [remoteOn]);

  const handleRemoteLogin = async () => {
    const err = await signInRemote(adminEmail.trim(), adminPass);
    if (err) { setRemoteErr(err); return; }
    setAdminPass(''); setRemoteErr(''); setRemoteOn(true);
  };

  const handleStatus = async (id: string, status: LeadStatus) => {
    updateLeadStatus(id, status);
    if (remoteOn) { try { await updateRemoteLeadStatus(id, status); } catch (e) { setRemoteErr((e as Error).message); } }
    void refresh();
  };

  const handleDelete = async (id: string) => {
    if (!confirm(isAr ? 'هل تريد حذف هذا العميل المحتمل؟' : 'Delete this lead?')) return;
    deleteLead(id);
    if (remoteOn) { try { await deleteRemoteLead(id); } catch (e) { setRemoteErr((e as Error).message); } }
    void refresh();
  };

  const exportCsv = () => {
    const header = 'Timestamp,Name,Email,Phone,Business,Source,Status,Message';
    const rows = leads.map(l =>
      [l.createdAt, l.name, l.email, l.phone, l.business, l.source, l.status, l.message]
        .map(csvCell)
        .join(',')
    );
    const csv = [header, ...rows].join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url  = URL.createObjectURL(blob);
    const a    = Object.assign(document.createElement('a'), { href: url, download: 'rems-leads.csv' });
    document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(url);
  };

  const filtered = leads.filter(l => {
    if (filter !== 'all' && l.status !== filter) return false;
    if (sourceFilter !== 'all' && l.source !== sourceFilter) return false;
    return true;
  });

  const counts = {
    total:     leads.length,
    new:       leads.filter(l => l.status === 'new').length,
    contacted: leads.filter(l => l.status === 'contacted').length,
    converted: leads.filter(l => l.status === 'converted').length,
  };

  const statusLabel: Record<LeadStatus, string> = isAr
    ? { new: 'جديد', contacted: 'تم التواصل', converted: 'تحوّل', closed: 'مغلق' }
    : { new: 'New',  contacted: 'Contacted',   converted: 'Converted', closed: 'Closed' };

  const sourceLabel = { demo: isAr ? 'طلب عرض' : 'Demo Request', contact: isAr ? 'استفسار' : 'Inquiry' };

  return (
    <div style={{ direction: isAr ? 'rtl' : 'ltr' }}>
      {/* Remote leads (Supabase) sign-in */}
      {remoteAvailable && (
        <div className="card p-4 mb-4 flex flex-wrap items-center gap-3">
          {remoteOn ? (
            <>
              <span className="text-xs font-bold text-emerald-600">
                {isAr ? '✓ متصل بقاعدة البيانات — تظهر جميع الطلبات من كل الأجهزة' : '✓ Connected — showing leads from all devices'}
              </span>
              <button onClick={async () => { await signOutRemote(); setRemoteOn(false); setLeads(getLeads()); }}
                className="ms-auto text-xs font-semibold text-slate-500 hover:text-slate-800">
                {isAr ? 'تسجيل الخروج' : 'Sign out'}
              </button>
            </>
          ) : (
            <>
              <span className="text-xs text-slate-500">
                {isAr ? 'سجّل دخول المدير لعرض الطلبات الواردة من كل الأجهزة' : 'Sign in as admin to load leads submitted from all devices'}
              </span>
              <input type="email" value={adminEmail} onChange={e => setAdminEmail(e.target.value)}
                placeholder="admin@…" style={{ direction: 'ltr' }}
                className="px-3 py-1.5 rounded-lg border border-slate-200 text-xs" />
              <input type="password" value={adminPass} onChange={e => setAdminPass(e.target.value)}
                placeholder="••••••••" style={{ direction: 'ltr' }}
                onKeyDown={e => { if (e.key === 'Enter') void handleRemoteLogin(); }}
                className="px-3 py-1.5 rounded-lg border border-slate-200 text-xs" />
              <button onClick={() => void handleRemoteLogin()}
                className="px-3 py-1.5 rounded-lg bg-slate-800 text-white text-xs font-bold">
                {isAr ? 'دخول' : 'Sign in'}
              </button>
            </>
          )}
          {remoteErr && <span className="w-full text-xs text-red-500 font-semibold">{remoteErr}</span>}
        </div>
      )}

      {/* KPI row */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mb-6">
        {[
          { label: isAr ? 'إجمالي العملاء' : 'Total Leads', value: counts.total, color: 'blue' },
          { label: isAr ? 'جديد' : 'New',        value: counts.new, color: 'indigo' },
          { label: isAr ? 'تم التواصل' : 'Contacted', value: counts.contacted, color: 'amber' },
          { label: isAr ? 'تحوّل' : 'Converted', value: counts.converted, color: 'emerald' },
        ].map(k => (
          <div key={k.label} className={`card p-4 border-t-2 border-${k.color}-400`}>
            <div className="text-2xl font-black text-slate-800">{k.value}</div>
            <div className="text-xs text-slate-500 mt-0.5">{k.label}</div>
          </div>
        ))}
      </div>

      {/* Filters + Export */}
      <div className="flex flex-wrap gap-3 mb-4 items-center justify-between">
        <div className="flex flex-wrap gap-2">
          {(['all', 'new', 'contacted', 'converted', 'closed'] as const).map(s => (
            <button key={s}
              onClick={() => setFilter(s)}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                filter === s ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}>
              {s === 'all' ? (isAr ? 'الكل' : 'All') : statusLabel[s]}
            </button>
          ))}
          <span className="text-slate-300">|</span>
          {(['all', 'demo', 'contact'] as const).map(s => (
            <button key={s}
              onClick={() => setSrcFilter(s)}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                sourceFilter === s ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}>
              {s === 'all' ? (isAr ? 'كل المصادر' : 'All Sources') : sourceLabel[s]}
            </button>
          ))}
        </div>
        <button onClick={exportCsv}
          className="flex items-center gap-2 px-4 py-1.5 rounded-lg bg-emerald-50 text-emerald-700 text-xs font-semibold hover:bg-emerald-100 transition-colors border border-emerald-200">
          ⬇ {isAr ? 'تصدير CSV' : 'Export CSV'}
        </button>
      </div>

      {filtered.length === 0 ? (
        <div className="text-center py-16 text-slate-400">
          <div className="text-4xl mb-3">📭</div>
          <p className="text-sm">{isAr ? 'لا توجد عملاء محتملون بعد' : 'No leads yet'}</p>
        </div>
      ) : (
        <div className="space-y-3">
          {filtered.map(lead => (
            <div key={lead.id} className="card border border-slate-100">
              {/* Row */}
              <div className="flex items-center gap-3 p-4 cursor-pointer hover:bg-slate-50 transition-colors rounded-2xl"
                onClick={() => setExpandId(expandId === lead.id ? null : lead.id)}>
                {/* Source chip */}
                <span className={`flex-shrink-0 inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold ${
                  lead.source === 'demo' ? 'bg-blue-100 text-blue-700' : 'bg-purple-100 text-purple-700'
                }`}>
                  {sourceLabel[lead.source]}
                </span>
                {/* Name + email */}
                <div className="flex-1 min-w-0">
                  <div className="font-semibold text-slate-800 text-sm truncate">{lead.name}</div>
                  <div className="text-slate-500 text-xs truncate" style={{ direction: 'ltr' }}>{lead.email}</div>
                </div>
                {/* Business */}
                {lead.business && (
                  <span className="hidden sm:block text-xs text-slate-500 truncate max-w-[140px]">{lead.business}</span>
                )}
                {/* Status badge */}
                <span className={`flex-shrink-0 px-2 py-0.5 rounded-full text-[11px] font-bold ${STATUS_COLORS[lead.status]}`}>
                  {statusLabel[lead.status]}
                </span>
                {/* Date */}
                <span className="flex-shrink-0 text-xs text-slate-400 hidden sm:block" style={{ direction: 'ltr' }}>
                  {new Date(lead.createdAt).toLocaleDateString()}
                </span>
                <span className="text-slate-400 text-sm">{expandId === lead.id ? '▲' : '▼'}</span>
              </div>

              {/* Expanded detail */}
              {expandId === lead.id && (
                <div className="px-4 pb-4 border-t border-slate-100 pt-4 space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-sm">
                    <div><div className="text-xs text-slate-400 mb-1">{isAr ? 'الجوال' : 'Phone'}</div>
                      <div style={{ direction: 'ltr' }}>{lead.phone || '—'}</div></div>
                    <div><div className="text-xs text-slate-400 mb-1">{isAr ? 'الشركة' : 'Business'}</div>
                      <div>{lead.business || '—'}</div></div>
                    <div><div className="text-xs text-slate-400 mb-1">{isAr ? 'التاريخ' : 'Date'}</div>
                      <div style={{ direction: 'ltr' }}>{new Date(lead.createdAt).toLocaleString()}</div></div>
                  </div>
                  {lead.message && (
                    <div>
                      <div className="text-xs text-slate-400 mb-1">{isAr ? 'الرسالة' : 'Message'}</div>
                      <p className="text-sm text-slate-700 bg-slate-50 rounded-xl p-3 leading-relaxed">{lead.message}</p>
                    </div>
                  )}
                  {/* Status management */}
                  <div className="flex flex-wrap gap-2 items-center pt-1">
                    <span className="text-xs text-slate-500 font-medium">{isAr ? 'تغيير الحالة:' : 'Status:'}</span>
                    {(['new', 'contacted', 'converted', 'closed'] as LeadStatus[]).map(s => (
                      <button key={s}
                        onClick={() => handleStatus(lead.id, s)}
                        className={`px-3 py-1 rounded-lg text-xs font-semibold transition-colors ${
                          lead.status === s
                            ? STATUS_COLORS[s] + ' ring-2 ring-offset-1 ring-current'
                            : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                        }`}>
                        {statusLabel[s]}
                      </button>
                    ))}
                    <button onClick={() => handleDelete(lead.id)}
                      className="ms-auto px-3 py-1 rounded-lg text-xs font-semibold text-red-600 hover:bg-red-50 transition-colors border border-red-200">
                      🗑 {isAr ? 'حذف' : 'Delete'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ─── Main portal ─────────────────────────────────────────────────────────
───────────────────────────────────────────────────────────── */
type AdminTab = 'promo' | 'bi' | 'revenue' | 'health' | 'transactions' | 'logs' | 'gateway' | 'global' | 'leads';

export default function SuperAdminPage() {
  const { t, lang, toggle } = useLang();
  const sa = t.superAdmin;

  const [unlocked, setUnlocked] = useState(false);
  const [tab, setTab] = useState<AdminTab>('promo');

  if (!unlocked) {
    return <PinGate onUnlock={() => { setUnlocked(true); appendLog('Admin portal unlocked', 'auth'); }} />;
  }

  const tabs: { key: AdminTab; label: string; icon: string }[] = [
    { key: 'leads',        label: sa.tabLeads,        icon: '📥' },
    { key: 'promo',        label: sa.tabPromo,        icon: '🏷️' },
    { key: 'bi',           label: sa.tabBI,           icon: '📊' },
    { key: 'revenue',      label: sa.tabRevenue,      icon: '💰' },
    { key: 'health',       label: sa.tabHealth,       icon: '🩺' },
    { key: 'transactions', label: sa.tabTransactions, icon: '💳' },
    { key: 'logs',         label: sa.tabLogs,         icon: '📋' },
    { key: 'gateway',      label: sa.tabGateway,      icon: '💬' },
    { key: 'global',       label: sa.tabGlobal,       icon: '⚙️' },
  ];

  return (
    <div role="main" className="min-h-screen bg-slate-50" dir={lang === 'ar' ? 'rtl' : 'ltr'}>
      {/* Top bar */}
      <div className="flex items-center justify-between px-6 py-4 bg-white border-b border-slate-100 shadow-sm">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl flex items-center justify-center"
            style={{ background: 'linear-gradient(135deg,#7C3AED,#4F46E5)' }}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
            </svg>
          </div>
          <div>
            <h1 className="text-sm font-extrabold text-slate-900">{sa.title}</h1>
            <p className="text-[11px] text-slate-400">{sa.subtitle}</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={toggle}
            className="px-3 py-1.5 rounded-xl text-xs font-bold border border-slate-200 text-slate-500 hover:bg-slate-50">
            {lang === 'ar' ? 'English' : 'عربي'}
          </button>
          <button onClick={() => { setUnlocked(false); appendLog('Admin portal locked', 'auth'); }}
            className="px-4 py-1.5 rounded-xl text-xs font-bold text-white hover:opacity-90"
            style={{ background: 'linear-gradient(135deg,#7C3AED,#4F46E5)' }}>
            {sa.logoutBtn}
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex gap-0.5 px-6 pt-4 border-b border-slate-200 overflow-x-auto bg-white">
        {tabs.map(tb => (
          <button key={tb.key} onClick={() => setTab(tb.key)}
            className={`flex items-center gap-1.5 px-4 py-2.5 rounded-t-xl text-xs font-bold transition-all whitespace-nowrap
              ${tab === tb.key
                ? 'bg-slate-50 border border-b-slate-50 border-slate-200 text-violet-700 -mb-px shadow-sm'
                : 'text-slate-400 hover:text-slate-600 hover:bg-slate-50/60'
              }`}>
            <span>{tb.icon}</span>
            {tb.label}
          </button>
        ))}
      </div>

      {/* Content */}
      <div className="p-6">
        {tab === 'leads'        && <LeadsPanel />}
        {tab === 'promo'        && <PromoManager />}
        {tab === 'bi'           && <BIPanel />}
        {tab === 'revenue'      && <RevenuePanel />}
        {tab === 'health'       && <HealthPanel />}
        {tab === 'transactions' && <TransactionsPanel />}
        {tab === 'logs'         && <LogsPanel />}
        {tab === 'gateway'      && <WhatsAppGateway />}
        {tab === 'global'       && <GlobalSettings />}
      </div>
    </div>
  );
}
