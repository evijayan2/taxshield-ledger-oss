/**
 * NACHA Direct Deposit API Routes.
 * Exposes endpoints for generating, listing, and downloading NACHA PPD batches for payroll runs.
 */

import { Router, Response } from 'express';
import { requireAuth, requireOwner, type AuthenticatedRequest } from '../auth/middleware.js';
import { prisma } from '../prisma.js';
import { decryptAtRest } from '../dataService.js';
import {
  generatePayrollNachaBatch,
  encryptString,
  decryptString,
  NachaValidationError,
  Company,
  PayStub,
  Employee,
} from 'taxshield-ledger-core';
import {
  ClientError,
  formatUtcDateOnly,
  fromCents,
  getPrismaErrorCode,
  isFiniteInRange,
  parseStrictDateOnly,
  sendSafeError,
  setNoStoreHeaders,
  validateCompanyAccess,
} from './routeUtils.js';

export const nachaRouter = Router();

const INACTIVE_BATCH_STATUSES = ['FAILED', 'CANCELLED', 'VOID'];
const SETTLED_BATCH_STATUSES = ['SETTLED', 'COMPLETED', 'PAID'];

/**
 * Decrypts an enc:v1:-protected bank field, throwing if a non-empty value fails decryption.
 */
function decryptBankField(value: string | null | undefined, label: string): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;

  const decrypted = decryptAtRest(trimmed);
  if (!decrypted) {
    throw new ClientError(500, `Unable to decrypt ${label}. Check server encryption configuration.`);
  }
  return decrypted;
}

/**
 * Returns shallow copies of company and employees with routing/account fields decrypted for NACHA generation.
 */
function decryptEntitiesForNacha(company: any, employees: any[]): { company: any; employees: any[] } {
  const decryptedCompany = {
    ...company,
    routingNumber: decryptBankField(company.routingNumber, 'company routing number'),
    accountNumber: decryptBankField(company.accountNumber, 'company account number'),
  };

  const decryptedEmployees = employees.map((emp) => ({
    ...emp,
    routingNumber: decryptBankField(emp.routingNumber, 'employee routing number'),
    accountNumber: decryptBankField(emp.accountNumber, 'employee account number'),
    bankHistory: Array.isArray(emp.bankHistory)
      ? emp.bankHistory.map((h: any) => ({
          ...h,
          routingNumber: decryptBankField(h.routingNumber, 'employee bank history routing number'),
          accountNumber: decryptBankField(h.accountNumber, 'employee bank history account number'),
        }))
      : [],
  }));

  return { company: decryptedCompany, employees: decryptedEmployees };
}

/**
 * GET /companies/:id/ach-batches
 * Returns list of ACH batches generated for the company.
 */
nachaRouter.get('/companies/:id/ach-batches', requireAuth, requireOwner, async (req: AuthenticatedRequest, res: Response) => {
  setNoStoreHeaders(res);
  const companyId = req.params.id;
  if (!validateCompanyAccess(req, res, companyId)) return;

  try {
    const batches = await prisma.achBatch.findMany({
      where: { companyId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        companyId: true,
        payrollRunId: true,
        batchType: true,
        effectiveEntryDate: true,
        entryCount: true,
        totalAmount: true,
        fileHashSha256: true,
        status: true,
        createdAt: true,
      },
    });

    return res.json({ success: true, batches });
  } catch (err: unknown) {
    return sendSafeError(res, err, 500, 'Failed to load ACH batches.', 'nacha.list');
  }
});

/**
 * GET /companies/:id/ach-batches/:batchId/download
 * Decrypts and streams the raw 94-character fixed-width NACHA file for bank upload.
 */
nachaRouter.get('/companies/:id/ach-batches/:batchId/download', requireAuth, requireOwner, async (req: AuthenticatedRequest, res: Response) => {
  setNoStoreHeaders(res);
  const { id: companyId, batchId } = req.params;
  if (!validateCompanyAccess(req, res, companyId)) return;

  try {
    const batch = await prisma.achBatch.findFirst({
      where: { id: batchId, companyId },
    });

    if (!batch) {
      return res.status(404).json({ success: false, error: 'ACH Batch not found' });
    }

    const decryptedFile = decryptString(batch.fileContentEncrypted);
    const dateStr = formatUtcDateOnly(batch.effectiveEntryDate);
    const safeBatchPrefix = batch.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8) || 'batch';
    const filename = `nacha-ppd-${safeBatchPrefix}-${dateStr}.ach`;

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(decryptedFile);
  } catch (err: unknown) {
    return sendSafeError(res, err, 500, 'Failed to download ACH batch.', 'nacha.download');
  }
});

