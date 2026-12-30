/**
 * Payroll Tax Liability API Routes.
 * Exposes endpoints to query, generate, and record settlement of discrete tax liabilities.
 */

import { Router, Response } from 'express';
import { requireAuth, requireOwner, type AuthenticatedRequest } from '../auth/middleware.js';
import { prisma } from '../prisma.js';
import {
  decomposePayStubsToLiabilities,
  buildFederal941Bundle,
  buildStateRemittanceSummaries,
  parseDateParts,
  PayStub,
  PayrollTaxLiability,
} from 'taxshield-ledger-core';
import {
  ClientError,
  formatUtcDateOnly,
  fromCents,
  parseStrictDateOnly,
  sendSafeError,
  setNoStoreHeaders,
  toCents,
  validateCompanyAccess,
} from './routeUtils.js';

export const payrollLiabilityRouter = Router();

const MAX_BUNDLE_SIZE = 500;
const MAX_CONFIRMATION_LENGTH = 128;
const MAX_NOTES_LENGTH = 1000;

/**
 * Validates optional settlement date (strict YYYY-MM-DD) or defaults to current UTC date.
 */
function parseSettlementDate(paidAt: unknown): Date {
  if (paidAt === undefined || paidAt === null || paidAt === '') {
    return new Date();
  }
  const parsed = parseStrictDateOnly(paidAt);
  if (!parsed) {
    throw new ClientError(400, 'Invalid paidAt date. Expected YYYY-MM-DD.');
  }
  return parsed.utcDate;
}

/**
 * Validates confirmation number and optional notes fields.
 */
function validateSettlementMeta(
  confirmationNumber: unknown,
  notes: unknown
): { confirmation: string; cleanNotes?: string } {
  if (typeof confirmationNumber !== 'string') {
    throw new ClientError(400, 'Confirmation number is required to settle liability.');
  }
  const confirmation = confirmationNumber.trim();
  if (!confirmation || confirmation.length > MAX_CONFIRMATION_LENGTH) {
    throw new ClientError(400, `Confirmation number must be between 1 and ${MAX_CONFIRMATION_LENGTH} characters.`);
  }
  if (notes !== undefined && notes !== null) {
    if (typeof notes !== 'string' || notes.length > MAX_NOTES_LENGTH) {
      throw new ClientError(400, `Notes must be a string up to ${MAX_NOTES_LENGTH} characters.`);
    }
    return { confirmation, cleanNotes: notes.trim() };
  }
  return { confirmation };
}

/**
 * Maps database liability records into API presentation objects.
 */
function mapDbLiability(l: any): PayrollTaxLiability {
  return {
    id: l.id,
    companyId: l.companyId,
    payrollRunId: l.payrollRunId,
    taxYearId: l.taxYearId,
    jurisdictionId: l.jurisdictionId,
    agencyCode: l.agencyCode,
    taxType: l.taxType,
    amount: Number(l.amount),
    liabilityPeriodEnd: formatUtcDateOnly(l.liabilityPeriodEnd),
    statutoryDueDate: formatUtcDateOnly(l.statutoryDueDate),
    status: l.status,
    confirmationNumber: l.confirmationNumber,
    paidAt: l.paidAt ? l.paidAt.toISOString() : null,
    notes: l.notes,
  };
}

/**
 * Finds matching tax year by payroll run pay date.
 */
async function resolveTaxYearId(companyId: string, payDate: string): Promise<string | null> {
  const { year } = parseDateParts(payDate);
  if (!Number.isInteger(year) || year < 1900 || year > 2100) {
    throw new ClientError(400, 'Payroll run has an invalid pay date.');
  }
  const matched = await prisma.taxYear.findFirst({ where: { companyId, year } });
  if (matched) return matched.id;
  const active = await prisma.taxYear.findFirst({ where: { companyId, status: 'ACTIVE' } });
  return active?.id || (await prisma.taxYear.findFirst({ where: { companyId } }))?.id || null;
}

