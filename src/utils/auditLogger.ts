import { AuditLogEntry } from '../types';

const SENSITIVE_AUDIT_KEY_PATTERN = /(mercury|apikey|api_key|secret|password|token|hash|salt|ssn|tin|ein|routing|accountnumber|account_number|bankaccount|bank_account|cookie|authorization|bearer|privatekey|private_key)/i;
const PII_AUDIT_KEY_PATTERN = /^(email|owneremail|phone|streetaddress|address|ipaddress|ip)$/i;

/**
 * Recursively redacts secrets, financial account numbers, and sensitive PII from audit log payloads.
 */
export function sanitizeClientAuditPayload(value: unknown, depth: number = 0): unknown {
  if (depth > 8 || value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeClientAuditPayload(item, depth + 1));
  }
  if (typeof value !== 'object') {
    if (typeof value === 'string') {
      if (value.startsWith('enc:v1:')) return '[ENCRYPTED]';
      if (value.startsWith('secret-token:')) return '[REDACTED]';
    }
    return value;
  }

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_AUDIT_KEY_PATTERN.test(key)) {
      if (key.toLowerCase().includes('lastfour') || key.toLowerCase().includes('masked')) {
        out[key] = val;
      } else {
        out[key] = val === null || val === undefined || val === '' ? val : '[REDACTED]';
      }
      continue;
    }
    if (PII_AUDIT_KEY_PATTERN.test(key)) {
      out[key] = typeof val === 'string' && val.length > 0 ? '[REDACTED]' : val;
      continue;
    }
    out[key] = sanitizeClientAuditPayload(val, depth + 1);
  }
  return out;
}

/**
  * Helper to create a structured AuditLogEntry record for compliance tracking.
  * Sensitive fields (API keys, bank numbers, SSN/TIN/EIN, tokens, emails) are automatically redacted.
  */
export function createAuditLogEntry(
  entityType: string,
  entityId: string,
  action: 'CREATE' | 'UPDATE' | 'DELETE' | 'ACTIVATE',
  actorId: string = 'owner',
  previousState: Record<string, unknown> | null = null,
  newState: Record<string, unknown> | null = null,
  reason: string = 'User initiated ledger update'
): AuditLogEntry {
  const safeEntityId =
    entityId ||
    (newState && typeof newState.id === 'string' && newState.id) ||
    (previousState && typeof previousState.id === 'string' && previousState.id) ||
    `entity_${Date.now()}`;

  const safePrevious = previousState
    ? (sanitizeClientAuditPayload(previousState) as Record<string, unknown>)
    : null;
  const safeNew = newState
    ? (sanitizeClientAuditPayload(newState) as Record<string, unknown>)
    : null;

  return {
    id: `audit_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
    entityType: entityType || 'General',
    entityId: safeEntityId,
    action: action || 'UPDATE',
    actorId: actorId || 'owner',
    previousState: safePrevious,
    newState: safeNew,
    reason,
    timestamp: new Date().toISOString(),
  };
}