/**
 * Inserts AchBatch record and updates paystubs with trace numbers and PROCESSING status.
 */
async function recordAchBatchAndStubs(
  tx: any,
  companyId: string,
  runId: string,
  effectiveEntryUtcDate: Date,
  encryptedFile: string,
  allowRetry: boolean,
  result: ReturnType<typeof generatePayrollNachaBatch>
) {
  if (!allowRetry) {
    const existing = await tx.achBatch.findFirst({
      where: {
        companyId,
        payrollRunId: runId,
        status: { notIn: INACTIVE_BATCH_STATUSES },
      },
      select: { id: true, status: true },
    });
    if (existing) {
      throw new ClientError(
        409,
        'An active ACH batch already exists for this payroll run. Pass allowRetry: true to generate a replacement batch.'
      );
    }
  } else {
    const settled = await tx.achBatch.findFirst({
      where: { companyId, payrollRunId: runId, status: { in: SETTLED_BATCH_STATUSES } },
      select: { id: true },
    });
    if (settled) {
      throw new ClientError(409, 'Cannot replace a settled ACH batch for this payroll run.');
    }
    await tx.achBatch.updateMany({
      where: {
        companyId,
        payrollRunId: runId,
        status: { notIn: INACTIVE_BATCH_STATUSES },
      },
      data: { status: 'VOID' },
    });
  }

  const batch = await tx.achBatch.create({
    data: {
      companyId,
      payrollRunId: runId,
      batchType: 'PPD',
      effectiveEntryDate: effectiveEntryUtcDate,
      entryCount: result.entryCount,
      totalAmount: fromCents(result.totalCreditCents),
      fileContentEncrypted: encryptedFile,
      fileHashSha256: result.fileHashSha256,
      status: 'GENERATED',
    },
  });

  // Mark stubs as PROCESSING until settlement is confirmed (never PAID on file generation alone).
  for (const item of result.updatedPayStubs) {
    await tx.payStub.updateMany({
      where: { id: item.payStubId, payrollRunId: runId },
      data: {
        achTraceRef: item.achTraceRef,
        disbursementStatus: 'PROCESSING',
      },
    });
  }
  return batch;
}

/**
 * Creates an immutable AuditLogEntry for NACHA batch generation.
 */
async function recordAchBatchAuditEntry(
  tx: any,
  companyId: string,
  batchId: string,
  runId: string,
  actorId: string,
  effectiveEntryDate: string,
  result: ReturnType<typeof generatePayrollNachaBatch>
) {
  return tx.auditLogEntry.create({
    data: {
      companyId,
      entityType: 'ACH_BATCH',
      entityId: batchId,
      action: 'GENERATE_NACHA_BATCH',
      actorId,
      newState: {
        batchId,
        payrollRunId: runId,
        entryCount: result.entryCount,
        totalAmount: fromCents(result.totalCreditCents),
        fileHashSha256: result.fileHashSha256,
        effectiveEntryDate,
      },
      reason: `Direct Deposit NACHA PPD batch generated for payroll run ${runId}`,
      timestamp: new Date(),
    },
  });
}

/**
 * Transactionally persists generated NACHA batch, updates paystubs, and logs audit trail.
 */
async function persistNachaBatchTransaction(
  companyId: string,
  runId: string,
  effectiveEntryDate: string,
  effectiveEntryUtcDate: Date,
  allowRetry: boolean,
  actorId: string,
  nachaResult: ReturnType<typeof generatePayrollNachaBatch>
) {
  const encryptedFile = encryptString(nachaResult.fileContent);

  return prisma.$transaction(async (tx) => {
    const batch = await recordAchBatchAndStubs(
      tx,
      companyId,
      runId,
      effectiveEntryUtcDate,
      encryptedFile,
      allowRetry,
      nachaResult
    );
    await recordAchBatchAuditEntry(tx, companyId, batch.id, runId, actorId, effectiveEntryDate, nachaResult);
    return batch;
  });
}

/**
 * POST /companies/:id/payroll-runs/:runId/nacha-batch
 * Generates NACHA direct deposit file for a payroll run, records AchBatch in DB, and assigns trace refs.
 */
