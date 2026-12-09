/**
 * Einladungslink: https://app.jamie-app.com/r/<code>
 *
 * B06 (Tobi, 09.12.2026): Der Link legt den Code in safeStorage ab, die
 * Registrierung füllt das Feld damit vor. Credits gibt es dafür nicht
 * (REFERRAL_CREDITS_ENABLED = false, Tina 24.06.2026) — nur der Zähler.
 */
import { safeStorage } from './safeStorage';

export const REFERRAL_KEY = 'jamie_ref';

// Nur Buchstaben, Ziffern, Bindestrich; max. 20 Zeichen — alles andere ist kein Code.
export const normalizeReferral = (raw) => {
  const code = String(raw ?? '').trim().toUpperCase();
  return /^[A-Z0-9-]{1,20}$/.test(code) ? code : '';
};

export const storeReferral = (raw) => {
  const code = normalizeReferral(raw);
  if (code) safeStorage.setItem(REFERRAL_KEY, code);
  return code;
};

export const readReferral = () => normalizeReferral(safeStorage.getItem(REFERRAL_KEY));

export const clearReferral = () => safeStorage.removeItem(REFERRAL_KEY);

export const buildInviteUrl = (code) =>
  `https://app.jamie-app.com/r/${encodeURIComponent(code)}`;
