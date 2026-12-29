import { encryptString, decryptString } from 'taxshield-ledger-core';
import { getPool } from './db.js';

const ENC_PREFIX = 'enc:v1:';
const MASK_PATTERN = /[•*]{2,}/;

const SENSITIVE_AUDIT_KEY_PATTERN =
  /^(ssn|ssnencrypted|ssnlastfour|tin|tinplain|tinencrypted|ein|statetaxid|accountnumber|routingnumber|bankaccount|bankaccountmasked|password|passwordhash|secret|secretkey|encryptionkey|mercuryapikey|apikey|token|rawtoken|tokenhash|accesstoken|refreshtoken|certifiedsignature|filecontent|filecontentencrypted|authorization|cookie|email|owneremail|phone|streetaddress|address|ipaddress|achtraceref)$/i;

export class CrossTenantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CrossTenantError';
  }
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

function isEncryptedAtRest(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(ENC_PREFIX);
}

/**
 * Encrypts a non-empty secret string for at-rest storage with the `enc:v1:` prefix.
 */
export function encryptAtRest(value: string | null | undefined): string | null {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (isEncryptedAtRest(trimmed)) return trimmed;
  return `${ENC_PREFIX}${encryptString(trimmed)}`;
}

/**
 * Decrypts an `enc:v1:` value strictly for server-side use (e.g., NACHA / Mercury).
 * Never returns raw `enc:v1:` ciphertext on decryption failure.
 * Legacy plaintext values (without prefix) return as-is with a warning so they can be migrated.
 */
export function decryptAtRest(value: string | null | undefined): string | undefined {
  if (!value || typeof value !== 'string') return undefined;
  if (!isEncryptedAtRest(value)) {
    console.warn('[dataService] Encountered legacy unencrypted at-rest value; re-save to encrypt.');
    return value;
  }
  try {
    return decryptString(value.slice(ENC_PREFIX.length));
  } catch (err) {
    console.error('[dataService] Failed to decrypt enc:v1: field:', err instanceof Error ? err.message : 'unknown error');
    return undefined;
  }
}

/**
 * Masks sensitive numeric strings (routing/account numbers) for safe client display.
 */
export function maskSensitiveDigits(value: string | null | undefined): string | undefined {
  if (!value || typeof value !== 'string') return undefined;
  const plain = isEncryptedAtRest(value) ? decryptAtRest(value) : value;
  if (!plain) return undefined;
  const digits = plain.replace(/\D/g, '');
  if (digits.length <= 4) return '••••';
  return `••••${digits.slice(-4)}`;
}

function isMaskedPlaceholder(value: unknown): boolean {
  return typeof value === 'string' && MASK_PATTERN.test(value);
}

/**
 * Recursively scrubs sensitive PII and credentials from audit payloads before persistence.
 */
export function sanitizeAuditPayloadDeep(obj: unknown, seen = new WeakSet<object>()): unknown {
  if (obj === null || obj === undefined || typeof obj !== 'object') {
    return obj;
  }
  if (seen.has(obj as object)) {
    return '[Circular]';
  }
  seen.add(obj as object);

  if (Array.isArray(obj)) {
    return obj.map((item) => sanitizeAuditPayloadDeep(item, seen));
  }

  const record = obj as Record<string, unknown>;
  const sanitized: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(record)) {
    if (SENSITIVE_AUDIT_KEY_PATTERN.test(key)) {
      sanitized[key] = '••••';
    } else if (typeof val === 'object' && val !== null) {
      sanitized[key] = sanitizeAuditPayloadDeep(val, seen);
    } else {
      sanitized[key] = val;
    }
  }
  return sanitized;
}

function assertFiniteNumber(val: unknown, field: string, opts?: { min?: number; max?: number }): number {
  const num = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(num)) {
    throw new ValidationError(`Invalid numeric value for ${field}.`);
  }
  if (opts?.min !== undefined && num < opts.min) {
    throw new ValidationError(`${field} must be >= ${opts.min}.`);
  }
  if (opts?.max !== undefined && num > opts.max) {
    throw new ValidationError(`${field} must be <= ${opts.max}.`);
  }
  return num;
}

function optionalFiniteNumber(val: unknown, field: string, opts?: { min?: number; max?: number }): number | null {
  if (val === undefined || val === null || val === '') return null;
  return assertFiniteNumber(val, field, opts);
}

export async function getCompanyMercuryApiKey(companyId: string): Promise<string | null> {
  const pool = getPool();
  if (!pool || !companyId) return null;
  try {
    const res = await pool.query('SELECT "mercuryApiKey" FROM companies WHERE id = $1 LIMIT 1', [companyId]);
    const stored = res.rows[0]?.mercuryApiKey;
    return decryptAtRest(stored) ?? null;
  } catch {
    return null;
  }
}

/**
 * Server-only helper returning decrypted company bank credentials scoped by companyId.
 */
export async function getCompanyBankDetails(companyId: string): Promise<{
  routingNumber: string | null;
  accountNumber: string | null;
  mercuryAccountId: string | null;
  mercuryEnvironment: 'SANDBOX' | 'PRODUCTION';
  ein: string | null;
  stateTaxId: string | null;
} | null> {
  const pool = getPool();
  if (!pool || !companyId) return null;
  const res = await pool.query(
    'SELECT "routingNumber", "accountNumber", "mercuryAccountId", "mercuryEnvironment", ein, "stateTaxId" FROM companies WHERE id = $1 LIMIT 1',
    [companyId]
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    routingNumber: decryptAtRest(row.routingNumber) ?? null,
    accountNumber: decryptAtRest(row.accountNumber) ?? null,
    mercuryAccountId: row.mercuryAccountId || null,
    mercuryEnvironment: row.mercuryEnvironment === 'PRODUCTION' ? 'PRODUCTION' : 'SANDBOX',
    ein: row.ein || null,
    stateTaxId: row.stateTaxId || null,
  };
}

/**
 * Server-only helper returning decrypted employee bank details strictly scoped to companyId.
 */
export async function getEmployeeBankDetails(companyId: string, employeeId: string): Promise<{
  id: string;
  firstName: string;
  lastName: string;
  accountType: string;
  routingNumber: string | null;
  accountNumber: string | null;
} | null> {
  const pool = getPool();
  if (!pool || !companyId || !employeeId) return null;
  const res = await pool.query(
    'SELECT id, first_name, last_name, account_type, routing_number, account_number FROM employees WHERE id = $1 AND company_id = $2 LIMIT 1',
    [employeeId, companyId]
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    id: row.id,
    firstName: row.first_name || '',
    lastName: row.last_name || '',
    accountType: row.account_type || 'CHECKING',
    routingNumber: decryptAtRest(row.routing_number) ?? null,
    accountNumber: decryptAtRest(row.account_number) ?? null,
  };
}

function sanitizeCompanyForClient(company: any): any {
  if (!company || typeof company !== 'object') return company;
  const { mercuryApiKey, routingNumber, accountNumber, ...safe } = company;
  const hasRouting = Boolean(company.routingNumberConfigured || (typeof routingNumber === 'string' && routingNumber.trim().length > 0));
  const hasAccount = Boolean(company.accountNumberConfigured || (typeof accountNumber === 'string' && accountNumber.trim().length > 0));
  return {
    ...safe,
    mercuryApiKeyConfigured: Boolean(
      company.mercuryApiKeyConfigured || (typeof mercuryApiKey === 'string' && mercuryApiKey.trim().length > 0)
    ),
    routingNumberConfigured: hasRouting,
    accountNumberConfigured: hasAccount,
    routingNumber: hasRouting ? maskSensitiveDigits(routingNumber) : undefined,
    accountNumber: hasAccount ? maskSensitiveDigits(accountNumber) : undefined,
  };
}

function sanitizeEmployeeForClient(emp: any): any {
  if (!emp || typeof emp !== 'object') return emp;
  const { ssnEncrypted, routingNumber, accountNumber, _plainSsn, ssn, ...safe } = emp;
  const hasRouting = Boolean(emp.routingNumberConfigured || (typeof routingNumber === 'string' && routingNumber.trim().length > 0));
  const hasAccount = Boolean(emp.accountNumberConfigured || (typeof accountNumber === 'string' && accountNumber.trim().length > 0));
  return {
    ...safe,
    ssnConfigured: Boolean(emp.ssnConfigured || (typeof ssnEncrypted === 'string' && ssnEncrypted.trim().length > 0)),
    routingNumberConfigured: hasRouting,
    accountNumberConfigured: hasAccount,
    routingNumber: hasRouting ? maskSensitiveDigits(routingNumber) : undefined,
    accountNumber: hasAccount ? maskSensitiveDigits(accountNumber) : undefined,
  };
}

