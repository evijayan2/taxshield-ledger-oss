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
let inactiveToken = '';
let taxYearId = '';
let unpaidOneId = '';
let unpaidTwoId = '';
let settledLiabilityId = '';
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

describe('H14ai payroll liability settle-bundle route', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const company = await prisma.company.create({
      data: {
        name: `Payroll Bundle LLC ${suffix}`, ein: '12-3456789', stateTaxId: '12345678',
        address: '9 Main St', city: 'Philadelphia', state: 'PA', zip: '19103',
        ownerName: 'Owner', ownerEmail: `owner_${suffix}@plbundle.tax`, payFrequency: 'BI_WEEKLY',
      },
    });
    companyId = company.id;

    const owner = await prisma.user.create({
      data: {
        email: `owner_${suffix}@plbundle.tax`, displayName: 'Owner', isActive: true,
        memberships: { create: { companyId, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    ownerUserId = owner.id;
    ownerMembershipId = owner.memberships[0].id;
    userIds.push(owner.id);

    const employee = await prisma.user.create({
      data: {
        email: `employee_${suffix}@plbundle.tax`, displayName: 'Employee', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    employeeUserId = employee.id;
    employeeMembershipId = employee.memberships[0].id;
    userIds.push(employee.id);

    const inactiveOwner = await prisma.user.create({
      data: {
        email: `inactive_${suffix}@plbundle.tax`, displayName: 'Inactive Owner', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    const inactiveSession = await createSession(inactiveOwner.id, inactiveOwner.memberships[0].id);
    inactiveToken = inactiveSession.opaqueToken;
    await prisma.companyMembership.update({
      where: { id: inactiveOwner.memberships[0].id },
      data: { status: 'DEACTIVATED' },
    });
    userIds.push(inactiveOwner.id);

    const taxYear = await prisma.taxYear.create({
      data: { companyId, year: 2026, status: 'ACTIVE' },
    });
    taxYearId = taxYear.id;

    const unpaidOne = await prisma.payrollTaxLiability.create({
      data: {
        companyId,
        taxYearId,
        agencyCode: 'IRS',
        taxType: 'FIT',
        amount: 100,
        liabilityPeriodEnd: new Date('2026-11-15'),
        statutoryDueDate: new Date('2026-12-15'),
        status: 'UNPAID',
      },
    });
    unpaidOneId = unpaidOne.id;

    const unpaidTwo = await prisma.payrollTaxLiability.create({
      data: {
        companyId,
        taxYearId,
        agencyCode: 'IRS',
        taxType: 'SS',
        amount: 50,
        liabilityPeriodEnd: new Date('2026-11-15'),
        statutoryDueDate: new Date('2026-12-15'),
        status: 'UNPAID',
      },
    });
    unpaidTwoId = unpaidTwo.id;

    const settled = await prisma.payrollTaxLiability.create({
      data: {
        companyId,
        taxYearId,
        agencyCode: 'IRS',
        taxType: 'MED',
        amount: 25,
        liabilityPeriodEnd: new Date('2026-11-15'),
        statutoryDueDate: new Date('2026-12-15'),
        status: 'SETTLED',
        confirmationNumber: 'OLD-CONF',
      },
    });
    settledLiabilityId = settled.id;

    server = http.createServer(createServerApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (companyId) {
      await prisma.taxPaymentAllocation.deleteMany({ where: { companyId } });
      await prisma.payrollTaxLiability.deleteMany({ where: { companyId } });
      await prisma.taxYear.deleteMany({ where: { companyId } });
    }
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    if (companyId) await prisma.company.deleteMany({ where: { id: companyId } });
    await prisma.$disconnect();
    resetPool();
  });

  it('rejects a request without a token with 401', async () => {
    const res = await post(`/api/companies/${companyId}/tax-liabilities/settle-bundle`, { liabilityIds: [unpaidOneId, unpaidTwoId], confirmationNumber: 'BUNDLE-1' });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
  });

  it('forbids an employee caller with 403', async () => {
    const session = await createSession(employeeUserId, employeeMembershipId);
    const res = await post(`/api/companies/${companyId}/tax-liabilities/settle-bundle`, { liabilityIds: [unpaidOneId, unpaidTwoId], confirmationNumber: 'BUNDLE-1' }, session.opaqueToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('INSUFFICIENT_PERMISSIONS');
  });

  it('rejects an inactive membership with 403', async () => {
    const res = await post(`/api/companies/${companyId}/tax-liabilities/settle-bundle`, { liabilityIds: [unpaidOneId, unpaidTwoId], confirmationNumber: 'BUNDLE-1' }, inactiveToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');
  });

  it('forbids cross-company access with 403', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/companies/other-company/tax-liabilities/settle-bundle', { liabilityIds: [unpaidOneId, unpaidTwoId], confirmationNumber: 'BUNDLE-1' }, session.opaqueToken);
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  });

  it('rejects an empty liabilityIds array with 400', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/${companyId}/tax-liabilities/settle-bundle`, { liabilityIds: [], confirmationNumber: 'BUNDLE-1' }, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('rejects a missing confirmation number with 400', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/${companyId}/tax-liabilities/settle-bundle`, { liabilityIds: [unpaidOneId, unpaidTwoId] }, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('rejects a bundle that includes an already settled liability with 400', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/${companyId}/tax-liabilities/settle-bundle`, { liabilityIds: [unpaidOneId, settledLiabilityId], confirmationNumber: 'BUNDLE-2' }, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('settles a valid bundle of unpaid liabilities', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/${companyId}/tax-liabilities/settle-bundle`, { liabilityIds: [unpaidOneId, unpaidTwoId], confirmationNumber: 'BUNDLE-3' }, session.opaqueToken);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.settledCount).toBe(2);
    expect(res.body.confirmationNumber).toBe('BUNDLE-3');
  });
});