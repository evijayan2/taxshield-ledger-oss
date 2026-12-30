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
let payrollRunId = '';
let paidStubId = '';
let futureStubId = '';
let zeroStubId = '';
let validStubId = '';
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

async function createStub(netPay: number, payDate: string, status: string) {
  return prisma.payStub.create({
    data: {
      payrollRunId,
      employeeId,
      periodStart: '2026-11-01',
      periodEnd: '2026-11-15',
      payDate,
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
      netPay,
      employerSocialSecurity: 62,
      employerMedicare: 14.5,
      totalEmployerTaxes: 100,
      totalCompanyCost: 1100,
      disbursementMethod: 'ACH',
      disbursementStatus: status,
    },
  });
}

describe('H14ak mercury disburse-salary route', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const company = await prisma.company.create({
      data: {
        name: `Mercury Salary LLC ${suffix}`, ein: '12-3456789', stateTaxId: '12345678',
        address: '9 Main St', city: 'Philadelphia', state: 'PA', zip: '19103',
        ownerName: 'Owner', ownerEmail: `owner_${suffix}@mdsal.tax`, payFrequency: 'BI_WEEKLY',
      },
    });
    companyId = company.id;

    const owner = await prisma.user.create({
      data: {
        email: `owner_${suffix}@mdsal.tax`, displayName: 'Owner', isActive: true,
        memberships: { create: { companyId, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    ownerUserId = owner.id;
    ownerMembershipId = owner.memberships[0].id;
    userIds.push(owner.id);

    const employeeUser = await prisma.user.create({
      data: {
        email: `employee_${suffix}@mdsal.tax`, displayName: 'Employee', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    employeeUserId = employeeUser.id;
    employeeMembershipId = employeeUser.memberships[0].id;
    userIds.push(employeeUser.id);

    const inactiveOwner = await prisma.user.create({
      data: {
        email: `inactive_${suffix}@mdsal.tax`, displayName: 'Inactive Owner', isActive: true,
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
        email: `jane_${suffix}@mdsal.tax`,
        phone: '2155550100',
        ssnLastFour: '1234',
        employmentType: 'W2_EMPLOYEE',
        payRate: 25,
        payFrequency: 'BI_WEEKLY',
        w4FilingStatus: 'SINGLE',
      },
    });
    employeeId = emp.id;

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
    payrollRunId = run.id;

    const paidStub = await createStub(100, '2026-11-20', 'PAID');
    paidStubId = paidStub.id;
    const futureStub = await createStub(100, '2027-11-20', 'PENDING');
    futureStubId = futureStub.id;
    const zeroStub = await createStub(0, '2026-11-20', 'PENDING');
    zeroStubId = zeroStub.id;
    const validStub = await createStub(100, '2026-11-20', 'PENDING');
    validStubId = validStub.id;

    server = http.createServer(createServerApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (companyId) {
      await prisma.payStub.deleteMany({ where: { payrollRun: { companyId } } });
      await prisma.payrollRun.deleteMany({ where: { companyId } });
      await prisma.employee.deleteMany({ where: { companyId } });
    }
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    if (companyId) await prisma.company.deleteMany({ where: { id: companyId } });
    await prisma.$disconnect();
    resetPool();
  });

  it('rejects a request without a token with 401', async () => {
    const res = await post('/api/mercury/disburse-salary', { payStubId: validStubId });
    expect(res.status).toBe(401);
  });

  it('forbids an employee caller with 403', async () => {
    const session = await createSession(employeeUserId, employeeMembershipId);
    const res = await post('/api/mercury/disburse-salary', { payStubId: validStubId }, session.opaqueToken);
    expect(res.status).toBe(403);
  });

  it('rejects an inactive membership with 403', async () => {
    const res = await post('/api/mercury/disburse-salary', { payStubId: validStubId }, inactiveToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');
  });

  it('rejects a missing payStubId with 400', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/mercury/disburse-salary', {}, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('returns 404 for a missing pay stub', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/mercury/disburse-salary', { payStubId: 'missing-stub' }, session.opaqueToken);
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });

  it('returns 409 for an already paid pay stub', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/mercury/disburse-salary', { payStubId: paidStubId }, session.opaqueToken);
    expect(res.status).toBe(409);
    expect(res.body.success).toBe(false);
  });

  it('returns 400 for a future pay date', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/mercury/disburse-salary', { payStubId: futureStubId }, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('returns 400 for a non-positive net pay', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/mercury/disburse-salary', { payStubId: zeroStubId }, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('returns 400 when employee bank details are missing', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/mercury/disburse-salary', { payStubId: validStubId }, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });
});