nachaRouter.post('/companies/:id/payroll-runs/:runId/nacha-batch', requireAuth, requireOwner, async (req: AuthenticatedRequest, res: Response) => {
  setNoStoreHeaders(res);
  const { id: companyId, runId } = req.params;
  if (!validateCompanyAccess(req, res, companyId)) return;

  const { effectiveEntryDate, companyEntryDescription, allowRetry = false } = req.body ?? {};
  const parsedDate = parseStrictDateOnly(effectiveEntryDate);
  if (!parsedDate) {
    return res.status(400).json({
      success: false,
      error: 'Invalid or missing effectiveEntryDate. Expected YYYY-MM-DD.',
    });
  }
  if (typeof allowRetry !== 'boolean') {
    return res.status(400).json({
      success: false,
      error: 'allowRetry must be a boolean when provided.',
    });
  }
  const entryDescription =
    companyEntryDescription === undefined
      ? 'PAYROLL'
      : typeof companyEntryDescription === 'string'
        ? companyEntryDescription.trim().toUpperCase()
        : '';
  if (!entryDescription || entryDescription.length > 10 || !/^[A-Z0-9 ]+$/.test(entryDescription)) {
    return res.status(400).json({
      success: false,
      error: 'companyEntryDescription must be 1-10 alphanumeric characters or spaces.',
    });
  }

  try {
    const company = await prisma.company.findUnique({ where: { id: companyId } });
    if (!company) return res.status(404).json({ success: false, error: 'Company not found' });

    const payrollRun = await prisma.payrollRun.findFirst({
      where: { id: runId, companyId },
      include: { payStubs: true },
    });
    if (!payrollRun) return res.status(404).json({ success: false, error: 'Payroll run not found' });

    let includeProcessingStubs = false;
    if (!allowRetry) {
      const existing = await prisma.achBatch.findFirst({
        where: {
          companyId,
          payrollRunId: runId,
          status: { notIn: INACTIVE_BATCH_STATUSES },
        },
        select: { id: true },
      });
      if (existing) {
        return res.status(409).json({
          success: false,
          error: 'An active ACH batch already exists for this payroll run. Pass allowRetry: true to generate a replacement batch.',
        });
      }
    } else {
      const priorBatches = await prisma.achBatch.findMany({
        where: { companyId, payrollRunId: runId },
        select: { id: true, status: true },
      });
      if (priorBatches.some((batch) => SETTLED_BATCH_STATUSES.includes(batch.status))) {
        return res.status(409).json({
          success: false,
          error: 'Cannot replace a settled ACH batch for this payroll run.',
        });
      }
      // PROCESSING stubs are included only when a prior batch is explicitly replaced.
      includeProcessingStubs = priorBatches.length > 0;
    }

    const employees = await prisma.employee.findMany({
      where: { companyId },
      include: { bankHistory: true },
    });

    const decrypted = decryptEntitiesForNacha(company, employees);

    const nachaResult = generatePayrollNachaBatch(
      decrypted.company as unknown as Company,
      payrollRun.payStubs as unknown as PayStub[],
      decrypted.employees as unknown as Employee[],
      {
        effectiveEntryDate: parsedDate.iso,
        companyEntryDescription: entryDescription,
        includeProcessingStubs,
      }
    );

    if (
      !Number.isInteger(nachaResult.entryCount) ||
      nachaResult.entryCount <= 0 ||
      !isFiniteInRange(nachaResult.totalCreditCents, 1, Number.MAX_SAFE_INTEGER)
    ) {
      throw new ClientError(400, 'Generated NACHA batch has invalid entry count or total amount.');
    }

    const actorId = req.user?.id || 'system';
    const batch = await persistNachaBatchTransaction(
      companyId,
      runId,
      parsedDate.iso,
      parsedDate.utcDate,
      allowRetry,
      actorId,
      nachaResult
    );

    return res.json({
      success: true,
      batch: {
        id: batch.id,
        payrollRunId: runId,
        entryCount: nachaResult.entryCount,
        totalAmount: fromCents(nachaResult.totalCreditCents),
        fileHashSha256: nachaResult.fileHashSha256,
        effectiveEntryDate: parsedDate.iso,
        status: batch.status,
      },
      disbursementStatus: 'PROCESSING',
      downloadUrl: `/api/companies/${encodeURIComponent(companyId)}/ach-batches/${encodeURIComponent(batch.id)}/download`,
      lineCount: nachaResult.lineCount,
      updatedPayStubs: nachaResult.updatedPayStubs,
    });
  } catch (err: unknown) {
    if (err instanceof NachaValidationError) {
      return res.status(400).json({
        success: false,
        error: 'NACHA batch validation failed. Verify company and employee bank details and pay stub amounts.',
      });
    }
    if (getPrismaErrorCode(err) === 'P2002') {
      return res.status(409).json({
        success: false,
        error: 'An identical ACH batch already exists for this company.',
      });
    }
    return sendSafeError(res, err, 500, 'Failed to generate NACHA batch.', 'nacha.generate');
  }
});
