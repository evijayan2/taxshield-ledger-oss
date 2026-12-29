/**
 * Parameters required to build a NACHA TXP (Tax Payment) Addenda Record.
 */
export interface TXPParams {
  /** 9-digit Federal EIN or State Tax Identification Number (numeric only) */
  taxId: string;
  /** NACHA Tax Type Code (e.g., "01101" for Federal 941, "0100" for PA SIT) */
  taxTypeCode: string;
  /** End date of the tax period in YYYY-MM-DD or YYMMDD format */
  taxPeriodEnd: string;
  /** Amount to remit in dollars */
  amount: number;
  /** Tax period frequency / type qualifier (e.g., "T" for Tax, "M" for Monthly, "Q" for Quarterly) */
  taxQualifier?: string;
  /** Optional secondary check or reference number */
  checkNumber?: string;
}

/**
 * Normalizes a tax ID string to contain only digits.
 */
function cleanDigits(input: string): string {
  return input.replace(/\D/g, '');
}

const MAX_TXP_AMOUNT_CENTS = 9_999_999_999; // $99,999,999.99 upper bound

/**
 * Formats a date string into YYMMDD format for NACHA TXP compatibility.
 * Parses strictly without timezone-dependent `Date` shifting.
 */
function formatYYMMDD(dateStr: string): string {
  if (typeof dateStr !== 'string' || !dateStr.trim()) {
    throw new Error('taxPeriodEnd is required for TXP addenda generation.');
  }
  const trimmed = dateStr.trim();

  // Strict YYYY-MM-DD (or ISO prefix)
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})(?:T|$)/.exec(trimmed);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    validateCalendarDate(year, month, day);
    return `${String(year).slice(-2)}${isoMatch[2]}${isoMatch[3]}`;
  }

  const digits = cleanDigits(trimmed);
  if (digits.length === 8 && /^\d{8}$/.test(trimmed)) {
    const year = Number(digits.slice(0, 4));
    const month = Number(digits.slice(4, 6));
    const day = Number(digits.slice(6, 8));
    validateCalendarDate(year, month, day);
    return digits.slice(2);
  }
  if (digits.length === 6 && /^\d{6}$/.test(trimmed)) {
    const year = 2000 + Number(digits.slice(0, 2));
    const month = Number(digits.slice(2, 4));
    const day = Number(digits.slice(4, 6));
    validateCalendarDate(year, month, day);
    return digits;
  }

  throw new Error(`Invalid taxPeriodEnd date format for TXP addenda: expected YYYY-MM-DD, YYYYMMDD, or YYMMDD.`);
}

function validateCalendarDate(year: number, month: number, day: number): void {
  if (!Number.isInteger(year) || year < 1990 || year > 2100) {
    throw new Error(`TXP taxPeriodEnd year out of range: ${year}`);
  }
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw new Error(`TXP taxPeriodEnd month out of range: ${month}`);
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date for TXP taxPeriodEnd: ${year}-${month}-${day}`);
  }
}

/**
 * Generates an 80-character standardized NACHA TXP (Tax Payment) Addenda string.
 *
 * TXP Syntax: TXP*{TaxID}*{TaxTypeCode}*{YYMMDD}*{AmountInCents}*{Qualifier}*~
 *
 * @param params Details of the tax remittance
 * @param pad80 Whether to pad with trailing spaces to 80 characters for NACHA record type 7 compatibility
 * @returns Standardized TXP addenda string
 */
export function generateTXPAddenda(params: TXPParams, pad80 = false): string {
  const cleanId = cleanDigits(String(params.taxId || ''));
  if (!cleanId) {
    throw new Error('taxId is required for TXP addenda generation.');
  }
  if (typeof params.amount !== 'number' || !Number.isFinite(params.amount) || params.amount <= 0) {
    throw new Error('TXP remittance amount must be a finite positive number.');
  }
  const amountCents = Math.round(params.amount * 100);
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents > MAX_TXP_AMOUNT_CENTS) {
    throw new Error('TXP remittance amount in cents is out of safe range.');
  }
  const periodEndYYMMDD = formatYYMMDD(params.taxPeriodEnd);
  const qualifier = String(params.taxQualifier || 'T').replace(/[*~]/g, '');
  const taxTypeCode = String(params.taxTypeCode || '').replace(/[*~]/g, '');
  const checkNum = String(params.checkNumber || '').replace(/[*~]/g, '');
  let segment = `TXP*${cleanId}*${taxTypeCode}*${periodEndYYMMDD}*${amountCents}*${qualifier}*`;
  if (checkNum) {
    segment += `**${checkNum}*`;
  }
  segment += '~';
  if (pad80 && segment.length < 80) {
    segment = segment.padEnd(80, ' ');
  }
  return segment;
}

/**
 * Helper to build Federal Form 941 Withholding TXP addenda.
 */
export function buildFederal941TXP(ein: string, quarterEndDate: string, amount: number): string {
  return generateTXPAddenda({
    taxId: ein,
    taxTypeCode: '01101', // 941 Payroll Withholding
    taxPeriodEnd: quarterEndDate,
    amount,
    taxQualifier: 'M',
  });
}

/**
 * Helper to build PA State Income Tax (PA-W3 / SIT) Withholding TXP addenda.
 */
export function buildPaStateSitTXP(stateTaxId: string, periodEndDate: string, amount: number): string {
  return generateTXPAddenda({
    taxId: stateTaxId,
    taxTypeCode: '0100', // PA Employer Withholding
    taxPeriodEnd: periodEndDate,
    amount,
    taxQualifier: 'M',
  });
}