/**
 * Saves generated liabilities without overwriting already settled items.
 */
async function persistGeneratedLiabilities(
  companyId: string,
  runId: string,
  taxYearId: string,
  actorId: string,
  items: PayrollTaxLiability[]
) {
  let totalCents = 0;

  return prisma.$transaction(async (tx) => {
    for (const item of items) {
      const amountCents = toCents(item.amount);
      if (amountCents === null) {
        throw new ClientError(400, 'Computed tax liability contains an invalid amount.');
      }
      const dueParsed = parseStrictDateOnly(item.statutoryDueDate);
      const periodParsed = parseStrictDateOnly(item.liabilityPeriodEnd);
      if (!dueParsed || !periodParsed) {
        throw new ClientError(400, 'Computed tax liability contains an invalid date.');
      }
      const existing = await tx.payrollTaxLiability.findUnique({ where: { id: item.id } });
      if (existing && existing.status === 'SETTLED') continue;

      totalCents += amountCents;

      await tx.payrollTaxLiability.upsert({
        where: { id: item.id },
        update: {
          amount: fromCents(amountCents),
          statutoryDueDate: dueParsed.utcDate,
          liabilityPeriodEnd: periodParsed.utcDate,
        },
        create: {
          id: item.id,
          companyId,
          payrollRunId: runId,
          taxYearId,
          agencyCode: item.agencyCode,
          taxType: item.taxType,
          amount: fromCents(amountCents),
          liabilityPeriodEnd: periodParsed.utcDate,
          statutoryDueDate: dueParsed.utcDate,
          status: 'UNPAID',
        },
      });
    }

    await tx.auditLogEntry.create({
      data: {
        companyId,
        entityType: 'PAYROLL_TAX_LIABILITIES',
        entityId: runId,
        action: 'GENERATE_LIABILITIES',
        actorId,
        newState: { runId, count: items.length, total: fromCents(totalCents) },
        reason: `Generated ${items.length} discrete tax liabilities for payroll run ${runId}`,
      },
    });
  });
}

/**
 * GET /companies/:id/payroll-runs/:runId/liabilities
 * Owner-only endpoint returning discrete liabilities and payment bundles.
 */
payrollLiabilityRouter.get(
  '/companies/:id/payroll-runs/:runId/liabilities',
  requireAuth,
  requireOwner,
  async (req: AuthenticatedRequest, res: Response) => {
    setNoStoreHeaders(res);
    const { id: companyId, runId } = req.params;
    if (!validateCompanyAccess(req, res, companyId)) return;

    try {
      const company = await prisma.company.findUnique({ where: { id: companyId } });
      if (!company) return res.status(404).json({ success: false, error: 'Company not found' });

      const payrollRun = await prisma.payrollRun.findFirst({
        where: { id: runId, companyId },
        include: { payStubs: true, taxLiabilities: { include: { allocations: true } } },
      });
      if (!payrollRun) return res.status(404).json({ success: false, error: 'Payroll run not found' });

      let liabilities: PayrollTaxLiability[] = (payrollRun.taxLiabilities || []).map(mapDbLiability);

      // Auto-decompose and persist if not yet stored
      if (liabilities.length === 0 && payrollRun.payStubs.length > 0) {
        const taxYearId = await resolveTaxYearId(companyId, payrollRun.payDate);
        liabilities = decomposePayStubsToLiabilities({
          companyId,
          payrollRunId: runId,
          taxYearId: taxYearId || undefined,
          payDate: payrollRun.payDate,
          periodEnd: payrollRun.periodEnd,
          companyState: company.state,
          payStubs: payrollRun.payStubs as unknown as PayStub[],
        });
        if (taxYearId) {
          const actorId = req.user?.id || 'system';
          await persistGeneratedLiabilities(companyId, runId, taxYearId, actorId, liabilities);
        }
      }

      const federalBundle = buildFederal941Bundle(liabilities, company.ein, payrollRun.periodEnd);
      const stateRemittances = buildStateRemittanceSummaries(liabilities, { stateTaxId: company.stateTaxId });

      return res.json({ success: true, liabilities, federalBundle, stateRemittances });
    } catch (err: unknown) {
      return sendSafeError(res, err, 500, 'Failed to load payroll tax liabilities.', 'liabilities.list');
    }
  }
);

