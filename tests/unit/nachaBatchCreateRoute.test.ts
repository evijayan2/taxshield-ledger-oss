import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { createServerApp } from '../../server.js';
import { prisma } from '../../server/prisma.js';
import { createSession } from '../../server/auth/session.js';
import { resetPool } from '../../server/db.js';

interface TestResult { status: number; body: any; }

let server: http.Server;
let baseUrl = '';
let suffix = '';
let companyId = '';
let ownerUserId = '';
let ownerMembershipId = '';
let employeeUserId = '';
let employeeMembershipId = '';
let inactiveUserId = '';
let inactiveMembershipId = '';
let inactiveToken = '';
let employeeId = '';
let conflictRunId = '';
let happyRunId = '';
const userIds: string[] = [];

async function post(path: string, body: unknown, token?: string): Promise<TestResult> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function createPayrollRun(runSuffix: string) {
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

  await prisma.payStub.create({
    data: {
      payrollRunId: run.id,
      employeeId,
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
      disbursementStatus: 'PENDING',
    },
  });

  return run.id;
}

describe('H14ao nacha create-batch route', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const company = await prisma.company.create({
      data: {
        name: `Nacha Create LLC ${suffix}`,
        ein: '12-9876543',
        stateTaxId: '77889900',
        address: '500 Market St',
        city: 'Philadelphia',
        state: 'PA',
        zip: '19106',
        ownerName: 'Owner',
        ownerEmail: `owner_${suffix}@nachacreate.tax`,
        payFrequency: 'BI_WEEKLY',
        routingNumber: '021000021',
        accountNumber: '9988776655',
        bankName: 'JPMorgan Chase Bank',
      },
    });
    companyId = company.id;

    const owner = await prisma.user.create({
      data: {
        email: `owner_${suffix}@nachacreate.tax`, displayName: 'Owner', isActive: true,
        memberships: { create: { companyId, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    ownerUserId = owner.id;
    ownerMembershipId = owner.memberships[0].id;
    userIds.push(owner.id);

    const employeeUser = await prisma.user.create({
      data: {
        email: `employee_${suffix}@nachacreate.tax`, displayName: 'Employee', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    employeeUserId = employeeUser.id;
    employeeMembershipId = employeeUser.memberships[0].id;
    userIds.push(employeeUser.id);

    const inactiveOwner = await prisma.user.create({
      data: {
        email: `inactive_${suffix}@nachacreate.tax`, displayName: 'Inactive Owner', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    inactiveUserId = inactiveOwner.id;
    inactiveMembershipId = inactiveOwner.memberships[0].id;
    const inactiveSession = await createSession(inactiveUserId, inactiveMembershipId);
    inactiveToken = inactiveSession.opaqueToken;
    await prisma.companyMembership.update({
      where: { id: inactiveMembershipId },
      data: { status: 'DEACTIVATED' },
    });
    userIds.push(inactiveOwner.id);

    const emp = await prisma.employee.create({
      data: {
        companyId,
        firstName: 'Charlie',
        lastName: 'Direct',
        email: `charlie_${suffix}@nachacreate.tax`,
        phone: '2155550100',
        ssnLastFour: '1234',
        employmentType: 'FULL_TIME',
        payRate: 35,
        payFrequency: 'BI_WEEKLY',
        w4FilingStatus: 'SINGLE',
        routingNumber: '121000248',
        accountNumber: '1122334455',
        accountType: 'CHECKING',
        isActive: true,
      },
    });
    employeeId = emp.id;

    conflictRunId = await createPayrollRun('conflict');
    await prisma.achBatch.create({
      data: {
        companyId,
        payrollRunId: conflictRunId,
        batchType: 'PPD',
        effectiveEntryDate: new Date('2026-11-20'),
        entryCount: 1,
        totalAmount: 800,
        fileContentEncrypted: 'encrypted-prior-file',
        fileHashSha256: `prior-hash-${suffix}`,
        status: 'PENDING',
      },
    });

    happyRunId = await createPayrollRun('happy');

    server = http.createServer(createServerApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (companyId) {
      await prisma.achBatch.deleteMany({ where: { companyId } });
      await prisma.payStub.deleteMany({ where: { payrollRun: { companyId } } });
      await prisma.payrollRun.deleteMany({ where: { companyId } });
    }
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    if (companyId) {
      await prisma.employee.deleteMany({ where: { companyId } });
      await prisma.company.deleteMany({ where: { id: companyId } });
    }
    await prisma.$disconnect();
    resetPool();
  });

  it('rejects a request without a token with 401', async () => {
    const res = await post(`/api/companies/${companyId}/payroll-runs/${happyRunId}/nacha-batch`, { effectiveEntryDate: '2026-11-20' });
    expect(res.status).toBe(401);
  });

  it('forbids an employee caller with 403', async () => {
    const session = await createSession(employeeUserId, employeeMembershipId);
    const res = await post(`/api/companies/${companyId}/payroll-runs/${happyRunId}/nacha-batch`, { effectiveEntryDate: '2026-11-20' }, session.opaqueToken);
    expect(res.status).toBe(403);
  });

  it('rejects an inactive membership with 403', async () => {
    const res = await post(`/api/companies/${companyId}/payroll-runs/${happyRunId}/nacha-batch`, { effectiveEntryDate: '2026-11-20' }, inactiveToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');
  });

  it('rejects an invalid effective entry date with 400', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/${companyId}/payroll-runs/${happyRunId}/nacha-batch`, { effectiveEntryDate: 'not-a-date' }, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('rejects a non-boolean allowRetry with 400', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/${companyId}/payroll-runs/${happyRunId}/nacha-batch`, { effectiveEntryDate: '2026-11-20', allowRetry: 'yes' }, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('rejects an invalid company entry description with 400', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/${companyId}/payroll-runs/${happyRunId}/nacha-batch`, { effectiveEntryDate: '2026-11-20', companyEntryDescription: 'TOO-LONG-DESCRIPTION' }, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('returns 404 for a missing payroll run', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/${companyId}/payroll-runs/missing-run/nacha-batch`, { effectiveEntryDate: '2026-11-20' }, session.opaqueToken);
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });

  it('returns 409 when an active batch already exists', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/${companyId}/payroll-runs/${conflictRunId}/nacha-batch`, { effectiveEntryDate: '2026-11-20' }, session.opaqueToken);
    expect(res.status).toBe(409);
    expect(res.body.success).toBe(false);
  });

  it('creates a NACHA batch for a valid payroll run', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/${companyId}/payroll-runs/${happyRunId}/nacha-batch`, { effectiveEntryDate: '2026-11-20' }, session.opaqueToken);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.batch.entryCount).toBeGreaterThan(0);
  });
});