export async function loadAllDataFromPostgres(companyId?: string): Promise<any | null> {
  const pool = getPool();
  if (!pool) return null;
  if (!companyId || typeof companyId !== 'string' || !companyId.trim()) {
    // Strictly require tenant context to prevent cross-company leakage.
    return null;
  }

  try {
    const snapshotId = `current_state:${companyId}`;
    const [compRes, snapRes] = await Promise.all([
      pool.query('SELECT * FROM companies WHERE id = $1 LIMIT 1', [companyId]).catch(() => ({ rows: [] })),
      pool.query('SELECT data FROM app_state_snapshots WHERE id = $1', [snapshotId]).catch(() => ({ rows: [] })),
    ]);

    let org: any = null;
    let storedMercuryKey = false;
    if (compRes.rows.length > 0) {
      const cRow = compRes.rows[0];
      storedMercuryKey = Boolean(cRow.mercuryApiKey && String(cRow.mercuryApiKey).trim().length > 0);
      const stateTaxId = cRow.statetaxid ?? cRow.state_tax_id ?? cRow.stateTaxId ?? '';
      const ownerName = cRow.ownername ?? cRow.owner_name ?? cRow.ownerName ?? '';
      const ownerEmail = cRow.owneremail ?? cRow.owner_email ?? cRow.ownerEmail ?? '';
      const rawBracket = cRow.ownertaxbracket ?? cRow.owner_tax_bracket ?? cRow.ownerTaxBracket ?? null;
      const stateFilingFreq = cRow.statefilingfrequency ?? cRow.state_filing_frequency ?? cRow.stateFilingFrequency ?? cRow.filingFrequencyPa ?? 'MONTHLY';
      const payFreq = cRow.payfrequency ?? cRow.pay_frequency ?? cRow.payFrequency ?? 'BI_WEEKLY';
      const rawMileage = cRow.standardmileagerate ?? cRow.standard_mileage_rate ?? cRow.standardMileageRate ?? null;
      const entityType = cRow.entity_type ?? cRow.entityType ?? 'LLC_SINGLE_MEMBER';

      org = sanitizeCompanyForClient({
        id: cRow.id,
        name: cRow.name || '',
        entityType: entityType || 'LLC_SINGLE_MEMBER',
        ein: cRow.ein || '',
        stateTaxId: stateTaxId || '',
        address: cRow.address || '',
        city: cRow.city || '',
        state: cRow.state || 'PA',
        zip: cRow.zip || '',
        ownerName: ownerName || '',
        ownerEmail: ownerEmail || '',
        ownerTaxBracket: rawBracket === null ? undefined : (typeof rawBracket === 'number' ? rawBracket : parseFloat(rawBracket)),
        stateFilingFrequency: stateFilingFreq || 'MONTHLY',
        filingFrequencyPA: stateFilingFreq || 'MONTHLY',
        payFrequency: payFreq || 'BI_WEEKLY',
        standardMileageRate: rawMileage === null ? undefined : (typeof rawMileage === 'number' ? rawMileage : parseFloat(rawMileage)),
        bankName: cRow.bankName || undefined,
        routingNumber: cRow.routingNumber || undefined,
        accountNumber: cRow.accountNumber || undefined,
        mercuryAccountId: cRow.mercuryAccountId || undefined,
        mercuryEnvironment: cRow.mercuryEnvironment || undefined,
        mercuryApiKeyConfigured: storedMercuryKey,
      });
    } else {
      org = {
        id: companyId,
        name: '',
        ein: '',
        stateTaxId: '',
        address: '',
        city: '',
        state: 'PA',
        zip: '',
        ownerName: '',
        ownerEmail: '',
        ownerTaxBracket: undefined,
        stateFilingFrequency: 'MONTHLY',
        filingFrequencyPA: 'MONTHLY',
        payFrequency: 'BI_WEEKLY',
        standardMileageRate: undefined,
        mercuryApiKeyConfigured: false,
        routingNumberConfigured: false,
        accountNumberConfigured: false,
      };
    }

    // Fast path: strictly tenant-matched snapshot only (no global 'current_state' or 'comp_main' fallback)
    if (snapRes.rows.length > 0 && snapRes.rows[0].data) {
      const snapData = snapRes.rows[0].data;
      const snapCompanyId = snapData.company?.id || snapData.org?.id;
      if (snapCompanyId === companyId) {
        if (org && org.name && org.ein) {
          snapData.org = sanitizeCompanyForClient({
            ...snapData.org,
            ...org,
            mercuryApiKeyConfigured: storedMercuryKey,
          });
          snapData.company = snapData.org;
        } else {
          snapData.org = sanitizeCompanyForClient(snapData.org);
          snapData.company = snapData.org;
        }
        const defaultPayFreq = snapData.company?.payFrequency || snapData.org?.payFrequency || 'BI_WEEKLY';
        if (Array.isArray(snapData.employees)) {
          snapData.employees = snapData.employees.map((rawEmp: any) => {
            const emp = sanitizeEmployeeForClient(rawEmp);
            if (!emp.payFrequency) emp.payFrequency = defaultPayFreq;
            if (emp.payRate === undefined || emp.payRate === null) emp.payRate = 0;
            return emp;
          });
        }
        if (Array.isArray(snapData.auditLogs)) {
          snapData.auditLogs = snapData.auditLogs.map((log: any) => ({
            ...log,
            entityId: log.entityId || log.newState?.id || log.previousState?.id || log.id || 'unknown',
            previousState: sanitizeAuditPayloadDeep(log.previousState),
            newState: sanitizeAuditPayloadDeep(log.newState),
          }));
        }
        return snapData;
      }
    }

    // Fallback: strictly company-scoped relational queries across all 10 tables
    const [
      empRes,
      milRes,
      trvRes,
      runRes,
      stubRes,
      taskRes,
      genRes,
      tsRes,
      auditRes,
      tyRes,
    ] = await Promise.all([
      pool.query('SELECT * FROM employees WHERE company_id = $1 ORDER BY first_name ASC', [companyId]).catch(() => ({ rows: [] })),
      pool.query('SELECT * FROM mileage_logs WHERE company_id = $1 ORDER BY trip_date DESC', [companyId]).catch(() => ({ rows: [] })),
      pool.query('SELECT * FROM travel_expenses WHERE company_id = $1 ORDER BY expense_date DESC', [companyId]).catch(() => ({ rows: [] })),
      pool.query('SELECT * FROM payroll_runs WHERE company_id = $1 ORDER BY period_end DESC', [companyId]).catch(() => ({ rows: [] })),
      pool.query(
        'SELECT ps.* FROM pay_stubs ps INNER JOIN payroll_runs pr ON pr.id = ps.payroll_run_id WHERE pr.company_id = $1 ORDER BY ps.pay_date DESC',
        [companyId]
      ).catch(() => ({ rows: [] })),
      pool.query('SELECT * FROM compliance_tasks WHERE company_id = $1 ORDER BY due_date ASC', [companyId]).catch(() => ({ rows: [] })),
      pool.query('SELECT * FROM general_expenses WHERE company_id = $1 ORDER BY expense_date DESC', [companyId]).catch(() => ({ rows: [] })),
      pool.query(
        'SELECT t.* FROM timesheets t INNER JOIN employees e ON e.id = t.employee_id WHERE e.company_id = $1 ORDER BY t.work_date DESC',
        [companyId]
      ).catch(() => ({ rows: [] })),
      pool.query('SELECT * FROM audit_log_entries WHERE "companyId" = $1 ORDER BY timestamp DESC', [companyId]).catch(() => ({ rows: [] })),
      pool.query('SELECT * FROM tax_years WHERE "companyId" = $1 ORDER BY year DESC', [companyId]).catch(() => ({ rows: [] })),
    ]);

    const employees = empRes.rows.map((e: any) => {
      const locCode = e.local_tax_jurisdiction_code || e.pa_psd_code || undefined;
      const locName = e.local_tax_jurisdiction_name || e.pa_psd_name || undefined;
      const locRate = e.local_tax_rate !== undefined && e.local_tax_rate !== null ? parseFloat(e.local_tax_rate) : (e.pa_resident_eit_rate ? parseFloat(e.pa_resident_eit_rate) : undefined);
      const flatAnn = e.local_flat_tax_annual !== undefined && e.local_flat_tax_annual !== null ? parseFloat(e.local_flat_tax_annual) : (e.pa_lst_annual ? parseFloat(e.pa_lst_annual) : undefined);
      const flatExempt = e.local_flat_tax_exempt ?? e.pa_lst_exempt ?? false;

      return sanitizeEmployeeForClient({
        id: e.id,
        firstName: e.first_name,
        lastName: e.last_name,
        age: e.age ? parseInt(e.age, 10) : undefined,
        email: e.email,
        phone: e.phone,
        ssnLastFour: e.ssn_last_four,
        ssnEncrypted: e.ssn_encrypted || undefined,
        streetAddress: e.street_address || undefined,
        city: e.city || undefined,
        state: e.state || undefined,
        zip: e.zip || undefined,
        employmentType: e.employment_type,
        payRate: parseFloat(e.pay_rate),
        payFrequency: e.pay_frequency,
        w4FilingStatus: e.w4_filing_status,
        w4MultipleJobs: e.w4_multiple_jobs,
        w4DependentCredit: parseFloat(e.w4_dependent_credit),
        w4OtherIncome: parseFloat(e.w4_other_income),
        w4Deductions: parseFloat(e.w4_deductions),
        w4ExtraWithholding: parseFloat(e.w4_extra_withholding),
        workState: e.work_state || undefined,
        stateW4FilingStatus: e.state_w4_filing_status || undefined,
        stateAllowances: e.state_allowances ? parseInt(e.state_allowances, 10) : 0,
        localTaxJurisdictionCode: locCode,
        localTaxJurisdictionName: locName,
        localTaxRate: locRate,
        localFlatTaxAnnual: flatAnn,
        localFlatTaxExempt: flatExempt,
        taxAttributes: e.tax_attributes || undefined,
        paPsdCode: locCode || '',
        paPsdName: locName || '',
        paResidentEitRate: locRate,
        paWorkPsdCode: locCode || '',
        paWorkEitRate: locRate,
        paLstAnnual: flatAnn,
        paLstExempt: flatExempt,
        bankName: e.bank_name || undefined,
        accountType: e.account_type || 'CHECKING',
        routingNumber: e.routing_number || undefined,
        accountNumber: e.account_number || undefined,
        bankAccountMasked: e.bank_account_masked || undefined,
        isActive: e.is_active,
      });
    });

    const mileageLogs = milRes.rows.map((m: any) => ({
      id: m.id,
      employeeId: m.employee_id,
      tripDate: m.trip_date,
      originLocation: m.origin_location,
      destinationLocation: m.destination_location,
      businessPurpose: m.business_purpose,
      startOdometer: parseFloat(m.start_odometer),
      endOdometer: parseFloat(m.end_odometer),
      calculatedMiles: parseFloat(m.calculated_miles),
      rateApplied: parseFloat(m.rate_applied),
      mileageAllowance: parseFloat(m.mileage_allowance),
      isReimbursableAccountablePlan: m.is_reimbursable_accountable_plan,
      status: m.status,
      linkedPayStubId: m.linked_pay_stub_id,
      notes: m.notes,
      createdAt: m.created_at,
    }));

    const travelExpenses = trvRes.rows.map((t: any) => ({
      id: t.id,
      employeeId: t.employee_id,
      mileageLogId: t.mileage_log_id,
      expenseDate: t.expense_date,
      category: t.category,
      description: t.description,
      amount: parseFloat(t.amount),
      paymentSource: t.payment_source,
      receiptNote: t.receipt_note,
      receiptUrl: t.receipt_url,
      isReimbursable: t.is_reimbursable,
      status: t.status,
      linkedPayStubId: t.linked_pay_stub_id,
      createdAt: t.created_at,
    }));

    const payrollRuns = runRes.rows.map((r: any) => ({
      id: r.id,
      periodStart: r.period_start,
      periodEnd: r.period_end,
      payDate: r.pay_date,
      status: r.status,
      totalGross: parseFloat(r.total_gross),
      totalEmployeeTaxes: parseFloat(r.total_employee_taxes),
      totalReimbursements: parseFloat(r.total_reimbursements),
      totalNetPay: parseFloat(r.total_net_pay),
      totalEmployerTaxes: parseFloat(r.total_employer_taxes),
      totalCompanyCost: parseFloat(r.total_company_cost),
      stubsCount: r.stubs_count,
      createdAt: r.created_at,
      lockedAt: r.locked_at,
    }));

    const payStubs = stubRes.rows.map((s: any) => {
      const stateCode = s.state_code || 'PA';
      const localityCode = s.locality_code || undefined;
      const localityName = s.locality_name || undefined;
      const stateIncTax = parseFloat(s.state_income_tax ?? s.pa_state_tax ?? 0);
      const localIncTax = parseFloat(s.local_income_tax ?? s.pa_local_eit ?? 0);
      const localFlat = parseFloat(s.local_flat_tax ?? s.pa_lst ?? 0);
      const employerSuta = parseFloat(s.employer_state_unemployment ?? s.employer_pa_uc ?? 0);
      const employeePaUc = parseFloat(s.employee_pa_uc ?? 0);

      return {
        id: s.id,
        payrollRunId: s.payroll_run_id,
        employeeId: s.employee_id,
        periodStart: s.period_start,
        periodEnd: s.period_end,
        payDate: s.pay_date,
        hoursWorked: parseFloat(s.hours_worked),
        overtimeHours: parseFloat(s.overtime_hours),
        hourlyRate: parseFloat(s.hourly_rate),
        grossEarnings: parseFloat(s.gross_earnings),
        federalIncomeTax: parseFloat(s.federal_income_tax),
        socialSecurityTax: parseFloat(s.social_security_tax),
        medicareTax: parseFloat(s.medicare_tax),
        stateCode,
        localityCode,
        localityName,
        stateIncomeTax: stateIncTax,
        localIncomeTax: localIncTax,
        localFlatTax: localFlat,
        paStateTax: stateIncTax,
        paLocalEit: localIncTax,
        paLst: localFlat,
        totalEmployeeTaxes: parseFloat(s.total_employee_taxes),
        mileageReimbursement: parseFloat(s.mileage_reimbursement),
        travelExpensesReimbursement: parseFloat(s.travel_expenses_reimbursement),
        totalReimbursements: parseFloat(s.total_reimbursements),
        netPay: parseFloat(s.net_pay),
        employerSocialSecurity: parseFloat(s.employer_social_security),
        employerMedicare: parseFloat(s.employer_medicare),
        employerStateUnemployment: employerSuta,
        employerPaUc: employerSuta,
        employeePaUc,
        isPaUcExempt: Boolean((s.tax_breakdown as any)?.isPaUcExempt),
        taxBreakdown: s.tax_breakdown || undefined,
        totalEmployerTaxes: parseFloat(s.total_employer_taxes),
        totalCompanyCost: parseFloat(s.total_company_cost),
        disbursementMethod: s.disbursement_method || 'ACH',
        disbursementStatus: s.disbursement_status,
        achTraceRef: s.ach_trace_ref || s.zelle_confirmation_ref || undefined,
        paidAt: s.paid_at,
        createdAt: s.created_at,
      };
    });

    const complianceTasks = taskRes.rows.map((c: any) => ({
      id: c.id,
      jurisdiction: c.jurisdiction,
      formIdentifier: c.form_identifier,
      title: c.title,
      taxPeriodLabel: c.tax_period_label,
      dueDate: c.due_date,
      filingMethod: c.filing_method,
      portalUrl: c.portal_url,
      status: c.status,
      amountDue: parseFloat(c.amount_due),
      boxValues: c.box_values,
      confirmationNumber: c.confirmation_number,
      filedDate: c.filed_date,
      notes: c.notes,
      createdAt: c.created_at,
    }));

    const generalExpenses = genRes.rows.map((g: any) => ({
      id: g.id,
      expenseDate: g.expense_date,
      category: g.category,
      payee: g.payee,
      description: g.description,
      amount: parseFloat(g.amount),
      scheduleCLine: g.schedule_c_line,
      isTaxDeductible: g.is_tax_deductible,
      notes: g.notes,
      createdAt: g.created_at,
    }));

    const timesheets = tsRes.rows.map((t: any) => ({
      id: t.id,
      employeeId: t.employee_id,
      workDate: t.work_date,
      startTime: t.start_time,
      endTime: t.end_time,
      unpaidBreakMinutes: parseInt(t.unpaid_break_minutes || '0', 10),
      regularHours: parseFloat(t.regular_hours),
      overtimeHours: parseFloat(t.overtime_hours),
      notes: t.notes,
      status: t.status,
      linkedPayStubId: t.linked_pay_stub_id,
      createdAt: t.created_at,
    }));

    const auditLogs = auditRes.rows.map((a: any) => ({
      id: a.id,
      companyId: a.companyId,
      entityType: a.entityType,
      entityId: a.entityId,
      action: a.action,
      actorId: a.actorId,
      previousState: sanitizeAuditPayloadDeep(a.previousState),
      newState: sanitizeAuditPayloadDeep(a.newState),
      reason: a.reason,
      timestamp: a.timestamp,
    }));

    let taxYears = tyRes.rows.map((t: any) => ({
      id: t.id,
      companyId: t.companyId,
      year: parseInt(t.year, 10),
      status: t.status,
      createdAt: t.createdAt,
    }));

    if (taxYears.length === 0) {
      taxYears = [{
        id: `ty_${companyId}_2026`,
        companyId,
        year: 2026,
        status: 'ACTIVE',
        createdAt: new Date().toISOString(),
      }];
    }

    return {
      company: org,
      org,
      employees,
      mileageLogs,
      travelExpenses,
      payrollRuns,
      payStubs,
      complianceTasks,
      generalExpenses,
      timesheets,
      auditLogs,
      taxYears,
    };
  } catch (err) {
    console.error('[dataService] Error loading data from PostgreSQL:', err instanceof Error ? err.message : 'unknown error');
    return null;
  }
}

