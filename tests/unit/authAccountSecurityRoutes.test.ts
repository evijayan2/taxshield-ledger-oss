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
import { hashPassword, verifyPassword } from '../../server/auth/password.js';
import { createSession, validateSession, generateOpaqueToken, hashToken } from '../../server/auth/session.js';
import { SESSION_COOKIE_NAME } from '../../server/auth/middleware.js';

interface TestRequestResult { status: number; body: any; setCookie: string | null; }

const INITIAL_PASSWORD = 'InitialPass2026!';
let server: http.Server;
let baseUrl = '';
let suffix = '';
let initialHash = '';
let companyId = '';
let otherCompanyId = '';
let ownerEmail = '';
let ownerUserId = '';
let ownerMembershipId = '';
let employeeEmail = '';
let employeeUserId = '';
let employeeMembershipId = '';
let otherUserEmail = '';
let otherUserId = '';
let inactiveUserId = '';
let inactiveMembershipId = '';
let inactiveToken = '';
const userIds: string[] = [];

async function post(path: string, body: unknown, token?: string): Promise<TestRequestResult> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const parsed = await res.json().catch(() => null);
  return { status: res.status, body: parsed, setCookie: res.headers.get('set-cookie') };
}

async function createUser(email: string, displayName: string, role: 'OWNER' | 'EMPLOYEE', company: string) {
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
  userIds.push(user.id);
  return { userId: user.id, membershipId: user.memberships[0].id };
}

async function createResetToken(userId: string, purpose: 'PASSWORD_RESET' | 'INVITE') {
  const rawToken = generateOpaqueToken();
  await prisma.passwordResetToken.create({
    data: {
      userId,
      tokenHash: hashToken(rawToken),
      purpose,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      ...(purpose === 'INVITE' ? { companyId } : {}),
    },
  });
  return rawToken;
}