/**
 * POST /companies/:id/payroll-runs/:runId/generate-liabilities
 * Explicitly triggers liability decomposition and persistence.
 */
payrollLiabilityRouter.post(
  '/companies/:id/payroll-runs/:runId/generate-liabilities',
  requireAuth,
  requireOwner,
  async (req: AuthenticatedRequest, res: Response) => {
    setNoStoreHeaders(res);
    const { id: companyId, runId } = req.params;
    if (!validateCompanyAccess(req, res, companyId)) return;

    try {
      const company = await prisma.company.findUnique({ where: { id: companyId } });
      if (!company) return res.status(404).json({ success: false, error: 'Company not found' });

      const payrollRun = await prisma.payrollRun.findFirst({
        where: { id: runId, companyId },
        include: { payStubs: true },
      });
      if (!payrollRun) return res.status(404).json({ success: false, error: 'Payroll run not found' });

      const taxYearId = await resolveTaxYearId(companyId, payrollRun.payDate);
      if (!taxYearId) return res.status(400).json({ success: false, error: 'No matching TaxYear configured' });

      const generated = decomposePayStubsToLiabilities({
        companyId,
        payrollRunId: runId,
        taxYearId,
        payDate: payrollRun.payDate,
        periodEnd: payrollRun.periodEnd,
        companyState: company.state,
        payStubs: payrollRun.payStubs as unknown as PayStub[],
      });

      const actorId = req.user?.id || 'system';
      await persistGeneratedLiabilities(companyId, runId, taxYearId, actorId, generated);

      return res.json({ success: true, count: generated.length, liabilities: generated });
    } catch (err: unknown) {
      return sendSafeError(res, err, 500, 'Failed to generate payroll tax liabilities.', 'liabilities.generate');
    }
  }
);

/**
 * POST /companies/:id/tax-liabilities/:liabilityId/settle
 * Settles a single liability and creates payment allocation record.
 */
payrollLiabilityRouter.post(
  '/companies/:id/tax-liabilities/:liabilityId/settle',
  requireAuth,
  requireOwner,
  async (req: AuthenticatedRequest, res: Response) => {
    setNoStoreHeaders(res);
    const { id: companyId, liabilityId } = req.params;
    if (!validateCompanyAccess(req, res, companyId)) return;

    const { confirmationNumber, paidAt, notes } = req.body ?? {};

    try {
      const { confirmation, cleanNotes } = validateSettlementMeta(confirmationNumber, notes);
      const settlementDate = parseSettlementDate(paidAt);
      const actorId = req.user?.id || 'system';

      const updated = await prisma.$transaction(async (tx) => {
        const item = await tx.payrollTaxLiability.findFirst({ where: { id: liabilityId, companyId } });
        if (!item) throw new ClientError(404, 'Liability not found');
        if (item.status === 'SETTLED') throw new ClientError(400, 'Liability is already settled.');

        const claimed = await tx.payrollTaxLiability.updateMany({
          where: { id: liabilityId, companyId, status: { not: 'SETTLED' } },
          data: { status: 'SETTLED', confirmationNumber: confirmation, paidAt: settlementDate, notes: cleanNotes ?? item.notes },
        });
        if (claimed.count !== 1) throw new ClientError(409, 'Liability was already settled.');

        const saved = await tx.payrollTaxLiability.findUnique({ where: { id: liabilityId } });

        await tx.taxPaymentAllocation.create({
          data: { companyId, liabilityId, amount: item.amount, allocatedAt: settlementDate },
        });

        await tx.auditLogEntry.create({
          data: {
            companyId,
            entityType: 'PAYROLL_TAX_LIABILITY',
            entityId: liabilityId,
            action: 'SETTLE_TAX_LIABILITY',
            actorId,
            previousState: { status: item.status },
            newState: { status: 'SETTLED', confirmationNumber: confirmation, paidAt: settlementDate.toISOString() },
            reason: `Settled tax liability ${item.taxType} with confirmation ${confirmation}`,
          },
        });

        return saved;
      });

      return res.json({ success: true, liability: updated });
    } catch (err: unknown) {
      return sendSafeError(res, err, 500, 'Failed to settle tax liability.', 'liabilities.settle');
    }
  }
);

