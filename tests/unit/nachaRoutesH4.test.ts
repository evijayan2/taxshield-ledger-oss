import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import http from 'node:http';
import express from 'express';

const authState = vi.hoisted(() => ({ companyId: '' }));

vi.mock('../../server/auth/middleware.js', () => ({
  requireAuth: (req: any, _res: any, next: any) => {
    req.user = { id: 'user-owner-1', email: 'owner@nacha.test' };
    req.membership = { companyId: authState.companyId, role: 'OWNER', status: 'ACTIVE' };
    next();
  },
  requireOwner: (_req: any, _res: any, next: any) => next(),
}));

import { prisma } from '../../server/prisma.js';
import { nachaRouter } from '../../server/routes/nachaRoutes.js';

let companyId = '';
let runId = '';

async function postNachaBatch(body: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use('/api', nachaRouter);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  try {
    const res = await fetch(
      `http://127.0.0.1:${address.port}/api/companies/${companyId}/payroll-runs/${runId}/nacha-batch`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }
    );
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function seedPriorBatchAndRun(priorStatus: string): Promise<void> {
  const company = await prisma.company.create({
    data: {
      name: `NACHA H4 LLC ${Date.now()}`,
      ein: '12-3456789',
      stateTaxId: '99887766',
      address: '1 Main St',
      city: 'Philadelphia',
      state: 'PA',
      zip: '19103',
      ownerName: 'Owner',
      ownerEmail: 'owner@nacha.test',
      routingNumber: '021000021',
      accountNumber: '9988776655',
      bankName: 'JPMorgan Chase',
    },
  });
  companyId = company.id;
  authState.companyId = companyId;

  const employee = await prisma.employee.create({
    data: {
      companyId,
      firstName: 'Casey',
      lastName: 'Payroll',
      email: 'casey@nacha.test',
      phone: '2155550100',
      ssnLastFour: '1234',
      employmentType: 'W2_EMPLOYEE',
      payRate: 35,
      payFrequency: 'BI_WEEKLY',
      w4FilingStatus: 'SINGLE',
      routingNumber: '121000248',
      accountNumber: '1122334455',
      accountType: 'CHECKING',
    },
  });

  const run = await prisma.payrollRun.create({
    data: {
      companyId,
      periodStart: '2026-11-01',
      periodEnd: '2026-11-15',
      payDate: '2026-11-20',
      status: 'LOCKED',
      totalGross: 1000,
      totalEmployeeTaxes: 200,
      totalReimbursements: 0,
      totalNetPay: 800,
      totalEmployerTaxes: 100,
      totalCompanyCost: 1100,
      stubsCount: 1,
    },
  });
  runId = run.id;

  await prisma.payStub.create({
    data: {
      payrollRunId: runId,
      employeeId: employee.id,
      periodStart: '2026-11-01',
      periodEnd: '2026-11-15',
      payDate: '2026-11-20',
      hoursWorked: 40,
      overtimeHours: 0,
      hourlyRate: 25,
      grossEarnings: 1000,
      federalIncomeTax: 100,
      socialSecurityTax: 62,
      medicareTax: 14.5,
      totalEmployeeTaxes: 200,
      mileageReimbursement: 0,
      travelExpensesReimbursement: 0,
      totalReimbursements: 0,
      netPay: 800,
      employerSocialSecurity: 62,
      employerMedicare: 14.5,
      totalEmployerTaxes: 100,
      totalCompanyCost: 1100,
      disbursementMethod: 'ACH',
      disbursementStatus: 'PROCESSING',
      achTraceRef: '021000020000001',
    },
  });

  await prisma.achBatch.create({
    data: {
      companyId,
      payrollRunId: runId,
      batchType: 'PPD',
      effectiveEntryDate: new Date('2026-11-20'),
      entryCount: 1,
      totalAmount: 800,
      fileContentEncrypted: 'encrypted-prior-file',
      fileHashSha256: `prior-hash-${Date.now()}-${Math.random()}`,
      status: priorStatus,
    },
  });
}

describe('NACHA route H4 replacement rules', () => {
  beforeEach(async () => {
    authState.companyId = '';
  });

  afterEach(async () => {
    if (companyId) {
      await prisma.company.deleteMany({ where: { id: companyId } });
    }
    companyId = '';
    runId = '';
  });

  it('voids the prior active batch when allowRetry is true', async () => {
    await seedPriorBatchAndRun('GENERATED');

    const res = await postNachaBatch({ effectiveEntryDate: '2026-11-20', fileCreationDate: '2026-11-20', allowRetry: true });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    const batches = await prisma.achBatch.findMany({ where: { companyId, payrollRunId: runId } });
    expect(batches).toHaveLength(2);
    expect(batches.find((b) => b.status === 'VOID')).toBeDefined();
    expect(batches.find((b) => b.status === 'GENERATED')?.id).toBe(res.body.batch.id);
  });

  it('rejects a replacement with 409 when the prior batch is settled', async () => {
    await seedPriorBatchAndRun('SETTLED');

    const res = await postNachaBatch({ effectiveEntryDate: '2026-11-20', fileCreationDate: '2026-11-20', allowRetry: true });
    expect(res.status).toBe(409);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toContain('settled ACH batch');

    const batches = await prisma.achBatch.findMany({ where: { companyId, payrollRunId: runId } });
    expect(batches).toHaveLength(1);
    expect(batches[0].status).toBe('SETTLED');
  });
});
