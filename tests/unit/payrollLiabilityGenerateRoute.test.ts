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
let noTaxYearRunId = '';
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

async function createRun(runIdSuffix: string) {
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
      disbursementStatus: 'PROCESSING',
    },
  });

  return run.id;
}

describe('H14ag payroll liability generate route', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const company = await prisma.company.create({
      data: {
        name: `Payroll Generate LLC ${suffix}`, ein: '12-3456789', stateTaxId: '12345678',
        address: '9 Main St', city: 'Philadelphia', state: 'PA', zip: '19103',
        ownerName: 'Owner', ownerEmail: `owner_${suffix}@plgen.tax`, payFrequency: 'BI_WEEKLY',
      },
    });
    companyId = company.id;

    const owner = await prisma.user.create({
      data: {
        email: `owner_${suffix}@plgen.tax`, displayName: 'Owner', isActive: true,
        memberships: { create: { companyId, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    ownerUserId = owner.id;
    ownerMembershipId = owner.memberships[0].id;
    userIds.push(owner.id);

    const employee = await prisma.user.create({
      data: {
        email: `employee_${suffix}@plgen.tax`, displayName: 'Employee', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    employeeUserId = employee.id;
    employeeMembershipId = employee.memberships[0].id;
    userIds.push(employee.id);

    const inactiveOwner = await prisma.user.create({
      data: {
        email: `inactive_${suffix}@plgen.tax`, displayName: 'Inactive Owner', isActive: true,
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
        firstName: 'Jane',
        lastName: 'Doe',
        email: `jane_${suffix}@plgen.tax`,
        phone: '2155550100',
        ssnLastFour: '1234',
        employmentType: 'W2_EMPLOYEE',
        payRate: 25,
        payFrequency: 'BI_WEEKLY',
        w4FilingStatus: 'SINGLE',
      },
    });
    employeeId = emp.id;

    noTaxYearRunId = await createRun('no-tax-year');
    happyRunId = await createRun('happy');

    server = http.createServer(createServerApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (companyId) {
      await prisma.payrollTaxLiability.deleteMany({ where: { companyId } });
      await prisma.payStub.deleteMany({ where: { payrollRun: { companyId } } });
      await prisma.payrollRun.deleteMany({ where: { companyId } });
      await prisma.taxYear.deleteMany({ where: { companyId } });
      await prisma.employee.deleteMany({ where: { companyId } });
    }
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    if (companyId) await prisma.company.deleteMany({ where: { id: companyId } });
    await prisma.$disconnect();
    resetPool();
  });

  it('rejects a request without a token with 401', async () => {
    const res = await post(`/api/companies/${companyId}/payroll-runs/${happyRunId}/generate-liabilities`, {});
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
  });

  it('forbids an employee caller with 403', async () => {
    const session = await createSession(employeeUserId, employeeMembershipId);
    const res = await post(`/api/companies/${companyId}/payroll-runs/${happyRunId}/generate-liabilities`, {}, session.opaqueToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('INSUFFICIENT_PERMISSIONS');
  });

  it('rejects an inactive membership with 403', async () => {
    const res = await post(`/api/companies/${companyId}/payroll-runs/${happyRunId}/generate-liabilities`, {}, inactiveToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');
  });

  it('forbids cross-company access with 403', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/other-company/payroll-runs/${happyRunId}/generate-liabilities`, {}, session.opaqueToken);
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  });

  it('returns 404 for a missing payroll run', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/${companyId}/payroll-runs/missing-run/generate-liabilities`, {}, session.opaqueToken);
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });

  it('returns 400 when no TaxYear is configured', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/${companyId}/payroll-runs/${noTaxYearRunId}/generate-liabilities`, {}, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('generates liabilities for a payroll run', async () => {
    await prisma.taxYear.create({
      data: { companyId, year: 2026, status: 'ACTIVE' },
    });

    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/${companyId}/payroll-runs/${happyRunId}/generate-liabilities`, {}, session.opaqueToken);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.count).toBeGreaterThan(0);
    expect(Array.isArray(res.body.liabilities)).toBe(true);
  });
});