/**
 * Validates bundle items before execution.
 */
function checkBundleItems(items: any[], requestedCount: number): void {
  if (items.length !== requestedCount) {
    throw new ClientError(404, 'One or more liabilities not found.');
  }
  const settled = items.find((i) => i.status === 'SETTLED');
  if (settled) {
    throw new ClientError(400, `Liability ${settled.taxType} (${settled.id}) is already settled.`);
  }
}

/**
 * POST /companies/:id/tax-liabilities/settle-bundle
 * Atomically settles a bundle of liabilities (e.g. Federal 941 bundle).
 */
payrollLiabilityRouter.post(
  '/companies/:id/tax-liabilities/settle-bundle',
  requireAuth,
  requireOwner,
  async (req: AuthenticatedRequest, res: Response) => {
    setNoStoreHeaders(res);
    const companyId = req.params.id;
    if (!validateCompanyAccess(req, res, companyId)) return;

    const { liabilityIds, confirmationNumber, paidAt, notes } = req.body ?? {};
    if (
      !Array.isArray(liabilityIds) ||
      liabilityIds.length === 0 ||
      liabilityIds.length > MAX_BUNDLE_SIZE ||
      !liabilityIds.every((id) => typeof id === 'string' && id.trim().length > 0)
    ) {
      return res.status(400).json({
        success: false,
        error: `liabilityIds must be a non-empty array of IDs (max ${MAX_BUNDLE_SIZE}).`,
      });
    }

    const uniqueIds = Array.from(new Set(liabilityIds.map((id: string) => id.trim())));

    try {
      const { confirmation, cleanNotes } = validateSettlementMeta(confirmationNumber, notes);
      const settlementDate = parseSettlementDate(paidAt);
      const actorId = req.user?.id || 'system';

      await prisma.$transaction(async (tx) => {
        const items = await tx.payrollTaxLiability.findMany({
          where: { id: { in: uniqueIds }, companyId },
        });
        checkBundleItems(items, uniqueIds.length);

        for (const item of items) {
          const claimed = await tx.payrollTaxLiability.updateMany({
            where: { id: item.id, companyId, status: { not: 'SETTLED' } },
            data: { status: 'SETTLED', confirmationNumber: confirmation, paidAt: settlementDate, notes: cleanNotes ?? item.notes },
          });
          if (claimed.count !== 1) {
            throw new ClientError(409, `Liability ${item.taxType} (${item.id}) was already settled.`);
          }

          await tx.taxPaymentAllocation.create({
            data: { companyId, liabilityId: item.id, amount: item.amount, allocatedAt: settlementDate },
          });
        }

        await tx.auditLogEntry.create({
          data: {
            companyId,
            entityType: 'PAYROLL_TAX_LIABILITY_BUNDLE',
            entityId: uniqueIds.join(','),
            action: 'SETTLE_TAX_LIABILITY_BUNDLE',
            actorId,
            newState: { liabilityIds: uniqueIds, confirmationNumber: confirmation, count: items.length, paidAt: settlementDate.toISOString() },
            reason: `Settled ${items.length} liabilities in bundle with confirmation ${confirmation}`,
          },
        });
      });

      return res.json({ success: true, settledCount: uniqueIds.length, confirmationNumber: confirmation });
    } catch (err: unknown) {
      return sendSafeError(res, err, 500, 'Failed to settle tax liability bundle.', 'liabilities.settleBundle');
    }
  }
);