async function assertNoForeignOwnedIds(
  client: any,
  table: string,
  companyColumn: string,
  ids: string[],
  companyId: string
): Promise<void> {
  const uniqueIds = Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.trim().length > 0)));
  if (uniqueIds.length === 0) return;
  const res = await client.query(
    `SELECT id FROM ${table} WHERE id = ANY($1::text[]) AND "${companyColumn}" IS DISTINCT FROM $2 LIMIT 1`,
    [uniqueIds, companyId]
  );
  if (res.rows.length > 0) {
    throw new CrossTenantError(`Cross-tenant ID violation detected in ${table}.`);
  }
}

async function assertNoForeignOwnedIdsSnake(
  client: any,
  table: string,
  ids: string[],
  companyId: string
): Promise<void> {
  const uniqueIds = Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.trim().length > 0)));
  if (uniqueIds.length === 0) return;
  const res = await client.query(
    `SELECT id FROM ${table} WHERE id = ANY($1::text[]) AND company_id IS DISTINCT FROM $2 LIMIT 1`,
    [uniqueIds, companyId]
  );
  if (res.rows.length > 0) {
    throw new CrossTenantError(`Cross-tenant ID violation detected in ${table}.`);
  }
}

/**
 * Saves the full client ledger state with tenant-scoped upserts.
 * Rows missing from the payload are kept, not deleted, so cascaded child
 * records (W-9s, tax lines, histories) are never lost by auto-save.
 * Removals need dedicated per-entity delete endpoints.
 */
