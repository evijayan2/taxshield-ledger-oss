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

const validCsv = 'Employee,Check Date,Period Start,Period End,Gross Pay,Federal Income Tax,Social Security,Medicare,State Tax,Local Tax,Net Pay\n"Alice Baker",2026-08-15,2026-08-01,2026-08-15,$3000.00,$350.00,$186.00,$43.50,$92.10,$30.00,$2298.40';

const invalidRow = {
  employeeName: 'Alice Baker',
  ssnLast4: '1234',
  periodStart: 'not-a-date',
  periodEnd: '2026-08-15',
  checkDate: '2026-08-15',
  grossWages: 3000,
  fitWithheld: 350,
  ficaSsWithheld: 186,
  ficaMedWithheld: 43.5,
  stateWithheld: 92.1,
  localWithheld: 30,
  netPay: 2298.4,
};

describe('H14w provider audit analyze route', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const company = await prisma.company.create({
      data: {
        name: `Provider Audit Analyze LLC ${suffix}`, ein: '12-3456789', stateTaxId: '12345678',
        address: '9 Main St', city: 'Philadelphia', state: 'PA', zip: '19103',
        ownerName: 'Owner', ownerEmail: `owner_${suffix}@paanalyze.tax`, payFrequency: 'BI_WEEKLY',
      },
    });
    companyId = company.id;

    const owner = await prisma.user.create({
      data: {
        email: `owner_${suffix}@paanalyze.tax`, displayName: 'Owner', isActive: true,
        memberships: { create: { companyId, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    ownerUserId = owner.id;
    ownerMembershipId = owner.memberships[0].id;
    userIds.push(owner.id);

    const employee = await prisma.user.create({
      data: {
        email: `employee_${suffix}@paanalyze.tax`, displayName: 'Employee', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    employeeUserId = employee.id;
    employeeMembershipId = employee.memberships[0].id;
    userIds.push(employee.id);

    const inactiveOwner = await prisma.user.create({
      data: {
        email: `inactive_${suffix}@paanalyze.tax`, displayName: 'Inactive Owner', isActive: true,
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

    server = http.createServer(createServerApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    if (companyId) await prisma.company.deleteMany({ where: { id: companyId } });
    await prisma.$disconnect();
    resetPool();
  });

  it('rejects a request without a token with 401', async () => {
    const res = await post(`/api/companies/${companyId}/provider-audit/analyze`, { csvContent: validCsv });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
  });

  it('forbids an employee caller with 403', async () => {
    const session = await createSession(employeeUserId, employeeMembershipId);
    const res = await post(`/api/companies/${companyId}/provider-audit/analyze`, { csvContent: validCsv }, session.opaqueToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('INSUFFICIENT_PERMISSIONS');
  });

  it('rejects an inactive membership with 403', async () => {
    const res = await post(`/api/companies/${companyId}/provider-audit/analyze`, { csvContent: validCsv }, inactiveToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');
  });

  it('forbids cross-company access with 403', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/companies/other-company/provider-audit/analyze', { csvContent: validCsv }, session.opaqueToken);
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  });

  it('rejects a request with no rows and no csvContent with 400', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/${companyId}/provider-audit/analyze`, {}, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('rejects an invalid row with 400', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/${companyId}/provider-audit/analyze`, { rows: [invalidRow] }, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('analyzes a valid provider CSV', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/${companyId}/provider-audit/analyze`, { csvContent: validCsv }, session.opaqueToken);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.report).toBeDefined();
    expect(Array.isArray(res.body.report.comparisons)).toBe(true);
    expect(res.body.report.comparisons).toHaveLength(1);
  });
});