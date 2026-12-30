/**
 * Provider Payroll Audit Express Router.
 * Endpoints for parsing provider CSV registers, analyzing statutory tax variances,
 * and converting verified registers into historical ledger runs.
 */
import { Router, Response } from 'express';
import { requireAuth, requireOwner, type AuthenticatedRequest } from '../auth/middleware.js';
import { prisma } from '../prisma.js';
import {
  parseProviderPayrollCsv,
  generateProviderAuditReport,
  type ProviderPayrollRow,
  type ProviderAuditReport,
  type AuditComparisonResult,
  type Employee,
} from 'taxshield-ledger-core';
import {
  ClientError,
  fromCents,
  parseStrictDateOnly,
  sendSafeError,
  setNoStoreHeaders,
  toCents,
  validateCompanyAccess,
} from './routeUtils.js';

export const providerAuditRouter = Router();

const MAX_CSV_BYTES = 5 * 1024 * 1024;
const MAX_AUDIT_ROWS = 5000;

interface ValidatedStubAmounts {
  employeeId: string;
  periodStart: string;
  periodEnd: string;
  payDate: string;
  grossCents: number;
  fitCents: number;
  ssCents: number;
  medCents: number;
  sitCents: number;
  localCents: number;
  totalEmployeeTaxesCents: number;
  netPayCents: number;
  employerSsCents: number;
  employerMedCents: number;
  employerSutaCents: number;
  totalEmployerTaxesCents: number;
  totalCompanyCostCents: number;
}

function requireCents(value: unknown, field: string, index: number): number {
  const cents = toCents(value);
  if (cents === null) {
    throw new ClientError(400, `Row ${index + 1} has invalid or out-of-range amount for ${field}.`);
  }
  return cents;
}

function validateAndComputeStub(comp: AuditComparisonResult, index: number): ValidatedStubAmounts {
  if (!comp || typeof comp !== 'object' || !comp.providerRow) {
    throw new ClientError(400, `Row ${index + 1} is missing provider row data.`);
  }
  if (typeof comp.employeeId !== 'string' || !comp.employeeId.trim()) {
    throw new ClientError(400, `Row ${index + 1} is missing a valid employeeId.`);
  }

  const pStart = parseStrictDateOnly(comp.periodStart);
  const pEnd = parseStrictDateOnly(comp.periodEnd);
  const pDate = parseStrictDateOnly(comp.checkDate);
  if (!pStart || !pEnd || !pDate) {
    throw new ClientError(400, `Row ${index + 1} contains invalid dates. Expected YYYY-MM-DD.`);
  }
  if (pStart.iso > pEnd.iso) {
    throw new ClientError(400, `Row ${index + 1} has periodStart after periodEnd.`);
  }

  const calc = comp.taxShieldCalculated;
  const row = comp.providerRow;
  const grossCents = requireCents(calc?.grossEarnings ?? row.grossWages, 'grossEarnings', index);
  const fitCents = requireCents(calc?.fit ?? row.fitWithheld, 'federalIncomeTax', index);
  const ssCents = requireCents(calc?.ss ?? row.ficaSsWithheld, 'socialSecurityTax', index);
  const medCents = requireCents(calc?.med ?? row.ficaMedWithheld, 'medicareTax', index);
  const sitCents = requireCents(calc?.sit ?? row.stateWithheld, 'stateIncomeTax', index);
  const localCents = requireCents(calc?.eit ?? row.localWithheld ?? 0, 'localIncomeTax', index);
  const netPayCents = requireCents(calc?.netPay ?? row.netPay, 'netPay', index);
  const employerSutaCents = requireCents(calc?.suta ?? row.employerSuta ?? 0, 'employerStateUnemployment', index);

  const totalEmployeeTaxesCents = fitCents + ssCents + medCents + sitCents + localCents;
  if (totalEmployeeTaxesCents > grossCents) {
    throw new ClientError(400, `Row ${index + 1} total employee taxes exceed gross wages.`);
  }
  if (netPayCents > grossCents) {
    throw new ClientError(400, `Row ${index + 1} net pay exceeds gross wages.`);
  }

  const employerSsCents = ssCents;
  const employerMedCents = medCents;
  const totalEmployerTaxesCents = employerSsCents + employerMedCents + employerSutaCents;
  const totalCompanyCostCents = grossCents + totalEmployerTaxesCents;

  return {
    employeeId: comp.employeeId.trim(),
    periodStart: pStart.iso,
    periodEnd: pEnd.iso,
    payDate: pDate.iso,
    grossCents,
    fitCents,
    ssCents,
    medCents,
    sitCents,
    localCents,
    totalEmployeeTaxesCents,
    netPayCents,
    employerSsCents,
    employerMedCents,
    employerSutaCents,
    totalEmployerTaxesCents,
    totalCompanyCostCents,
  };
}