describe('H14c account security routes', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    initialHash = await hashPassword(INITIAL_PASSWORD);
    const companyData = (name: string) => ({
      name, ein: '11-2233445', stateTaxId: '11223344', address: '3 Main St',
      city: 'Philadelphia', state: 'PA', zip: '19103', ownerName: 'Owner',
      ownerEmail: `company_${name}_${suffix}@account.tax`,
    });
    companyId = (await prisma.company.create({ data: companyData('AccountA') })).id;
    otherCompanyId = (await prisma.company.create({ data: companyData('AccountB') })).id;

    ownerEmail = `owner_${suffix}@account.tax`;
    const owner = await createUser(ownerEmail, 'Owner User', 'OWNER', companyId);
    ownerUserId = owner.userId;
    ownerMembershipId = owner.membershipId;

    employeeEmail = `employee_${suffix}@account.tax`;
    const employee = await createUser(employeeEmail, 'Employee User', 'EMPLOYEE', companyId);
    employeeUserId = employee.userId;
    employeeMembershipId = employee.membershipId;

    otherUserEmail = `other_${suffix}@account.tax`;
    otherUserId = (await createUser(otherUserEmail, 'Other User', 'EMPLOYEE', otherCompanyId)).userId;

    const inactiveUser = await createUser(`inactive_${suffix}@account.tax`, 'Inactive User', 'EMPLOYEE', companyId);
    inactiveUserId = inactiveUser.userId;
    inactiveMembershipId = inactiveUser.membershipId;
    const inactiveSession = await createSession(inactiveUserId, inactiveMembershipId);
    inactiveToken = inactiveSession.opaqueToken;
    await prisma.companyMembership.update({ where: { id: inactiveMembershipId }, data: { status: 'DEACTIVATED' } });

    await prisma.company.update({ where: { id: companyId }, data: { ownerEmail } });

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
    await prisma.user.update({ where: { id: ownerUserId }, data: { email: ownerEmail, displayName: 'Owner User' } });
    await prisma.user.update({ where: { id: employeeUserId }, data: { email: employeeEmail, displayName: 'Employee User' } });
    await prisma.company.update({ where: { id: companyId }, data: { ownerEmail } });
    await prisma.passwordCredential.updateMany({
      where: { userId: { in: [ownerUserId, employeeUserId] } }, data: { passwordHash: initialHash },
    });
    const allUserIds = [ownerUserId, employeeUserId, otherUserId, inactiveUserId];
    await prisma.session.deleteMany({ where: { userId: { in: allUserIds } } });
    await prisma.passwordResetToken.deleteMany({ where: { userId: { in: allUserIds } } });
    await prisma.auditLogEntry.deleteMany({ where: { companyId } });
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (companyId) await prisma.company.deleteMany({ where: { id: companyId } });
    if (otherCompanyId) await prisma.company.deleteMany({ where: { id: otherCompanyId } });
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  it('update-credentials rejects requests without a token with 401', async () => {
    const res = await post('/api/auth/update-credentials', { currentPassword: INITIAL_PASSWORD, displayName: 'X' });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
  });

  it('update-credentials rejects an inactive membership with 403', async () => {
    await prisma.companyMembership.update({ where: { id: inactiveMembershipId }, data: { status: 'ACTIVE' } });
    const { opaqueToken } = await createSession(inactiveUserId, inactiveMembershipId);
    await prisma.companyMembership.update({ where: { id: inactiveMembershipId }, data: { status: 'DEACTIVATED' } });
    const res = await post('/api/auth/update-credentials', { currentPassword: INITIAL_PASSWORD, displayName: 'X' }, opaqueToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');
  });

  it('update-credentials requires current password and at least one update', async () => {
    const { opaqueToken } = await createSession(ownerUserId, ownerMembershipId);
    const missingCurrent = await post('/api/auth/update-credentials', { displayName: 'New Name' }, opaqueToken);
    expect(missingCurrent.status).toBe(400);
    const noUpdates = await post('/api/auth/update-credentials', { currentPassword: INITIAL_PASSWORD }, opaqueToken);
    expect(noUpdates.status).toBe(400);
    expect(noUpdates.body.error).toContain('No new credential updates');
  });

  it('update-credentials rejects a wrong current password with 401', async () => {
    const { opaqueToken } = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/auth/update-credentials', {
      currentPassword: 'WrongPassword2026!', displayName: 'New Name',
    }, opaqueToken);
    expect(res.status).toBe(401);
  });

  it('update-credentials rejects an invalid new email with 400', async () => {
    const { opaqueToken } = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/auth/update-credentials', {
      currentPassword: INITIAL_PASSWORD, newEmail: 'not-an-email',
    }, opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('valid email');
  });

  it('update-credentials forbids an employee from changing their email', async () => {
    const { opaqueToken } = await createSession(employeeUserId, employeeMembershipId);
    const res = await post('/api/auth/update-credentials', {
      currentPassword: INITIAL_PASSWORD, newEmail: `blocked_${suffix}@account.tax`,
    }, opaqueToken);
    expect(res.status).toBe(403);
    expect(res.body.error).toContain('managed by company administration');
  });

  it('update-credentials rejects an owner email already used by another account with 409', async () => {
    const { opaqueToken } = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/auth/update-credentials', {
      currentPassword: INITIAL_PASSWORD, newEmail: employeeEmail,
    }, opaqueToken);
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('already exists');
  });

  it('update-credentials lets an owner change email and display name, updates company, and masks audit data', async () => {
    const { opaqueToken } = await createSession(ownerUserId, ownerMembershipId);
    const newEmail = `owner_new_${suffix}@account.tax`;
    const res = await post('/api/auth/update-credentials', {
      currentPassword: INITIAL_PASSWORD, newEmail: ` ${newEmail.toUpperCase()} `, displayName: '  New Owner Name  ',
    }, opaqueToken);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.user.email).toBe(newEmail);
    expect(res.body.user.displayName).toBe('New Owner Name');

    const user = await prisma.user.findUnique({ where: { id: ownerUserId } });
    expect(user?.email).toBe(newEmail);
    expect(user?.displayName).toBe('New Owner Name');
    const company = await prisma.company.findUnique({ where: { id: companyId } });
    expect(company?.ownerEmail).toBe(newEmail);

    const audit = await prisma.auditLogEntry.findFirst({
      where: { companyId, entityType: 'OWNER_CREDENTIALS_UPDATE' },
    });
    expect(audit?.entityId).toBe(ownerUserId);
    expect((audit?.previousState as any)?.emailMasked).toBe(`ow***@account.tax`);
    expect((audit?.newState as any)?.emailMasked).toBe(`ow***@account.tax`);
    expect(JSON.stringify(audit?.previousState)).not.toContain(ownerEmail);
    expect(JSON.stringify(audit?.newState)).not.toContain(newEmail);
  });

  it('update-credentials validates new password length and confirmation match', async () => {
    const { opaqueToken } = await createSession(ownerUserId, ownerMembershipId);
    const short = await post('/api/auth/update-credentials', {
      currentPassword: INITIAL_PASSWORD, newPassword: 'short',
    }, opaqueToken);
    expect(short.status).toBe(400);
    const mismatch = await post('/api/auth/update-credentials', {
      currentPassword: INITIAL_PASSWORD, newPassword: 'NewPass2026!', confirmPassword: 'OtherPass2026!',
    }, opaqueToken);
    expect(mismatch.status).toBe(400);
  });

  it('update-credentials rotates the password, revokes old sessions, issues a new cookie, and audits the change', async () => {
    const oldSession = await createSession(ownerUserId, ownerMembershipId);
    const newPassword = 'NewOwnerPass2026!';
    const res = await post('/api/auth/update-credentials', {
      currentPassword: INITIAL_PASSWORD, newPassword, confirmPassword: newPassword,
    }, oldSession.opaqueToken);
    expect(res.status).toBe(200);
    expect(res.setCookie).toContain(`${SESSION_COOKIE_NAME}=`);

    const credential = await prisma.passwordCredential.findUnique({ where: { userId: ownerUserId } });
    expect(await verifyPassword(newPassword, credential!.passwordHash)).toBe(true);
    expect(await verifyPassword(INITIAL_PASSWORD, credential!.passwordHash)).toBe(false);
    expect(await validateSession(oldSession.opaqueToken)).toBeNull();

    const match = res.setCookie!.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
    const newToken = decodeURIComponent(match![1]);
    const session = await validateSession(newToken);
    expect(session?.membership?.id).toBe(ownerMembershipId);
    const audit = await prisma.auditLogEntry.findFirst({ where: { companyId, entityType: 'PASSWORD_CHANGE' } });
    expect(audit?.entityId).toBe(ownerUserId);
    expect((audit?.newState as any)?.passwordUpdated).toBe(true);
  });

  it('trigger-staff-reset requires auth and an owner role', async () => {
    const noAuth = await post('/api/auth/trigger-staff-reset', { email: employeeEmail });
    expect(noAuth.status).toBe(401);
    expect(noAuth.body.code).toBe('UNAUTHENTICATED');
    const employeeSession = await createSession(employeeUserId, employeeMembershipId);
    const forbidden = await post('/api/auth/trigger-staff-reset', { email: employeeEmail }, employeeSession.opaqueToken);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe('INSUFFICIENT_PERMISSIONS');
  });

  it('trigger-staff-reset validates employee email', async () => {
    const owner = await createSession(ownerUserId, ownerMembershipId);
    for (const email of [undefined, 'bad-email']) {
      const res = await post('/api/auth/trigger-staff-reset', { email }, owner.opaqueToken);
      expect(res.status).toBe(400);
    }
  });

  it('trigger-staff-reset returns 404 for a user outside the owner company', async () => {
    const owner = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/auth/trigger-staff-reset', { email: otherUserEmail }, owner.opaqueToken);
    expect(res.status).toBe(404);
    expect(await prisma.passwordResetToken.count({ where: { userId: otherUserId } })).toBe(0);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('trigger-staff-reset replaces reset tokens, keeps invites, emails a link, and writes an audit log', async () => {
    const owner = await createSession(ownerUserId, ownerMembershipId);
    const oldReset = await createResetToken(employeeUserId, 'PASSWORD_RESET');
    const invite = await createResetToken(employeeUserId, 'INVITE');

    const res = await post('/api/auth/trigger-staff-reset', { email: employeeEmail }, owner.opaqueToken);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    const tokens = await prisma.passwordResetToken.findMany({ where: { userId: employeeUserId } });
    expect(tokens).toHaveLength(2);
    expect(tokens.some((t) => t.tokenHash === hashToken(oldReset))).toBe(false);
    expect(tokens.some((t) => t.tokenHash === hashToken(invite))).toBe(true);
    const newReset = tokens.find((t) => t.purpose === 'PASSWORD_RESET');
    expect(newReset?.usedAt).toBeNull();
    expect(newReset!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 59 * 60 * 1000);

    expect(sendMock).toHaveBeenCalledTimes(1);
    const sent = sendMock.mock.calls[0][0];
    expect(sent.to).toBe(employeeEmail);
    const tokenMatch = String(sent.textBody).match(/token=([^&\s]+)/);
    expect(tokenMatch).toBeTruthy();
    expect(hashToken(decodeURIComponent(tokenMatch![1]))).toBe(newReset!.tokenHash);

    const audit = await prisma.auditLogEntry.findFirst({
      where: { companyId, entityType: 'STAFF_PASSWORD_RESET' } });
    expect(audit?.entityId).toBe(employeeUserId);
    expect(audit?.actorId).toBe(ownerUserId);
    expect((audit?.previousState as any)?.emailMasked).toBe(`em***@account.tax`);
    expect((audit?.newState as any)?.resetTokenIssued).toBe(true);
  });
});
