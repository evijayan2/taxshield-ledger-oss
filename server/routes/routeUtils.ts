/**
 * Shared validation, caching, error-handling, and strict date/money helpers for Express route modules.
 */

import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../auth/middleware.js';

export const MAX_MONETARY_AMOUNT = 10_000_000;
export const MAX_MONETARY_CENTS = MAX_MONETARY_AMOUNT * 100;

/**
 * Typed HTTP error carrying a safe client-facing message.
 */
export class ClientError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'ClientError';
    this.statusCode = statusCode;
  }
}

/**
 * Validates company access for the current authenticated session.
 */
export function validateCompanyAccess(
  req: AuthenticatedRequest,
  res: Response,
  targetCompanyId: string
): boolean {
  if (!req.membership || req.membership.companyId !== targetCompanyId) {
    setNoStoreHeaders(res);
    res.status(403).json({
      success: false,
      error: 'Forbidden. Cross-company access is strictly prohibited.',
    });
    return false;
  }
  return true;
}

/**
 * Sets anti-caching headers for sensitive PII, financial, ACH, and filing responses.
 */
export function setNoStoreHeaders(res: Response): void {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

/**
 * Logs unexpected errors safely server-side and returns a generic JSON error with correlation ID.
 * Preserves intentional ClientError messages for 4xx responses.
 */
export function sendSafeError(
  res: Response,
  err: unknown,
  fallbackStatus: number,
  fallbackMessage: string,
  context: string
): Response {
  setNoStoreHeaders(res);

  if (err instanceof ClientError) {
    return res.status(err.statusCode).json({
      success: false,
      error: err.message,
    });
  }

  const correlationId = randomUUID();
  const errorName = err instanceof Error ? err.name : 'UnknownError';
  const errorCode =
    err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : undefined;

  console.error(
    `[${context}] correlationId=${correlationId} name=${errorName}${errorCode ? ` code=${errorCode}` : ''}`
  );

  return res.status(fallbackStatus).json({
    success: false,
    error: fallbackMessage,
    correlationId,
  });
}

/**
 * Strictly parses a YYYY-MM-DD date string into a real calendar UTC Date without timezone drift.
 */
export function parseStrictDateOnly(value: unknown): { iso: string; utcDate: Date } | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;

  const utcDate = new Date(Date.UTC(year, month - 1, day));
  if (
    utcDate.getUTCFullYear() !== year ||
    utcDate.getUTCMonth() !== month - 1 ||
    utcDate.getUTCDate() !== day
  ) {
    return null;
  }

  return { iso: trimmed, utcDate };
}

/**
 * Formats a Date object as UTC YYYY-MM-DD without local timezone shift.
 */
export function formatUtcDateOnly(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Returns true if value is a finite number within [min, max].
 */
export function isFiniteInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

/**
 * Converts a finite dollar amount within sane bounds to rounded integer cents.
 */
export function toCents(
  value: unknown,
  options?: { allowNegative?: boolean; maxAmount?: number }
): number | null {
  const max = options?.maxAmount ?? MAX_MONETARY_AMOUNT;
  const min = options?.allowNegative ? -max : 0;
  if (!isFiniteInRange(value, min, max)) return null;
  const cents = Math.round((value + Number.EPSILON) * 100);
  if (!Number.isSafeInteger(cents)) return null;
  return cents;
}

/**
 * Converts integer cents back to a two-decimal dollar number.
 */
export function fromCents(cents: number): number {
  return Math.round(cents) / 100;
}

/**
 * Extracts Prisma error code if present.
 */
export function getPrismaErrorCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code;
  }
  return undefined;
}