function validateProviderRow(row: ProviderPayrollRow, index: number): void {
  if (!row || typeof row !== 'object') {
    throw new ClientError(400, `Row ${index + 1} is invalid.`);
  }
  requireCents(row.grossWages, 'grossWages', index);
  requireCents(row.fitWithheld, 'fitWithheld', index);
  requireCents(row.ficaSsWithheld, 'ficaSsWithheld', index);
  requireCents(row.ficaMedWithheld, 'ficaMedWithheld', index);
  requireCents(row.stateWithheld, 'stateWithheld', index);
  requireCents(row.localWithheld ?? 0, 'localWithheld', index);
  requireCents(row.netPay, 'netPay', index);
  if (row.employerSuta !== undefined) {
    requireCents(row.employerSuta, 'employerSuta', index);
  }
  if (!parseStrictDateOnly(row.periodStart) || !parseStrictDateOnly(row.periodEnd) || !parseStrictDateOnly(row.checkDate)) {
    throw new ClientError(400, `Row ${index + 1} contains invalid dates. Expected YYYY-MM-DD.`);
  }
}

providerAuditRouter.post(
  '/companies/:id/provider-audit/parse',
  requireAuth,
  requireOwner,
  async (req: AuthenticatedRequest, res: Response) => {
    setNoStoreHeaders(res);
    const companyId = req.params.id;
    if (!validateCompanyAccess(req, res, companyId)) return;
    try {
      const { csvContent } = req.body ?? {};
      if (!csvContent || typeof csvContent !== 'string' || Buffer.byteLength(csvContent, 'utf8') > MAX_CSV_BYTES) {
        return res.status(400).json({ success: false, error: 'Missing, invalid, or oversized csvContent parameter.' });
      }
      const parsed = parseProviderPayrollCsv(csvContent);
      return res.json({ success: true, ...parsed, rowCount: parsed.rows.length });
    } catch (err: unknown) {
      return sendSafeError(res, err, 500, 'Failed to parse provider payroll CSV.', 'providerAudit.parse');
    }
  }
);

providerAuditRouter.post(
  '/companies/:id/provider-audit/analyze',
  requireAuth,
  requireOwner,
  async (req: AuthenticatedRequest, res: Response) => {
    setNoStoreHeaders(res);
    const companyId = req.params.id;
    if (!validateCompanyAccess(req, res, companyId)) return;
    try {
      let rows: ProviderPayrollRow[] = req.body?.rows;
      let provider = typeof req.body?.provider === 'string' ? req.body.provider.slice(0, 64) : 'GENERIC';
      if (!rows && req.body?.csvContent) {
        if (typeof req.body.csvContent !== 'string' || Buffer.byteLength(req.body.csvContent, 'utf8') > MAX_CSV_BYTES) {
          return res.status(400).json({ success: false, error: 'Invalid or oversized csvContent parameter.' });
        }
        const parsed = parseProviderPayrollCsv(req.body.csvContent);
        rows = parsed.rows;
        provider = parsed.provider;
      }
      if (!rows || !Array.isArray(rows) || rows.length === 0 || rows.length > MAX_AUDIT_ROWS) {
        return res.status(400).json({ success: false, error: `Provide between 1 and ${MAX_AUDIT_ROWS} payroll rows to analyze.` });
      }
      rows.forEach((row, idx) => validateProviderRow(row, idx));

      const employees = (await prisma.employee.findMany({ where: { companyId } })) as unknown as Employee[];
      const settings = (await prisma.companyTaxSetting.findMany({
        where: { companyId },
        include: { rateHistories: true },
      })) as any[];
      const report = generateProviderAuditReport(companyId, rows, employees, settings, provider as any);
      return res.json({ success: true, report });
    } catch (err: unknown) {
      return sendSafeError(res, err, 500, 'Failed to analyze provider payroll report.', 'providerAudit.analyze');
    }
  }
);

async function createHistoricalPayStub(tx: any, runId: string, stub: ValidatedStubAmounts) {
  return tx.payStub.create({
    data: {
      payrollRunId: runId,
      employeeId: stub.employeeId,
      periodStart: stub.periodStart,
      periodEnd: stub.periodEnd,
      payDate: stub.payDate,
      hoursWorked: 0,
      overtimeHours: 0,
      hourlyRate: 0,
      grossEarnings: fromCents(stub.grossCents),
      federalIncomeTax: fromCents(stub.fitCents),
      socialSecurityTax: fromCents(stub.ssCents),
      medicareTax: fromCents(stub.medCents),
      stateIncomeTax: fromCents(stub.sitCents),
      localIncomeTax: fromCents(stub.localCents),
      totalEmployeeTaxes: fromCents(stub.totalEmployeeTaxesCents),
      mileageReimbursement: 0,
      travelExpensesReimbursement: 0,
      totalReimbursements: 0,
      netPay: fromCents(stub.netPayCents),
      employerSocialSecurity: fromCents(stub.employerSsCents),
      employerMedicare: fromCents(stub.employerMedCents),
      employerStateUnemployment: fromCents(stub.employerSutaCents),
      totalEmployerTaxes: fromCents(stub.totalEmployerTaxesCents),
      totalCompanyCost: fromCents(stub.totalCompanyCostCents),
      disbursementMethod: 'MANUAL',
      disbursementStatus: 'PENDING',
    },
  });
}

