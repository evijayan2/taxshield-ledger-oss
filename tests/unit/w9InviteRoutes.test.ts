import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import crypto from 'node:crypto';
import { createServerApp } from '../../server.js';
import { prisma } from '../../server/prisma.js';
import { createSession } from '../../server/auth/session.js';

interface TestResult { status: number; body: any; }

let server: http.Server;
let baseUrl = '';
let suffix = '';
let companyId = '';
let companyName = '';
let otherCompanyId = '';
let ownerUserId = '';
let ownerMembershipId = '';
let employeeUserId = '';
let employeeMembershipId = '';
let inactiveOwnerUserId = '';
let inactiveOwnerMembershipId = '';
let inactiveOwnerToken = '';
let employeeId = '';
let otherEmployeeId = '';
const userIds: string[] = [];

async function post(path: string, body: unknown, token?: string): Promise<TestResult> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function get(path: string): Promise<TestResult> {
  const res = await fetch(`${baseUrl}${path}`);
  return { status: res.status, body: await res.json().catch(() => null) };
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

async function makeEmployee(company: string, email: string, first: string, last: string) {
  return prisma.employee.create({
    data: {
      companyId: company, firstName: first, lastName: last, email, phone: '555-0101',
      ssnLastFour: '1234', payRate: 25, payFrequency: 'BI_WEEKLY', employmentType: 'W2_HOURLY',
      w4FilingStatus: 'SINGLE',
    },
  });
}

async function makeW9Token(
  employee: string,
  options: { usedAt?: Date; expiresAt?: Date; rawToken?: string; contractorName?: string } = {}
) {
  const rawToken = options.rawToken ?? crypto.randomBytes(32).toString('hex');
  await prisma.w9InviteToken.create({
    data: {
      tokenHash: sha256(rawToken),
      companyId,
      employeeId: employee,
      contractorName: options.contractorName ?? 'Contractor Name',
      companyName,
      expiresAt: options.expiresAt ?? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      usedAt: options.usedAt,
    },
  });
  return rawToken;
}

describe('H14g W-9 invite and verification routes', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    companyName = `W9 Routes LLC ${suffix}`;
    const makeCompany = (name: string) => ({
      name, ein: '66-7788991', stateTaxId: '66778899', address: '7 Main St',
      city: 'Philadelphia', state: 'PA', zip: '19103', ownerName: 'Owner',
      ownerEmail: `owner_${name.replace(/\W/g, '')}_${suffix}@w9.tax`,
    });
    companyId = (await prisma.company.create({ data: makeCompany(companyName) })).id;
    otherCompanyId = (await prisma.company.create({ data: makeCompany('W9 Other LLC') })).id;

    const owner = await prisma.user.create({
      data: {
        email: `owner_${suffix}@w9.tax`, displayName: 'Owner', isActive: true,
        memberships: { create: { companyId, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    ownerUserId = owner.id;
    ownerMembershipId = owner.memberships[0].id;
    userIds.push(owner.id);

    const employeeUser = await prisma.user.create({
      data: {
        email: `employee_${suffix}@w9.tax`, displayName: 'Employee', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    employeeUserId = employeeUser.id;
    employeeMembershipId = employeeUser.memberships[0].id;
    userIds.push(employeeUser.id);

    const inactiveOwner = await prisma.user.create({
      data: {
        email: `inactive_employee_${suffix}@w9.tax`, displayName: 'Inactive Owner', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    inactiveOwnerUserId = inactiveOwner.id;
    inactiveOwnerMembershipId = inactiveOwner.memberships[0].id;
    userIds.push(inactiveOwner.id);
    const inactiveSession = await createSession(inactiveOwnerUserId, inactiveOwnerMembershipId);
    inactiveOwnerToken = inactiveSession.opaqueToken;
    await prisma.companyMembership.update({ where: { id: inactiveOwnerMembershipId }, data: { status: 'DEACTIVATED' } });

    employeeId = (await makeEmployee(companyId, `worker_${suffix}@w9.tax`, 'Work', 'Er')).id;
    otherEmployeeId = (await makeEmployee(otherCompanyId, `other_${suffix}@w9.tax`, 'Other', 'Worker')).id;

    server = http.createServer(createServerApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (companyId) await prisma.company.deleteMany({ where: { id: companyId } });
    if (otherCompanyId) await prisma.company.deleteMany({ where: { id: otherCompanyId } });
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  it('invite-w9 rejects a request without a token with 401', async () => {
    const res = await post('/api/contractors/invite-w9', { employeeId });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
  });

  it('invite-w9 forbids an employee caller with 403', async () => {
    const session = await createSession(employeeUserId, employeeMembershipId);
    const res = await post('/api/contractors/invite-w9', { employeeId }, session.opaqueToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('INSUFFICIENT_PERMISSIONS');
  });

  it('invite-w9 rejects an inactive owner with 403', async () => {
    const res = await post('/api/contractors/invite-w9', { employeeId }, inactiveOwnerToken);
    console.log('W9_INACTIVE_RES', res.status, JSON.stringify(res.body));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');
  });

  it('invite-w9 rejects missing or blank employeeId with 400', async () => {
    const owner = await createSession(ownerUserId, ownerMembershipId);
    for (const body of [{}, { employeeId: '' }, { employeeId: '   ' }]) {
      const res = await post('/api/contractors/invite-w9', body, owner.opaqueToken);
      expect(res.status).toBe(400);
    }
  });

  it('invite-w9 rejects an employeeId from another company with 404', async () => {
    const owner = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/contractors/invite-w9', { employeeId: otherEmployeeId }, owner.opaqueToken);
    expect(res.status).toBe(404);
    expect(res.body.error).toContain('not found in this company');
    expect(await prisma.w9InviteToken.count({ where: { employeeId: otherEmployeeId } })).toBe(0);
  });

  it('invite-w9 creates a seven-day token and an invite URL that matches its hash', async () => {
    const owner = await createSession(ownerUserId, ownerMembershipId);
    const before = Date.now();
    const res = await post('/api/contractors/invite-w9', {
      employeeId, contractorName: '  Custom Contractor  ',
    }, owner.opaqueToken);
    const after = Date.now();
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(res.body.inviteUrl).toContain('/onboard/w9');

    const record = await prisma.w9InviteToken.findUnique({ where: { tokenHash: res.body.tokenHash } });
    expect(record?.companyId).toBe(companyId);
    expect(record?.employeeId).toBe(employeeId);
    expect(record?.contractorName).toBe('Custom Contractor');
    expect(record?.companyName).toBe(companyName);
    expect(record?.usedAt).toBeNull();
    const expiry = record!.expiresAt.getTime();
    expect(expiry).toBeGreaterThan(before + 6 * 24 * 60 * 60 * 1000);
    expect(expiry).toBeLessThanOrEqual(after + 7 * 24 * 60 * 60 * 1000);
    expect(new Date(res.body.expiresAt).getTime()).toBe(expiry);
  });

  it('w9 verify rejects a missing token with 400', async () => {
    const res = await get('/api/onboard/w9/verify');
    expect(res.status).toBe(400);
    expect(res.body.valid).toBe(false);
  });

  it('w9 verify rejects an unknown token with 404', async () => {
    const res = await get('/api/onboard/w9/verify?token=unknown-token');
    expect(res.status).toBe(404);
    expect(res.body.valid).toBe(false);
  });

  it('w9 verify rejects used and expired tokens with 410', async () => {
    const used = await makeW9Token(employeeId, { usedAt: new Date() });
    const expired = await makeW9Token(employeeId, { expiresAt: new Date(Date.now() - 1000) });
    for (const token of [used, expired]) {
      const res = await get(`/api/onboard/w9/verify?token=${encodeURIComponent(token)}`);
      expect(res.status).toBe(410);
      expect(res.body.valid).toBe(false);
    }
  });

  it('w9 verify returns only contractor and company names for a valid token', async () => {
    const token = await makeW9Token(employeeId, { contractorName: 'Visible Contractor' });
    const res = await get(`/api/onboard/w9/verify?token=${encodeURIComponent(token)}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      valid: true,
      contractorName: 'Visible Contractor',
      companyName,
    });
    expect(JSON.stringify(res.body)).not.toContain(employeeId);
    expect(JSON.stringify(res.body)).not.toContain(companyId);
    expect(JSON.stringify(res.body)).not.toContain(token);
  });
});