export async function saveAllDataToPostgres(rawData: any, authenticatedCompanyId?: string): Promise<{ success: boolean; error?: string }> {
  const pool = getPool();
  if (!pool) {
    return { success: false, error: 'No POSTGRES_URL configured' };
  }
  if (!authenticatedCompanyId || typeof authenticatedCompanyId !== 'string' || !authenticatedCompanyId.trim()) {
    return { success: false, error: 'Authenticated company context is required.' };
  }
  if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) {
    return { success: false, error: 'Invalid ledger payload.' };
  }

  const data = JSON.parse(JSON.stringify(rawData));
  const compId = authenticatedCompanyId;
  const client = await pool.connect();

  try {
    const companyData = data.company || data.org;
    const defaultPayFreq = companyData?.payFrequency || companyData?.filingFrequencyPA || 'BI_WEEKLY';

    const existingComp = await client.query(
      'SELECT id, "mercuryApiKey", "routingNumber", "accountNumber", "mercuryEnvironment" FROM companies WHERE id = $1 LIMIT 1',
      [compId]
    ).catch(() => ({ rows: [] }));
    const existingRow = existingComp.rows[0];

    const existingEmpsRes = await client.query(
      'SELECT id, ssn_encrypted, routing_number, account_number FROM employees WHERE company_id = $1',
      [compId]
    ).catch(() => ({ rows: [] }));
    const existingEmpMap = new Map<string, any>(existingEmpsRes.rows.map((r: any) => [r.id, r]));

    // Preserve existing encrypted secrets if client omitted or sent masked placeholder
    const incomingMercuryKey = typeof companyData?.mercuryApiKey === 'string' ? companyData.mercuryApiKey.trim() : '';
    const encryptedMercuryKey = incomingMercuryKey && !isMaskedPlaceholder(incomingMercuryKey)
      ? encryptAtRest(incomingMercuryKey)
      : (existingRow?.mercuryApiKey ? encryptAtRest(existingRow.mercuryApiKey) : null);

    const resolveCompanyBank = (incoming: unknown, existingVal: unknown): string | null => {
      if (typeof incoming === 'string') {
        const trimmed = incoming.trim();
        if (!trimmed) return null;
        if (isMaskedPlaceholder(trimmed)) return existingVal ? encryptAtRest(String(existingVal)) : null;
        return encryptAtRest(trimmed);
      }
      return existingVal ? encryptAtRest(String(existingVal)) : null;
    };

    const encryptedCompanyRouting = resolveCompanyBank(companyData?.routingNumber, existingRow?.routingNumber);
    const encryptedCompanyAccount = resolveCompanyBank(companyData?.accountNumber, existingRow?.accountNumber);

    if (companyData) {
      companyData.id = compId;
      delete companyData.mercuryApiKey;
      companyData.mercuryApiKeyConfigured = Boolean(encryptedMercuryKey);
      companyData.routingNumberConfigured = Boolean(encryptedCompanyRouting);
      companyData.accountNumberConfigured = Boolean(encryptedCompanyAccount);
      companyData.routingNumber = encryptedCompanyRouting ?? undefined;
      companyData.accountNumber = encryptedCompanyAccount ?? undefined;
      data.company = companyData;
      data.org = companyData;
    }

    const ownerEmail = companyData?.ownerEmail || 'system';

    // Validate & sanitize incoming employee rows; preserve encrypted bank/SSN when client sends masked/omitted
    if (Array.isArray(data.employees)) {
      for (const emp of data.employees) {
        if (!emp || typeof emp !== 'object' || typeof emp.id !== 'string' || !emp.id.trim()) {
          throw new ValidationError('Each employee must have a valid string id.');
        }
        const existingEmp = existingEmpMap.get(emp.id);
        if (!emp.payFrequency) emp.payFrequency = defaultPayFreq;
        emp.payRate = assertFiniteNumber(emp.payRate ?? 0, 'employee.payRate', { min: 0, max: 10_000_000 });
        if (emp.age !== undefined && emp.age !== null && emp.age !== '') {
          emp.age = Math.trunc(assertFiniteNumber(emp.age, 'employee.age', { min: 0, max: 130 }));
        }
        if (!emp.employmentType) emp.employmentType = '1099_CONTRACTOR';
        if (!emp.w4FilingStatus) emp.w4FilingStatus = 'SINGLE';

        const resolveEmpBank = (incoming: unknown, existingVal: unknown): string | undefined => {
          if (typeof incoming === 'string') {
            const trimmed = incoming.trim();
            if (!trimmed) return undefined;
            if (isMaskedPlaceholder(trimmed)) return existingVal ? encryptAtRest(String(existingVal)) ?? undefined : undefined;
            return encryptAtRest(trimmed) ?? undefined;
          }
          return existingVal ? encryptAtRest(String(existingVal)) ?? undefined : undefined;
        };

        emp.routingNumber = resolveEmpBank(emp.routingNumber, existingEmp?.routing_number);
        emp.accountNumber = resolveEmpBank(emp.accountNumber, existingEmp?.account_number);
        if (!emp.ssnEncrypted || typeof emp.ssnEncrypted !== 'string' || !emp.ssnEncrypted.trim()) {
          emp.ssnEncrypted = existingEmp?.ssn_encrypted || undefined;
        }
        delete emp._plainSsn;
        delete emp.ssn;
      }
    }

    // Recursively scrub auditLogs before saving into snapshot or audit_log_entries
    if (Array.isArray(data.auditLogs)) {
      data.auditLogs = data.auditLogs.map((log: any) => ({
        ...log,
        id: log.id || `audit_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        companyId: compId,
        entityType: log.entityType || 'General',
        entityId: log.entityId || log.newState?.id || log.previousState?.id || log.id || 'unknown',
        action: log.action || 'UPDATE',
        actorId: log.actorId || ownerEmail,
        previousState: sanitizeAuditPayloadDeep(log.previousState),
        newState: sanitizeAuditPayloadDeep(log.newState),
        timestamp: log.timestamp || new Date().toISOString(),
      }));
    }

    await client.query('BEGIN');

    // Enforce cross-tenant primary/foreign key ownership before mutating any tables
    const empIdsInPayload: string[] = Array.isArray(data.employees) ? data.employees.map((e: any) => e.id) : [];
    const runIdsInPayload: string[] = Array.isArray(data.payrollRuns) ? data.payrollRuns.map((r: any) => r.id) : [];

    await assertNoForeignOwnedIdsSnake(client, 'employees', empIdsInPayload, compId);
    await assertNoForeignOwnedIdsSnake(client, 'payroll_runs', runIdsInPayload, compId);
    if (Array.isArray(data.mileageLogs)) {
      await assertNoForeignOwnedIdsSnake(client, 'mileage_logs', data.mileageLogs.map((m: any) => m.id), compId);
      await assertNoForeignOwnedIdsSnake(client, 'employees', data.mileageLogs.map((m: any) => m.employeeId), compId);
    }
    if (Array.isArray(data.travelExpenses)) {
      await assertNoForeignOwnedIdsSnake(client, 'travel_expenses', data.travelExpenses.map((t: any) => t.id), compId);
      await assertNoForeignOwnedIdsSnake(client, 'employees', data.travelExpenses.map((t: any) => t.employeeId), compId);
    }
    if (Array.isArray(data.complianceTasks)) {
      await assertNoForeignOwnedIdsSnake(client, 'compliance_tasks', data.complianceTasks.map((c: any) => c.id), compId);
    }
    if (Array.isArray(data.generalExpenses)) {
      await assertNoForeignOwnedIdsSnake(client, 'general_expenses', data.generalExpenses.map((g: any) => g.id), compId);
    }
    if (Array.isArray(data.payStubs)) {
      await assertNoForeignOwnedIdsSnake(client, 'payroll_runs', data.payStubs.map((s: any) => s.payrollRunId), compId);
      await assertNoForeignOwnedIdsSnake(client, 'employees', data.payStubs.map((s: any) => s.employeeId), compId);
      const stubIds = data.payStubs.map((s: any) => s.id).filter((id: unknown) => typeof id === 'string' && id.trim().length > 0);
      if (stubIds.length > 0) {
        const foreignStub = await client.query(
          `SELECT ps.id FROM pay_stubs ps
           INNER JOIN payroll_runs pr ON pr.id = ps.payroll_run_id
           WHERE ps.id = ANY($1::text[]) AND pr.company_id IS DISTINCT FROM $2 LIMIT 1`,
          [stubIds, compId]
        );
        if (foreignStub.rows.length > 0) {
          throw new CrossTenantError('Cross-tenant ID violation detected in pay_stubs.');
        }
      }
    }
    if (Array.isArray(data.timesheets)) {
      await assertNoForeignOwnedIdsSnake(client, 'employees', data.timesheets.map((t: any) => t.employeeId), compId);
      const tsIds = data.timesheets.map((t: any) => t.id).filter((id: unknown) => typeof id === 'string' && id.trim().length > 0);
      if (tsIds.length > 0) {
        const foreignTs = await client.query(
          `SELECT t.id FROM timesheets t
           INNER JOIN employees e ON e.id = t.employee_id
           WHERE t.id = ANY($1::text[]) AND e.company_id IS DISTINCT FROM $2 LIMIT 1`,
          [tsIds, compId]
        );
        if (foreignTs.rows.length > 0) {
          throw new CrossTenantError('Cross-tenant ID violation detected in timesheets.');
        }
      }
    }
    if (Array.isArray(data.auditLogs)) {
      await assertNoForeignOwnedIds(client, 'audit_log_entries', 'companyId', data.auditLogs.map((l: any) => l.id), compId);
    }

    // 1. Save strictly tenant-scoped snapshot (secrets encrypted, auditLogs scrubbed)
    const snapshotId = `current_state:${compId}`;
    await client.query(
      `INSERT INTO app_state_snapshots (id, data, updated_at)
       VALUES ($1, $2, CURRENT_TIMESTAMP)
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = CURRENT_TIMESTAMP`,
      [snapshotId, JSON.stringify(data)]
    );

    // 2. Sync company row
    if (companyData) {
      const ownerTaxBracket = optionalFiniteNumber(companyData.ownerTaxBracket, 'company.ownerTaxBracket', { min: 0, max: 100 });
      const standardMileageRate = optionalFiniteNumber(companyData.standardMileageRate, 'company.standardMileageRate', { min: 0, max: 10 });
      await client.query(
        `INSERT INTO companies (
          id, name, entity_type, ein, "stateTaxId", address, city, state, zip,
          "ownerName", "ownerEmail", "ownerTaxBracket", "stateFilingFrequency", "payFrequency", "standardMileageRate",
          "bankName", "routingNumber", "accountNumber", "mercuryApiKey", "mercuryAccountId", "mercuryEnvironment", "updatedAt"
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, CURRENT_TIMESTAMP)
        ON CONFLICT (id) DO UPDATE SET
          name = EXCLUDED.name,
          entity_type = EXCLUDED.entity_type,
          ein = EXCLUDED.ein,
          "stateTaxId" = EXCLUDED."stateTaxId",
          address = EXCLUDED.address,
          city = EXCLUDED.city,
          state = EXCLUDED.state,
          zip = EXCLUDED.zip,
          "ownerName" = EXCLUDED."ownerName",
          "ownerEmail" = EXCLUDED."ownerEmail",
          "ownerTaxBracket" = EXCLUDED."ownerTaxBracket",
          "stateFilingFrequency" = EXCLUDED."stateFilingFrequency",
          "payFrequency" = EXCLUDED."payFrequency",
          "standardMileageRate" = EXCLUDED."standardMileageRate",
          "bankName" = EXCLUDED."bankName",
          "routingNumber" = EXCLUDED."routingNumber",
          "accountNumber" = EXCLUDED."accountNumber",
          "mercuryApiKey" = EXCLUDED."mercuryApiKey",
          "mercuryAccountId" = EXCLUDED."mercuryAccountId",
          "mercuryEnvironment" = EXCLUDED."mercuryEnvironment",
          "updatedAt" = CURRENT_TIMESTAMP`,
        [
          compId,
          String(companyData.name || 'Unnamed LLC').slice(0, 200),
          String(companyData.entityType || 'LLC_SINGLE_MEMBER').slice(0, 60),
          String(companyData.ein || '00-0000000').slice(0, 20),
          String(companyData.stateTaxId || '').slice(0, 40),
          String(companyData.address || '').slice(0, 250),
          String(companyData.city || '').slice(0, 100),
          String(companyData.state || 'PA').slice(0, 2).toUpperCase(),
          String(companyData.zip || '').slice(0, 15),
          String(companyData.ownerName || 'Managing Member').slice(0, 150),
          String(companyData.ownerEmail || '').slice(0, 254),
          ownerTaxBracket,
          String(companyData.stateFilingFrequency || companyData.filingFrequencyPA || companyData.filingFrequencyPa || 'MONTHLY').slice(0, 40),
          String(companyData.payFrequency || defaultPayFreq).slice(0, 40),
          standardMileageRate,
          companyData.bankName ? String(companyData.bankName).slice(0, 120) : null,
          encryptedCompanyRouting,
          encryptedCompanyAccount,
          encryptedMercuryKey,
          companyData.mercuryAccountId ? String(companyData.mercuryAccountId).slice(0, 120) : null,
          companyData.mercuryEnvironment === 'PRODUCTION' ? 'PRODUCTION' : 'SANDBOX',
        ]
      );
    }

    const fallbackCompId = compId;
    const validEmployeeIds = new Set<string>(empIdsInPayload);
    for (const id of existingEmpMap.keys()) {
      validEmployeeIds.add(id);
    }

    // 3. Sync Employees (company-scoped, encrypted bank fields)
    if (Array.isArray(data.employees)) {
      // Upsert in place so existing employees and their cascaded child records are preserved.
      for (const emp of data.employees) {
        const locCode = emp.localTaxJurisdictionCode || emp.paPsdCode || null;
        const locName = emp.localTaxJurisdictionName || emp.paPsdName || null;
        const locRate = null;
        const flatAnn = null;
        const flatExempt = emp.localFlatTaxExempt ?? emp.paLstExempt ?? false;

        await client.query(
          `INSERT INTO employees (
            id, company_id, first_name, last_name, age, email, phone, ssn_last_four, ssn_encrypted,
            street_address, city, state, zip,
            employment_type, pay_rate, pay_frequency, w4_filing_status,
            w4_multiple_jobs, w4_dependent_credit, w4_other_income,
            w4_deductions, w4_extra_withholding, work_state, state_w4_filing_status,
            state_allowances, local_tax_jurisdiction_code, local_tax_jurisdiction_name,
            local_tax_rate, local_flat_tax_annual, local_flat_tax_exempt, tax_attributes,
            bank_name, account_type, routing_number, account_number, bank_account_masked, is_active
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36, $37)
          ON CONFLICT (id) DO UPDATE SET
            company_id = EXCLUDED.company_id,
            first_name = EXCLUDED.first_name,
            last_name = EXCLUDED.last_name,
            age = EXCLUDED.age,
            email = EXCLUDED.email,
            phone = EXCLUDED.phone,
            ssn_last_four = EXCLUDED.ssn_last_four,
            ssn_encrypted = EXCLUDED.ssn_encrypted,
            street_address = EXCLUDED.street_address,
            city = EXCLUDED.city,
            state = EXCLUDED.state,
            zip = EXCLUDED.zip,
            employment_type = EXCLUDED.employment_type,
            pay_rate = EXCLUDED.pay_rate,
            pay_frequency = EXCLUDED.pay_frequency,
            w4_filing_status = EXCLUDED.w4_filing_status,
            w4_multiple_jobs = EXCLUDED.w4_multiple_jobs,
            w4_dependent_credit = EXCLUDED.w4_dependent_credit,
            w4_other_income = EXCLUDED.w4_other_income,
            w4_deductions = EXCLUDED.w4_deductions,
            w4_extra_withholding = EXCLUDED.w4_extra_withholding,
            work_state = EXCLUDED.work_state,
            state_w4_filing_status = EXCLUDED.state_w4_filing_status,
            state_allowances = EXCLUDED.state_allowances,
            local_tax_jurisdiction_code = EXCLUDED.local_tax_jurisdiction_code,
            local_tax_jurisdiction_name = EXCLUDED.local_tax_jurisdiction_name,
            local_tax_rate = EXCLUDED.local_tax_rate,
            local_flat_tax_annual = EXCLUDED.local_flat_tax_annual,
            local_flat_tax_exempt = EXCLUDED.local_flat_tax_exempt,
            tax_attributes = EXCLUDED.tax_attributes,
            bank_name = EXCLUDED.bank_name,
            account_type = EXCLUDED.account_type,
            routing_number = EXCLUDED.routing_number,
            account_number = EXCLUDED.account_number,
            bank_account_masked = EXCLUDED.bank_account_masked,
            is_active = EXCLUDED.is_active`,
          [
            emp.id,
            fallbackCompId,
            String(emp.firstName || '').slice(0, 120),
            String(emp.lastName || '').slice(0, 120),
            emp.age ?? null,
            String(emp.email || '').slice(0, 254),
            String(emp.phone || '').slice(0, 40),
            String(emp.ssnLastFour || '').slice(0, 4),
            emp.ssnEncrypted || null,
            emp.streetAddress || null,
            emp.city || null,
            emp.state || null,
            emp.zip || null,
            emp.employmentType || '1099_CONTRACTOR',
            emp.payRate ?? 0,
            emp.payFrequency || defaultPayFreq,
            emp.w4FilingStatus || 'SINGLE',
            Boolean(emp.w4MultipleJobs),
            assertFiniteNumber(emp.w4DependentCredit || 0, 'employee.w4DependentCredit', { min: 0 }),
            assertFiniteNumber(emp.w4OtherIncome || 0, 'employee.w4OtherIncome', { min: 0 }),
            assertFiniteNumber(emp.w4Deductions || 0, 'employee.w4Deductions', { min: 0 }),
            assertFiniteNumber(emp.w4ExtraWithholding || 0, 'employee.w4ExtraWithholding', { min: 0 }),
            emp.workState || null,
            emp.stateW4FilingStatus || null,
            Math.trunc(assertFiniteNumber(emp.stateAllowances || 0, 'employee.stateAllowances', { min: 0, max: 99 })),
            locCode,
            locName,
            locRate,
            flatAnn,
            Boolean(flatExempt),
            emp.taxAttributes ? JSON.stringify(emp.taxAttributes) : null,
            emp.bankName || null,
            emp.accountType || 'CHECKING',
            emp.routingNumber || null,
            emp.accountNumber || null,
            emp.bankAccountMasked || null,
            emp.isActive ?? true,
          ]
        );
      }
    }

    // 4. Sync Mileage Logs (company-scoped)
    if (Array.isArray(data.mileageLogs)) {
      for (const m of data.mileageLogs) {
        if (!validEmployeeIds.has(m.employeeId)) {
          throw new CrossTenantError('Mileage log references an employee outside this company.');
        }
        await client.query(
          `INSERT INTO mileage_logs (
            id, company_id, employee_id, trip_date, origin_location, destination_location,
            business_purpose, start_odometer, end_odometer, calculated_miles,
            rate_applied, mileage_allowance, is_reimbursable_accountable_plan,
            status, linked_pay_stub_id, notes
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
          ON CONFLICT (id) DO UPDATE SET
            company_id = EXCLUDED.company_id,
            employee_id = EXCLUDED.employee_id,
            trip_date = EXCLUDED.trip_date,
            origin_location = EXCLUDED.origin_location,
            destination_location = EXCLUDED.destination_location,
            business_purpose = EXCLUDED.business_purpose,
            start_odometer = EXCLUDED.start_odometer,
            end_odometer = EXCLUDED.end_odometer,
            calculated_miles = EXCLUDED.calculated_miles,
            rate_applied = EXCLUDED.rate_applied,
            mileage_allowance = EXCLUDED.mileage_allowance,
            is_reimbursable_accountable_plan = EXCLUDED.is_reimbursable_accountable_plan,
            status = EXCLUDED.status,
            linked_pay_stub_id = EXCLUDED.linked_pay_stub_id,
            notes = EXCLUDED.notes`,
          [
            m.id,
            fallbackCompId,
            m.employeeId,
            m.tripDate,
            m.originLocation,
            m.destinationLocation,
            m.businessPurpose,
            assertFiniteNumber(m.startOdometer, 'mileage.startOdometer', { min: 0 }),
            assertFiniteNumber(m.endOdometer, 'mileage.endOdometer', { min: 0 }),
            assertFiniteNumber(m.calculatedMiles, 'mileage.calculatedMiles', { min: 0 }),
            assertFiniteNumber(m.rateApplied, 'mileage.rateApplied', { min: 0, max: 10 }),
            assertFiniteNumber(m.mileageAllowance, 'mileage.mileageAllowance', { min: 0 }),
            m.isReimbursableAccountablePlan ?? true,
            m.status,
            m.linkedPayStubId || null,
            m.notes || null,
          ]
        );
      }
    }

    // 5. Sync Travel Expenses (company-scoped)
    if (Array.isArray(data.travelExpenses)) {
      for (const t of data.travelExpenses) {
        if (!validEmployeeIds.has(t.employeeId)) {
          throw new CrossTenantError('Travel expense references an employee outside this company.');
        }
        await client.query(
          `INSERT INTO travel_expenses (
            id, company_id, employee_id, mileage_log_id, expense_date, category,
            description, amount, payment_source, receipt_note, receipt_url,
            is_reimbursable, status, linked_pay_stub_id
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
          ON CONFLICT (id) DO UPDATE SET
            company_id = EXCLUDED.company_id,
            employee_id = EXCLUDED.employee_id,
            mileage_log_id = EXCLUDED.mileage_log_id,
            expense_date = EXCLUDED.expense_date,
            category = EXCLUDED.category,
            description = EXCLUDED.description,
            amount = EXCLUDED.amount,
            payment_source = EXCLUDED.payment_source,
            receipt_note = EXCLUDED.receipt_note,
            receipt_url = EXCLUDED.receipt_url,
            is_reimbursable = EXCLUDED.is_reimbursable,
            status = EXCLUDED.status,
            linked_pay_stub_id = EXCLUDED.linked_pay_stub_id`,
          [
            t.id,
            fallbackCompId,
            t.employeeId,
            t.mileageLogId || null,
            t.expenseDate,
            t.category,
            t.description,
            assertFiniteNumber(t.amount, 'travelExpense.amount', { min: 0 }),
            t.paymentSource,
            t.receiptNote || null,
            t.receiptUrl || null,
            t.isReimbursable ?? true,
            t.status,
            t.linkedPayStubId || null,
          ]
        );
      }
    }

    // 6. Sync Payroll Runs (company-scoped)
    const validRunIds = new Set<string>(runIdsInPayload);
    if (Array.isArray(data.payrollRuns)) {
      // Upsert in place so liabilities, ACH batches, and pay stubs stay linked.
      for (const r of data.payrollRuns) {
        await client.query(
          `INSERT INTO payroll_runs (
            id, company_id, period_start, period_end, pay_date, status,
            total_gross, total_employee_taxes, total_reimbursements,
            total_net_pay, total_employer_taxes, total_company_cost, stubs_count
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
          ON CONFLICT (id) DO UPDATE SET
            company_id = EXCLUDED.company_id,
            period_start = EXCLUDED.period_start,
            period_end = EXCLUDED.period_end,
            pay_date = EXCLUDED.pay_date,
            status = EXCLUDED.status,
            total_gross = EXCLUDED.total_gross,
            total_employee_taxes = EXCLUDED.total_employee_taxes,
            total_reimbursements = EXCLUDED.total_reimbursements,
            total_net_pay = EXCLUDED.total_net_pay,
            total_employer_taxes = EXCLUDED.total_employer_taxes,
            total_company_cost = EXCLUDED.total_company_cost,
            stubs_count = EXCLUDED.stubs_count`,
          [
            r.id,
            fallbackCompId,
            r.periodStart,
            r.periodEnd,
            r.payDate,
            r.status,
            assertFiniteNumber(r.totalGross, 'payrollRun.totalGross', { min: 0 }),
            assertFiniteNumber(r.totalEmployeeTaxes, 'payrollRun.totalEmployeeTaxes', { min: 0 }),
            assertFiniteNumber(r.totalReimbursements, 'payrollRun.totalReimbursements', { min: 0 }),
            assertFiniteNumber(r.totalNetPay, 'payrollRun.totalNetPay', { min: 0 }),
            assertFiniteNumber(r.totalEmployerTaxes, 'payrollRun.totalEmployerTaxes', { min: 0 }),
            assertFiniteNumber(r.totalCompanyCost, 'payrollRun.totalCompanyCost', { min: 0 }),
            Math.trunc(assertFiniteNumber(r.stubsCount, 'payrollRun.stubsCount', { min: 0 })),
          ]
        );
      }
    }

    // 7. Sync Pay Stubs (company-scoped via payroll_runs)
    if (Array.isArray(data.payStubs)) {
      // Include existing runs so pay stubs that reference runs not in the payload stay valid.
      const existingRuns = await client.query('SELECT id FROM payroll_runs WHERE company_id = $1', [fallbackCompId]);
      for (const r of existingRuns.rows) validRunIds.add(r.id);
      for (const s of data.payStubs) {
        if (!validRunIds.has(s.payrollRunId)) {
          throw new CrossTenantError('Pay stub references a payroll run outside this company.');
        }
        if (!validEmployeeIds.has(s.employeeId)) {
          throw new CrossTenantError('Pay stub references an employee outside this company.');
        }
        const stateCode = s.stateCode || 'PA';
        const localityCode = s.localityCode || s.paPsdCode || null;
        const localityName = s.localityName || s.paPsdName || null;
        const stateInc = assertFiniteNumber(s.stateIncomeTax ?? s.paStateTax ?? 0, 'payStub.stateIncomeTax', { min: 0 });
        const localInc = assertFiniteNumber(s.localIncomeTax ?? s.paLocalEit ?? 0, 'payStub.localIncomeTax', { min: 0 });
        const localFlat = assertFiniteNumber(s.localFlatTax ?? s.paLst ?? 0, 'payStub.localFlatTax', { min: 0 });
        const employerSuta = assertFiniteNumber(s.employerStateUnemployment ?? s.employerPaUc ?? 0, 'payStub.employerStateUnemployment', { min: 0 });
        const employeePaUc = assertFiniteNumber(s.employeePaUc ?? 0, 'payStub.employeePaUc', { min: 0 });
        const serializedBreakdown = s.taxBreakdown
          ? JSON.stringify({ ...s.taxBreakdown, ...(s.isPaUcExempt !== undefined ? { isPaUcExempt: s.isPaUcExempt } : {}) })
          : (s.isPaUcExempt !== undefined ? JSON.stringify({ isPaUcExempt: s.isPaUcExempt }) : null);

        await client.query(
          `INSERT INTO pay_stubs (
            id, payroll_run_id, employee_id, period_start, period_end, pay_date,
            hours_worked, overtime_hours, hourly_rate, gross_earnings,
            federal_income_tax, social_security_tax, medicare_tax,
            state_code, locality_code, locality_name, state_income_tax,
            local_income_tax, local_flat_tax, total_employee_taxes, mileage_reimbursement,
            travel_expenses_reimbursement, total_reimbursements, net_pay,
            employer_social_security, employer_medicare, employee_pa_uc, employer_state_unemployment,
            tax_breakdown, total_employer_taxes, total_company_cost, disbursement_method,
            disbursement_status, ach_trace_ref
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34)
          ON CONFLICT (id) DO UPDATE SET
            payroll_run_id = EXCLUDED.payroll_run_id,
            employee_id = EXCLUDED.employee_id,
            period_start = EXCLUDED.period_start,
            period_end = EXCLUDED.period_end,
            pay_date = EXCLUDED.pay_date,
            hours_worked = EXCLUDED.hours_worked,
            overtime_hours = EXCLUDED.overtime_hours,
            hourly_rate = EXCLUDED.hourly_rate,
            gross_earnings = EXCLUDED.gross_earnings,
            federal_income_tax = EXCLUDED.federal_income_tax,
            social_security_tax = EXCLUDED.social_security_tax,
            medicare_tax = EXCLUDED.medicare_tax,
            state_code = EXCLUDED.state_code,
            locality_code = EXCLUDED.locality_code,
            locality_name = EXCLUDED.locality_name,
            state_income_tax = EXCLUDED.state_income_tax,
            local_income_tax = EXCLUDED.local_income_tax,
            local_flat_tax = EXCLUDED.local_flat_tax,
            total_employee_taxes = EXCLUDED.total_employee_taxes,
            mileage_reimbursement = EXCLUDED.mileage_reimbursement,
            travel_expenses_reimbursement = EXCLUDED.travel_expenses_reimbursement,
            total_reimbursements = EXCLUDED.total_reimbursements,
            net_pay = EXCLUDED.net_pay,
            employer_social_security = EXCLUDED.employer_social_security,
            employer_medicare = EXCLUDED.employer_medicare,
            employee_pa_uc = EXCLUDED.employee_pa_uc,
            employer_state_unemployment = EXCLUDED.employer_state_unemployment,
            tax_breakdown = EXCLUDED.tax_breakdown,
            total_employer_taxes = EXCLUDED.total_employer_taxes,
            total_company_cost = EXCLUDED.total_company_cost,
            disbursement_method = EXCLUDED.disbursement_method,
            disbursement_status = EXCLUDED.disbursement_status,
            ach_trace_ref = EXCLUDED.ach_trace_ref`,
          [
            s.id,
            s.payrollRunId,
            s.employeeId,
            s.periodStart,
            s.periodEnd,
            s.payDate,
            assertFiniteNumber(s.hoursWorked, 'payStub.hoursWorked', { min: 0 }),
            assertFiniteNumber(s.overtimeHours, 'payStub.overtimeHours', { min: 0 }),
            assertFiniteNumber(s.hourlyRate, 'payStub.hourlyRate', { min: 0 }),
            assertFiniteNumber(s.grossEarnings, 'payStub.grossEarnings', { min: 0 }),
            assertFiniteNumber(s.federalIncomeTax, 'payStub.federalIncomeTax', { min: 0 }),
            assertFiniteNumber(s.socialSecurityTax, 'payStub.socialSecurityTax', { min: 0 }),
            assertFiniteNumber(s.medicareTax, 'payStub.medicareTax', { min: 0 }),
            stateCode,
            localityCode,
            localityName,
            stateInc,
            localInc,
            localFlat,
            assertFiniteNumber(s.totalEmployeeTaxes, 'payStub.totalEmployeeTaxes', { min: 0 }),
            assertFiniteNumber(s.mileageReimbursement, 'payStub.mileageReimbursement', { min: 0 }),
            assertFiniteNumber(s.travelExpensesReimbursement, 'payStub.travelExpensesReimbursement', { min: 0 }),
            assertFiniteNumber(s.totalReimbursements, 'payStub.totalReimbursements', { min: 0 }),
            assertFiniteNumber(s.netPay, 'payStub.netPay', { min: 0 }),
            assertFiniteNumber(s.employerSocialSecurity, 'payStub.employerSocialSecurity', { min: 0 }),
            assertFiniteNumber(s.employerMedicare, 'payStub.employerMedicare', { min: 0 }),
            employeePaUc,
            employerSuta,
            serializedBreakdown,
            assertFiniteNumber(s.totalEmployerTaxes, 'payStub.totalEmployerTaxes', { min: 0 }),
            assertFiniteNumber(s.totalCompanyCost, 'payStub.totalCompanyCost', { min: 0 }),
            s.disbursementMethod || 'ACH',
            s.disbursementStatus,
            s.achTraceRef || (s as any).zelleConfirmationRef || null,
          ]
        );
      }
    }

    // 8. Sync Compliance Tasks (company-scoped)
    if (Array.isArray(data.complianceTasks)) {
      for (const c of data.complianceTasks) {
        await client.query(
          `INSERT INTO compliance_tasks (
            id, company_id, jurisdiction, form_identifier, title, tax_period_label,
            due_date, filing_method, portal_url, status, amount_due,
            box_values, confirmation_number, filed_date, notes
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
          ON CONFLICT (id) DO UPDATE SET
            company_id = EXCLUDED.company_id,
            jurisdiction = EXCLUDED.jurisdiction,
            form_identifier = EXCLUDED.form_identifier,
            title = EXCLUDED.title,
            tax_period_label = EXCLUDED.tax_period_label,
            due_date = EXCLUDED.due_date,
            filing_method = EXCLUDED.filing_method,
            portal_url = EXCLUDED.portal_url,
            status = EXCLUDED.status,
            amount_due = EXCLUDED.amount_due,
            box_values = EXCLUDED.box_values,
            confirmation_number = EXCLUDED.confirmation_number,
            filed_date = EXCLUDED.filed_date,
            notes = EXCLUDED.notes`,
          [
            c.id,
            fallbackCompId,
            c.jurisdiction,
            c.formIdentifier,
            c.title,
            c.taxPeriodLabel,
            c.dueDate,
            c.filingMethod || null,
            c.portalUrl || null,
            c.status || 'PENDING',
            assertFiniteNumber(c.amountDue ?? 0, 'complianceTask.amountDue', { min: 0 }),
            JSON.stringify(c.boxValues || {}),
            c.confirmationNumber || null,
            c.filedDate || null,
            c.notes || null,
          ]
        );
      }
    }

    // 9. Sync General Expenses (company-scoped)
    if (Array.isArray(data.generalExpenses)) {
      for (const g of data.generalExpenses) {
        await client.query(
          `INSERT INTO general_expenses (
            id, company_id, expense_date, category, payee, description, amount,
            schedule_c_line, is_tax_deductible, notes
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
          ON CONFLICT (id) DO UPDATE SET
            company_id = EXCLUDED.company_id,
            expense_date = EXCLUDED.expense_date,
            category = EXCLUDED.category,
            payee = EXCLUDED.payee,
            description = EXCLUDED.description,
            amount = EXCLUDED.amount,
            schedule_c_line = EXCLUDED.schedule_c_line,
            is_tax_deductible = EXCLUDED.is_tax_deductible,
            notes = EXCLUDED.notes`,
          [
            g.id,
            fallbackCompId,
            g.expenseDate,
            g.category,
            g.payee,
            g.description,
            assertFiniteNumber(g.amount, 'generalExpense.amount', { min: 0 }),
            g.scheduleCLine || null,
            g.isTaxDeductible ?? true,
            g.notes || null,
          ]
        );
      }
    }

    // 10. Sync Timesheets (company-scoped via employees)
    if (Array.isArray(data.timesheets)) {
      try {
        await client.query('SAVEPOINT save_timesheets');
        for (const t of data.timesheets) {
          if (!validEmployeeIds.has(t.employeeId)) {
            throw new CrossTenantError('Timesheet references an employee outside this company.');
          }
          await client.query(
            `INSERT INTO timesheets (
              id, employee_id, work_date, start_time, end_time, unpaid_break_minutes,
              regular_hours, overtime_hours, notes, status, linked_pay_stub_id
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            ON CONFLICT (id) DO UPDATE SET
              employee_id = EXCLUDED.employee_id,
              work_date = EXCLUDED.work_date,
              start_time = EXCLUDED.start_time,
              end_time = EXCLUDED.end_time,
              unpaid_break_minutes = EXCLUDED.unpaid_break_minutes,
              regular_hours = EXCLUDED.regular_hours,
              overtime_hours = EXCLUDED.overtime_hours,
              notes = EXCLUDED.notes,
              status = EXCLUDED.status,
              linked_pay_stub_id = EXCLUDED.linked_pay_stub_id`,
            [
              t.id,
              t.employeeId,
              t.workDate,
              t.startTime,
              t.endTime,
              Math.trunc(assertFiniteNumber(t.unpaidBreakMinutes || 0, 'timesheet.unpaidBreakMinutes', { min: 0, max: 1440 })),
              assertFiniteNumber(t.regularHours, 'timesheet.regularHours', { min: 0, max: 24 }),
              assertFiniteNumber(t.overtimeHours, 'timesheet.overtimeHours', { min: 0, max: 24 }),
              t.notes || null,
              t.status || 'SUBMITTED',
              t.linkedPayStubId || null,
            ]
          );
        }
        await client.query('RELEASE SAVEPOINT save_timesheets');
      } catch (tsErr) {
        await client.query('ROLLBACK TO SAVEPOINT save_timesheets');
        if (tsErr instanceof CrossTenantError || tsErr instanceof ValidationError) throw tsErr;
        console.warn('[dataService] Could not sync timesheets table:', tsErr instanceof Error ? tsErr.message : 'unknown error');
      }
    }

    // 11. Sync Audit Logs (append-only, deeply scrubbed)
    if (Array.isArray(data.auditLogs)) {
      try {
        await client.query('SAVEPOINT save_audit_logs');
        for (const log of data.auditLogs) {
          const safeEntityId = log.entityId || log.newState?.id || log.previousState?.id || log.id || 'unknown';
          const safePrev = log.previousState ? sanitizeAuditPayloadDeep(log.previousState) : null;
          const safeNew = log.newState ? sanitizeAuditPayloadDeep(log.newState) : null;

          await client.query(
            `INSERT INTO audit_log_entries (
              id, "companyId", "entityType", "entityId", action, "actorId",
              "previousState", "newState", reason, timestamp
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            ON CONFLICT (id) DO NOTHING`,
            [
              log.id,
              fallbackCompId,
              log.entityType || 'General',
              safeEntityId,
              log.action || 'UPDATE',
              log.actorId || ownerEmail,
              safePrev ? JSON.stringify(safePrev) : null,
              safeNew ? JSON.stringify(safeNew) : null,
              log.reason || null,
              log.timestamp || new Date().toISOString(),
            ]
          );
        }
        await client.query('RELEASE SAVEPOINT save_audit_logs');
      } catch (auditErr) {
        await client.query('ROLLBACK TO SAVEPOINT save_audit_logs');
        console.warn('[dataService] Could not sync audit_log_entries table:', auditErr instanceof Error ? auditErr.message : 'unknown error');
      }
    }

    // 12. Sync Tax Years (strictly company-scoped)
    if (Array.isArray(data.taxYears)) {
      try {
        await client.query('SAVEPOINT save_tax_years');
        const seenTaxYears = new Set<string>();
        for (const ty of data.taxYears) {
          if (!ty || ty.year === undefined || ty.year === null) continue;
          const yearInt = Math.trunc(assertFiniteNumber(ty.year, 'taxYear.year', { min: 2000, max: 2100 }));
          const yearKey = `${fallbackCompId}:${yearInt}`;
          if (seenTaxYears.has(yearKey)) continue;
          seenTaxYears.add(yearKey);

          await client.query(
            `INSERT INTO tax_years (id, "companyId", year, status, "createdAt")
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT ("companyId", year) DO UPDATE SET
               status = EXCLUDED.status`,
            [
              ty.id || `ty_${fallbackCompId}_${yearInt}`,
              fallbackCompId,
              yearInt,
              ty.status || 'ACTIVE',
              ty.createdAt || new Date().toISOString(),
            ]
          );
        }
        await client.query('RELEASE SAVEPOINT save_tax_years');
      } catch (tyErr) {
        await client.query('ROLLBACK TO SAVEPOINT save_tax_years');
        if (tyErr instanceof ValidationError) throw tyErr;
        console.warn('[dataService] Could not sync tax_years table:', tyErr instanceof Error ? tyErr.message : 'unknown error');
      }
    }

    await client.query('COMMIT');
    return { success: true };
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    if (err instanceof CrossTenantError || err instanceof ValidationError) {
      return { success: false, error: err.message };
    }
    console.error('[dataService] Error saving data to PostgreSQL:', err instanceof Error ? err.message : 'unknown error');
    return { success: false, error: 'Failed to persist ledger data.' };
  } finally {
    client.release();
  }
}