providerAuditRouter.post(
  '/companies/:id/provider-audit/convert-to-runs',
  requireAuth,
  requireOwner,
  async (req: AuthenticatedRequest, res: Response) => {
    setNoStoreHeaders(res);
    const companyId = req.params.id;
    if (!validateCompanyAccess(req, res, companyId)) return;
    const actorId = req.user?.id || 'unknown_owner';
    try {
      const report: ProviderAuditReport = req.body?.report;
      if (
        !report ||
        !Array.isArray(report.comparisons) ||
        report.comparisons.length === 0 ||
        report.comparisons.length > MAX_AUDIT_ROWS
      ) {
        return res.status(400).json({ success: false, error: 'Valid ProviderAuditReport required.' });
      }

      const stubs = report.comparisons.map((comp, idx) => validateAndComputeStub(comp, idx));
      const periodStartParsed = parseStrictDateOnly(req.body?.periodStart ?? stubs[0].periodStart);
      const periodEndParsed = parseStrictDateOnly(req.body?.periodEnd ?? stubs[0].periodEnd);
      const payDateParsed = parseStrictDateOnly(req.body?.payDate ?? stubs[0].payDate);

      if (!periodStartParsed || !periodEndParsed || !payDateParsed) {
        return res.status(400).json({ success: false, error: 'Invalid run dates. Expected YYYY-MM-DD.' });
      }
      if (periodStartParsed.iso > periodEndParsed.iso) {
        return res.status(400).json({ success: false, error: 'periodStart cannot be after periodEnd.' });
      }

      // Recompute all run-level totals server-side in integer cents; never trust client summary totals.
      const totalGrossCents = stubs.reduce((s, st) => s + st.grossCents, 0);
      const totalEmployeeTaxesCents = stubs.reduce((s, st) => s + st.totalEmployeeTaxesCents, 0);
      const totalNetPayCents = stubs.reduce((s, st) => s + st.netPayCents, 0);
      const totalEmployerTaxesCents = stubs.reduce((s, st) => s + st.totalEmployerTaxesCents, 0);
      const totalCompanyCostCents = stubs.reduce((s, st) => s + st.totalCompanyCostCents, 0);

      const requestedEmployeeIds = Array.from(new Set(stubs.map((st) => st.employeeId)));
      const providerName = typeof report.provider === 'string' ? report.provider.slice(0, 64) : 'GENERIC';

      const run = await prisma.$transaction(async (tx) => {
        const ownedEmployees = await tx.employee.findMany({
          where: { companyId, id: { in: requestedEmployeeIds } },
          select: { id: true },
        });
        if (ownedEmployees.length !== requestedEmployeeIds.length) {
          throw new ClientError(403, 'One or more employees do not belong to this company.');
        }

        // Imported audit runs start in DRAFT until verified and locked by owner action.
        const createdRun = await tx.payrollRun.create({
          data: {
            companyId,
            periodStart: periodStartParsed.iso,
            periodEnd: periodEndParsed.iso,
            payDate: payDateParsed.iso,
            status: 'DRAFT',
            totalGross: fromCents(totalGrossCents),
            totalEmployeeTaxes: fromCents(totalEmployeeTaxesCents),
            totalReimbursements: 0,
            totalNetPay: fromCents(totalNetPayCents),
            totalEmployerTaxes: fromCents(totalEmployerTaxesCents),
            totalCompanyCost: fromCents(totalCompanyCostCents),
            stubsCount: stubs.length,
          },
        });
        for (const stub of stubs) {
          await createHistoricalPayStub(tx, createdRun.id, stub);
        }
        await tx.auditLogEntry.create({
          data: {
            companyId,
            entityType: 'PayrollRun',
            entityId: createdRun.id,
            action: 'PROVIDER_AUDIT_IMPORT',
            actorId,
            newState: {
              provider: providerName,
              status: 'DRAFT',
              stubsCount: stubs.length,
              totalGross: fromCents(totalGrossCents),
              totalEmployeeTaxes: fromCents(totalEmployeeTaxesCents),
              totalEmployerTaxes: fromCents(totalEmployerTaxesCents),
              totalNetPay: fromCents(totalNetPayCents),
            },
            reason: `Imported historical payroll run (DRAFT) from ${providerName} register pending verification.`,
          },
        });
        return createdRun;
      });

      return res.json({
        success: true,
        payrollRunId: run.id,
        status: run.status,
        stubsCreated: stubs.length,
        totals: {
          totalGross: fromCents(totalGrossCents),
          totalEmployeeTaxes: fromCents(totalEmployeeTaxesCents),
          totalEmployerTaxes: fromCents(totalEmployerTaxesCents),
          totalNetPay: fromCents(totalNetPayCents),
          totalCompanyCost: fromCents(totalCompanyCostCents),
        },
      });
    } catch (err: unknown) {
      return sendSafeError(res, err, 500, 'Failed to convert provider audit report to payroll run.', 'providerAudit.convert');
    }
  }
);
