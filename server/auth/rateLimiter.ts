import rateLimit, { type Store } from 'express-rate-limit';

/**
 * Rate limiting configuration for TaxShield Ledger OSS.
 *
 * Production serverless note: default MemoryStore resets on cold starts / per instance.
 * Configure a distributed store (e.g. Redis/Upstash) via `setRateLimitStore()` at startup
 * for strict multi-instance rate limiting in production deployments.
 */
const isDev = process.env.NODE_ENV !== 'production';

let sharedStore: Store | undefined;

export function setRateLimitStore(store: Store): void {
  sharedStore = store;
}

function makeLimiter(windowMs: number, prodMax: number, error: string) {
  return rateLimit({
    windowMs,
    max: isDev ? 1000 : prodMax,
    standardHeaders: true,
    legacyHeaders: false,
    ...(sharedStore ? { store: sharedStore } : {}),
    validate: {
      forwardedHeader: false,
    },
    message: {
      success: false,
      error,
    },
  });
}

/** Login attempts: 10 per 15 minutes per IP in production. */
export const loginLimiter = makeLimiter(
  15 * 60 * 1000,
  10,
  'Too many login attempts from this IP. Please try again after 15 minutes.'
);

/** Password reset requests/confirmations: 5 per 60 minutes per IP in production. */
export const resetLimiter = makeLimiter(
  60 * 60 * 1000,
  5,
  'Too many password reset requests. Please try again later.'
);

/** Invite & W-9 onboarding operations: 20 per 60 minutes per IP in production. */
export const inviteLimiter = makeLimiter(
  60 * 60 * 1000,
  20,
  'Too many invitation requests. Please try again later.'
);

/** Bootstrap setup attempts: 10 per 60 minutes per IP in production. */
export const bootstrapLimiter = makeLimiter(
  60 * 60 * 1000,
  10,
  'Too many bootstrap attempts. Please try again later.'
);

/** Staff password reset triggered by owner: 10 per 60 minutes per IP in production. */
export const staffResetLimiter = makeLimiter(
  60 * 60 * 1000,
  10,
  'Too many staff password reset requests. Please try again later.'
);

/** Credential update attempts: 15 per 15 minutes per IP in production. */
export const credentialUpdateLimiter = makeLimiter(
  15 * 60 * 1000,
  15,
  'Too many credential update attempts. Please try again later.'
);

/** OCR receipt scan (CPU-heavy): 20 per 15 minutes per IP in production. */
export const ocrLimiter = makeLimiter(
  15 * 60 * 1000,
  20,
  'Too many receipt scan requests. Please try again shortly.'
);

/** Financial ACH disbursements via Mercury: 20 per 15 minutes per IP in production. */
export const disbursementLimiter = makeLimiter(
  15 * 60 * 1000,
  20,
  'Too many disbursement requests. Please try again shortly.'
);

/** Bulk CSV/reconciliation imports and tax package syncs: 30 per 15 minutes in production. */
export const importLimiter = makeLimiter(
  15 * 60 * 1000,
  30,
  'Too many import or sync requests. Please try again shortly.'
);

/** Full-ledger state writes (/api/data): 60 per minute in production. */
export const dataWriteLimiter = makeLimiter(
  60 * 1000,
  60,
  'Too many save requests. Please slow down and try again.'
);
