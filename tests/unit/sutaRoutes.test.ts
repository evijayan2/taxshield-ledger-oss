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
let inactiveUserId = '';
let inactiveMembershipId = '';
const userIds: string[] = [];

async function get(path: string, token?: string): Promise<TestResult> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, { method: 'GET', headers });
  return { status: res.status, body: await res.json().catch(() => null) };
}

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

describe('H14p SUTA routes', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const company = await prisma.company.create({
      data: {
        name: `SUTA LLC ${suffix}`, ein: '33-4455667', stateTaxId: '33445566',
        address: '9 Main St', city: 'Philadelphia', state: 'PA', zip: '19103',
        ownerName: 'Owner', ownerEmail: `owner_${suffix}@suta.tax`, payFrequency: 'BI_WEEKLY',
      },
    });
    companyId = company.id;

    const owner = await prisma.user.create({
      data: {
        email: `owner_${suffix}@suta.tax`, displayName: 'Owner', isActive: true,
        memberships: { create: { companyId, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    ownerUserId = owner.id;
    ownerMembershipId = owner.memberships[0].id;
    userIds.push(owner.id);

    const employee = await prisma.user.create({
      data: {
        email: `employee_${suffix}@suta.tax`, displayName: 'Employee', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    employeeUserId = employee.id;
    employeeMembershipId = employee.memberships[0].id;
    userIds.push(employee.id);

    const inactive = await prisma.user.create({
      data: {
        email: `inactive_${suffix}@suta.tax`, displayName: 'Inactive Owner', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    inactiveUserId = inactive.id;
    inactiveMembershipId = inactive.memberships[0].id;
    const inactiveSession = await createSession(inactiveUserId, inactiveMembershipId);
    inactiveToken = inactiveSession.opaqueToken;
    await prisma.companyMembership.update({
      where: { id: inactiveMembershipId },
      data: { status: 'DEACTIVATED' },
    });
    userIds.push(inactive.id);

    server = http.createServer(createServerApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (companyId) {
      await prisma.auditLogEntry.deleteMany({ where: { companyId } });
      await prisma.experienceRateHistory.deleteMany({ where: { companyId } });
      await prisma.companyTaxSetting.deleteMany({ where: { companyId } });
    }
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    if (companyId) await prisma.company.deleteMany({ where: { id: companyId } });
    await prisma.$disconnect();
    resetPool();
  });

  it('GET suta-rates rejects a request without a token with 401', async () => {
    const res = await get(`/api/companies/${companyId}/suta-rates`);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
  });

  it('GET suta-rates forbids an employee caller with 403', async () => {
    const session = await createSession(employeeUserId, employeeMembershipId);
    const res = await get(`/api/companies/${companyId}/suta-rates`, session.opaqueToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('INSUFFICIENT_PERMISSIONS');
  });

  it('GET suta-rates returns an empty settings list for an owner', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await get(`/api/companies/${companyId}/suta-rates`, session.opaqueToken);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.settings)).toBe(true);
    expect(res.body.settings).toHaveLength(0);
  });

  it('POST suta-rates rejects a request without a token with 401', async () => {
    const res = await post(`/api/companies/${companyId}/suta-rates`, {
      jurisdiction: 'PA', rateDecimal: 0.035, effectiveFrom: '2026-01-01',
    });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
  });

  it('POST suta-rates forbids an employee caller with 403', async () => {
    const session = await createSession(employeeUserId, employeeMembershipId);
    const res = await post(`/api/companies/${companyId}/suta-rates`, {
      jurisdiction: 'PA', rateDecimal: 0.035, effectiveFrom: '2026-01-01',
    }, session.opaqueToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('INSUFFICIENT_PERMISSIONS');
  });

  it('GET suta-rates rejects an inactive membership with 403', async () => {
    const res = await get(`/api/companies/${companyId}/suta-rates`, inactiveToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');
  });

  it('POST suta-rates rejects an inactive membership with 403', async () => {
    await prisma.companyMembership.update({ where: { id: inactiveMembershipId }, data: { status: 'ACTIVE' } });
    const { opaqueToken } = await createSession(inactiveUserId, inactiveMembershipId);
    await prisma.companyMembership.update({ where: { id: inactiveMembershipId }, data: { status: 'DEACTIVATED' } });
    const res = await post(`/api/companies/${companyId}/suta-rates`, {
      jurisdiction: 'PA', rateDecimal: 0.035, effectiveFrom: '2026-01-01',
    }, opaqueToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');
  });

  it('POST suta-rates rejects missing required fields with 400', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/${companyId}/suta-rates`, {}, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('POST suta-rates rejects an invalid date range with 400', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/${companyId}/suta-rates`, {
      jurisdiction: 'PA', rateDecimal: 0.035, effectiveFrom: '2026-01-01', effectiveTo: '2026-01-01',
    }, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('POST suta-rates creates a SUTA rate for a valid request', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/${companyId}/suta-rates`, {
      jurisdiction: 'PA', rateDecimal: 0.035, effectiveFrom: '2026-01-01',
      noticeReference: 'NOTICE-1',
    }, session.opaqueToken);
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.setting.jurisdiction).toBe('PA');
    expect(res.body.history.rateDecimal).toBe('0.035');

    const settings = await prisma.companyTaxSetting.findMany({ where: { companyId, taxKind: 'SUTA' } });
    expect(settings).toHaveLength(1);
  });
});