import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'node:http';
import express from 'express';
import cookieParser from 'cookie-parser';

const { sendMock } = vi.hoisted(() => ({ sendMock: vi.fn() }));
vi.mock('../../server/auth/email/index.js', () => ({
  getEmailProvider: () => ({ send: sendMock }),
}));

import { prisma } from '../../server/prisma.js';
import { authRouter } from '../../server/auth/routes.js';
import { hashPassword } from '../../server/auth/password.js';
import { createSession, hashToken } from '../../server/auth/session.js';

interface TestRequestResult { status: number; body: any; }

let server: http.Server;
let baseUrl = '';
let suffix = '';
let initialHash = '';
let companyId = '';
let companyName = '';
let otherCompanyId = '';
let ownerUserId = '';
let ownerMembershipId = '';
let employeeEmail = '';
let employeeUserId = '';
let employeeMembershipId = '';
let inactiveOwnerUserId = '';
let inactiveOwnerMembershipId = '';
let inactiveOwnerToken = '';
let otherUserEmail = '';
let otherUserId = '';
const fixedUserIds: string[] = [];

async function postInvite(body: unknown, token?: string): Promise<TestRequestResult> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}/api/auth/invite`, {
    method: 'POST', headers, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function tokenFromEmail(): string {
  const sent = sendMock.mock.calls[sendMock.mock.calls.length - 1][0];
  const match = String(sent.textBody).match(/token=([^&\s]+)/);
  if (!match) throw new Error('Reset token missing from email body');
  return decodeURIComponent(match[1]);
}

async function createUser(email: string, displayName: string, company: string, role: 'OWNER' | 'EMPLOYEE') {
  const user = await prisma.user.create({
    data: {
      email,
      displayName,
      isActive: true,
      credential: { create: { passwordHash: initialHash } },
      memberships: { create: { companyId: company, role, status: 'ACTIVE', acceptedAt: new Date() } },
    },
    include: { memberships: true },
  });
  fixedUserIds.push(user.id);
  return { userId: user.id, membershipId: user.memberships[0].id };
}

describe('H14d employee invite route', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    initialHash = await hashPassword('InitialPass2026!');
    companyName = `Invite Route LLC ${suffix}`;
    const makeCompany = (name: string) => ({
      name, ein: '44-5566778', stateTaxId: '44556677', address: '4 Main St',
      city: 'Philadelphia', state: 'PA', zip: '19103', ownerName: 'Owner',
      ownerEmail: `owner_${name}_${suffix}@invite.tax`,
    });
    companyId = (await prisma.company.create({ data: makeCompany(companyName) })).id;
    otherCompanyId = (await prisma.company.create({ data: makeCompany('Other Invite LLC') })).id;

    const owner = await createUser(`owner_${suffix}@invite.tax`, 'Owner User', companyId, 'OWNER');
    ownerUserId = owner.userId;
    ownerMembershipId = owner.membershipId;

    employeeEmail = `employee_${suffix}@invite.tax`;
    const employee = await createUser(employeeEmail, 'Employee User', companyId, 'EMPLOYEE');
    employeeUserId = employee.userId;
    employeeMembershipId = employee.membershipId;

    otherUserEmail = `other_${suffix}@invite.tax`;
    otherUserId = (await createUser(otherUserEmail, 'Other Company User', otherCompanyId, 'EMPLOYEE')).userId;

    const inactiveOwner = await prisma.user.create({
      data: {
        email: `inactive_employee_${suffix}@invite.tax`,
        displayName: 'Inactive Owner',
        isActive: true,
        credential: { create: { passwordHash: initialHash } },
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    inactiveOwnerUserId = inactiveOwner.id;
    inactiveOwnerMembershipId = inactiveOwner.memberships[0].id;
    fixedUserIds.push(inactiveOwner.id);
    const inactiveSession = await createSession(inactiveOwnerUserId, inactiveOwnerMembershipId);
    inactiveOwnerToken = inactiveSession.opaqueToken;
    await prisma.companyMembership.update({ where: { id: inactiveOwnerMembershipId }, data: { status: 'DEACTIVATED' } });

    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api/auth', authRouter);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  beforeEach(async () => {
    sendMock.mockReset();
    await prisma.passwordResetToken.deleteMany({
      where: { userId: { in: [ownerUserId, employeeUserId, otherUserId] } },
    });
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (companyId) await prisma.company.deleteMany({ where: { id: companyId } });
    if (otherCompanyId) await prisma.company.deleteMany({ where: { id: otherCompanyId } });
    if (fixedUserIds.length) await prisma.user.deleteMany({ where: { id: { in: fixedUserIds } } });
    await prisma.user.deleteMany({ where: { email: { contains: suffix } } });
    await prisma.$disconnect();
  });

  it('rejects a request without a token with 401', async () => {
    const res = await postInvite({ email: `new_${suffix}@invite.tax` });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('rejects an employee caller with 403', async () => {
    const { opaqueToken } = await createSession(employeeUserId, employeeMembershipId);
    const res = await postInvite({ email: `new_${suffix}@invite.tax` }, opaqueToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('INSUFFICIENT_PERMISSIONS');
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('rejects an inactive owner with 403', async () => {
    const res = await postInvite({ email: `new_${suffix}@invite.tax` }, inactiveOwnerToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('rejects missing or invalid email with 400', async () => {
    const owner = await createSession(ownerUserId, ownerMembershipId);
    for (const email of [undefined, '', 'not-an-email']) {
      const res = await postInvite({ email }, owner.opaqueToken);
      expect(res.status).toBe(400);
    }
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('rejects an email that is already an active member of the company', async () => {
    const owner = await createSession(ownerUserId, ownerMembershipId);
    const res = await postInvite({ email: employeeEmail }, owner.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('already an active member');
    expect(sendMock).not.toHaveBeenCalled();
    expect(await prisma.passwordResetToken.count({ where: { userId: employeeUserId } })).toBe(0);
  });

  it('invites a new email with an INVITED membership, seven-day token, and email link', async () => {
    const owner = await createSession(ownerUserId, ownerMembershipId);
    const newEmail = `brand_new_${suffix}@invite.tax`;
    const before = Date.now();
    const res = await postInvite(
      { email: `  ${newEmail.toUpperCase()}  `, displayName: '  New Hire  ' },
      owner.opaqueToken
    );
    const after = Date.now();
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.message).toContain(newEmail);

    const user = await prisma.user.findUnique({
      where: { email: newEmail }, include: { memberships: true, credential: true },
    });
    expect(user?.displayName).toBe('New Hire');
    expect(user?.isActive).toBe(true);
    expect(user?.credential).toBeNull();
    expect(user?.memberships).toHaveLength(1);
    expect(user?.memberships[0].companyId).toBe(companyId);
    expect(user?.memberships[0].role).toBe('EMPLOYEE');
    expect(user?.memberships[0].status).toBe('INVITED');
    expect(user?.memberships[0].invitedBy).toBe(ownerUserId);

    const tokens = await prisma.passwordResetToken.findMany({ where: { userId: user!.id } });
    expect(tokens).toHaveLength(1);
    expect(tokens[0].purpose).toBe('INVITE');
    expect(tokens[0].companyId).toBe(companyId);
    expect(tokens[0].invitedDisplayName).toBe('New Hire');
    expect(tokens[0].usedAt).toBeNull();
    expect(tokens[0].expiresAt.getTime()).toBeGreaterThan(before + 6 * 24 * 60 * 60 * 1000);
    expect(tokens[0].expiresAt.getTime()).toBeLessThanOrEqual(after + 7 * 24 * 60 * 60 * 1000);

    expect(sendMock).toHaveBeenCalledTimes(1);
    const sent = sendMock.mock.calls[0][0];
    expect(sent.to).toBe(newEmail);
    expect(sent.subject).toContain(companyName);
    expect(hashToken(tokenFromEmail())).toBe(tokens[0].tokenHash);
  });

  it('invites an existing user from another company without changing profile or credential', async () => {
    const owner = await createSession(ownerUserId, ownerMembershipId);
    const res = await postInvite({ email: otherUserEmail, displayName: 'Ignored Name' }, owner.opaqueToken);
    expect(res.status).toBe(200);

    const user = await prisma.user.findUnique({
      where: { id: otherUserId }, include: { memberships: true, credential: true },
    });
    expect(user?.displayName).toBe('Other Company User');
    expect(user?.credential?.passwordHash).toBe(initialHash);
    expect(user?.memberships).toHaveLength(2);
    const otherMembership = user?.memberships.find((m) => m.companyId === otherCompanyId);
    const newMembership = user?.memberships.find((m) => m.companyId === companyId);
    expect(otherMembership?.status).toBe('ACTIVE');
    expect(newMembership?.role).toBe('EMPLOYEE');
    expect(newMembership?.status).toBe('INVITED');

    const tokens = await prisma.passwordResetToken.findMany({ where: { userId: otherUserId } });
    expect(tokens).toHaveLength(1);
    expect(tokens[0].purpose).toBe('INVITE');
    expect(tokens[0].companyId).toBe(companyId);
    expect(hashToken(tokenFromEmail())).toBe(tokens[0].tokenHash);
  });

  it('re-invites an INVITED user without duplicating the membership and adds one token', async () => {
    const owner = await createSession(ownerUserId, ownerMembershipId);
    const email = `repeat_${suffix}@invite.tax`;
    const first = await postInvite({ email, displayName: 'Repeat User' }, owner.opaqueToken);
    expect(first.status).toBe(200);
    const user = await prisma.user.findUnique({ where: { email }, include: { memberships: true } });
    const firstTokens = await prisma.passwordResetToken.findMany({ where: { userId: user!.id } });
    expect(firstTokens).toHaveLength(1);

    const second = await postInvite({ email }, owner.opaqueToken);
    expect(second.status).toBe(200);

    const afterUser = await prisma.user.findUnique({ where: { email }, include: { memberships: true } });
    expect(afterUser?.memberships).toHaveLength(1);
    expect(afterUser?.memberships[0].status).toBe('INVITED');
    const afterTokens = await prisma.passwordResetToken.findMany({ where: { userId: user!.id } });
    expect(afterTokens).toHaveLength(2);
    expect(afterTokens.some((t) => t.tokenHash === firstTokens[0].tokenHash)).toBe(true);
    expect(afterTokens.some((t) => t.tokenHash === hashToken(tokenFromEmail()))).toBe(true);
    expect(sendMock).toHaveBeenCalledTimes(2);
  });
});
