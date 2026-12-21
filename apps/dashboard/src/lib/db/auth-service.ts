/**
 * auth-service.ts — Supabase Auth + profile management
 *
 * Replaces the browser-only staging-auth.ts mock.
 * Works across all devices and browsers — data lives in Supabase, not localStorage.
 *
 * Exports mirror the staging-auth.ts API surface so callers need minimal changes.
 */

import { supabase } from '@/lib/supabase';
import type { ProfileRow } from '@/lib/database.types';

/* ── Types ──────────────────────────────────────────────────── */

export interface AuthUser {
  id:           string;
  email:        string;
  fullName:     string;
  companyName:  string;
  plan:         string;
  promoCode:    string;
  onboardingDone: boolean;
}

export type AuthResult =
  | { ok: true;  user: AuthUser; pendingVerification?: boolean }
  | { ok: false; error: string };

/* ── Helpers ────────────────────────────────────────────────── */

function rowToUser(profile: ProfileRow): AuthUser {
  return {
    id:             profile.id,
    email:          profile.email,
    fullName:       profile.full_name,
    companyName:    profile.company_name ?? '',
    plan:           profile.plan,
    promoCode:      profile.promo_code ?? '',
    onboardingDone: profile.onboarding_done,
  };
}

/* ── Auth operations ────────────────────────────────────────── */

/**
 * Register a new user with email + password.
 * Creates auth.users row + profiles row (via DB trigger).
 */
export async function registerUser(
  email:       string,
  password:    string,
  fullName:    string,
  companyName: string,
  plan:        string,
  promoCode:   string,
  redirectTo?: string,
): Promise<AuthResult> {
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: {
      // Descriptive only — plan / promo / subscription are set server-side (payment webhook).
      data: { full_name: fullName, company_name: companyName },
      // Tell Supabase where to redirect after email confirmation.
      // Falls back to the current page URL so it works on all hosts
      // (localhost, GitHub Pages, Vercel).
      emailRedirectTo: redirectTo,
    },
  });

  if (error) {
    if (error.message.toLowerCase().includes('already registered') ||
        error.message.toLowerCase().includes('already exists')) {
      return { ok: false, error: 'An account with this email already exists.' };
    }
    if (error.message.toLowerCase().includes('rate limit') ||
        error.status === 429) {
      return { ok: false, error: 'RATE_LIMIT' };
    }
    return { ok: false, error: error.message };
  }

  if (!data.user) {
    return { ok: false, error: 'Registration failed — please try again.' };
  }

  // company_name is stored by the DB trigger from the sign-up metadata above.
  // plan / promo are intentionally NOT written here: billing columns are server-owned.
  void plan; void promoCode;

  // When email confirmation is required, data.session is null.
  // Return pendingVerification so the UI can show a "check inbox" screen.
  if (!data.session) {
    // Return a minimal user object — full profile loads after confirmation
    const fallbackUser: AuthUser = {
      id:             data.user.id,
      email:          data.user.email ?? email,
      fullName,
      companyName,
      plan,
      promoCode,
      onboardingDone: false,
    };
    return { ok: true, user: fallbackUser, pendingVerification: true };
  }

  const profile = await getProfile(data.user.id);
  if (!profile) return { ok: false, error: 'Profile creation failed.' };

  return { ok: true, user: profile };
}

/**
 * Sign in with email + password.
 */
export async function loginUser(email: string, password: string): Promise<AuthResult> {
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });

  if (error) {
    // Distinct codes so the UI never reports "wrong password" for a different cause.
    const msg = error.message.toLowerCase();
    if (msg.includes('invalid login'))                          return { ok: false, error: 'INVALID_CREDENTIALS' };
    if (msg.includes('not confirmed'))                          return { ok: false, error: 'EMAIL_NOT_CONFIRMED' };
    if (error.status === 429 || msg.includes('rate limit'))     return { ok: false, error: 'RATE_LIMIT' };
    if (msg.includes('fetch') || msg.includes('network') || error.status === 0 || (error.status ?? 0) >= 500)
                                                                return { ok: false, error: 'NETWORK' };
    return { ok: false, error: error.message };
  }

  if (!data.user) return { ok: false, error: 'Login failed.' };

  const profile = await getProfile(data.user.id);
  if (!profile) { await supabase.auth.signOut(); return { ok: false, error: 'NO_PROFILE' }; }

  return { ok: true, user: profile };
}

/**
 * Sign out the current user.
 */
export async function logoutUser(): Promise<void> {
  await supabase.auth.signOut();
}

/**
 * Get the currently signed-in user from the active session.
 * Returns null if not signed in.
 */
export async function getCurrentAuthUser(): Promise<AuthUser | null> {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;
  return getProfile(user.id);
}

/**
 * Fetch a user's profile by ID.
 */
export async function getProfile(userId: string): Promise<AuthUser | null> {
  const { data } = await supabase
    .from('profiles')
    .select('*')
    .eq('id', userId)
    .single();

  return data ? rowToUser(data) : null;
}

/**
 * Update profile fields (used during/after onboarding).
 */
export async function updateProfile(
  userId: string,
  patch: Partial<Omit<ProfileRow, 'id' | 'created_at'>>,
): Promise<void> {
  await supabase.from('profiles').update(patch).eq('id', userId);
}

/**
 * Mark onboarding as complete for a user.
 */
/**
 * Free trial (Staging): server-clocked 14 days, one-time. The client can no longer write
 * plan / onboarding_done / subscription_* directly (column grants revoked) — see schema.sql.
 */
export async function startTrial(): Promise<void> {
  const { error } = await (supabase.rpc as unknown as (fn: string) => Promise<{ error: { message: string } | null }>)('start_trial');
  if (error) throw new Error(error.message);
}

/**
 * Paid signup (Production): the Moyasar webhook activates the account server-side.
 * Poll the profile until it flips to onboarding_done. Resolves true when activated.
 */
export async function waitForActivation(userId: string, timeoutMs = 30_000, intervalMs = 1_500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const p = await getProfile(userId);
    if (p?.onboardingDone) return true;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return false;
}

/**
 * Subscribe to auth state changes (sign in / sign out).
 * Returns an unsubscribe function.
 */
export function onAuthStateChange(
  callback: (user: AuthUser | null) => void,
): () => void {
  const { data: { subscription } } = supabase.auth.onAuthStateChange(
    async (_event, session) => {
      if (!session?.user) { callback(null); return; }
      const profile = await getProfile(session.user.id);
      callback(profile);
    },
  );
  return () => subscription.unsubscribe();
}
