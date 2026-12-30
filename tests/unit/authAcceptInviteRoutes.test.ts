import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import express from 'express';
import cookieParser from 'cookie-parser';
import { prisma } from '../../server/prisma.js';
import { authRouter } from '../../server/auth/routes.js';
import { hashPassword, verifyPassword } from '../../server/auth/password.js';
import {
  validateSession,
  generateOpaqueToken,
  hashToken,
} from '../../server/auth/session.js';
import { SESSION_COOKIE_NAME } from '../../server/auth/middleware.js';

interface InviteResult { status: number; body: any; setCookie: string | null; }

let server: http.Server;
let baseUrl = '';
let suffix = '';
let companyAId = '';
let companyBId = '';
let companyAName = '';
let initialHash = '';

async function postAccept(body: unknown): Promise<InviteResult> {
  const res = await fetch(`${baseUrl}/api/auth/accept-invite`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null), setCookie: res.headers.get('set-cookie') };
}

async function getDetails(token: string): Promise<InviteResult> {
  const res = await fetch(`${baseUrl}/api/auth/invitation-details?token=${encodeURIComponent(token)}`);
  return { status: res.status, body: await res.json().catch(() => null), setCookie: null };
}

async function createTestUser(
  email: string,
  options: { credential?: boolean; displayName?: string | null; companyId?: string; role?: 'OWNER' | 'EMPLOYEE' } = {}
) {
  const user = await prisma.user.create({
    data: {
      email,
      displayName: options.displayName === undefined ? 'Test User' : options.displayName,
      isActive: true,
      ...(options.credential === false ? {} : { credential: { create: { passwordHash: initialHash } } }),
    },
  });
  if (options.companyId) {
    await prisma.companyMembership.create({
      data: { userId: user.id, companyId: options.companyId, role: options.role ?? 'EMPLOYEE', status: 'INVITED' },
    });
  }
  return user;
}

async function createInviteToken(
  userId: string,
  options: { companyId?: string | null; expiresAt?: Date; usedAt?: Date; purpose?: 'INVITE' | 'PASSWORD_RESET'; rawToken?: string } = {}
) {
  const rawToken = options.rawToken ?? generateOpaqueToken();
  await prisma.passwordResetToken.create({
    data: {
      userId,
      tokenHash: hashToken(rawToken),
      purpose: options.purpose ?? 'INVITE',
      companyId: options.companyId === undefined ? companyAId : options.companyId,
      invitedDisplayName: 'Invited Name',
      expiresAt: options.expiresAt ?? new Date(Date.now() + 60 * 60 * 1000),
      usedAt: options.usedAt,
    },
  });
  return rawToken;
}

async function addMembership(userId: string, companyId: string, status: 'ACTIVE' | 'INVITED') {
  return prisma.companyMembership.create({
    data: {
      userId, companyId, role: 'EMPLOYEE', status,
      acceptedAt: status === 'ACTIVE' ? new Date() : null,
    },
  });
}

function tokenFromSetCookie(setCookie: string | null): string | null {
  if (!setCookie) return null;
  const match = setCookie.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  return match ? decodeURIComponent(match[1]) : null;
}

describe('H14e invitation acceptance edge cases', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    initialHash = await hashPassword('InitialPass2026!');
    companyAName = `Accept Invite A ${suffix}`;
    const makeCompany = (name: string) => ({
      name, ein: '55-6677889', stateTaxId: '55667788', address: '5 Main St',
      city: 'Philadelphia', state: 'PA', zip: '19103', ownerName: 'Owner',
      ownerEmail: `owner_${name.replace(/\W/g, '')}_${suffix}@accept.tax`,
    });
    companyAId = (await prisma.company.create({ data: makeCompany(companyAName) })).id;
    companyBId = (await prisma.company.create({ data: makeCompany('Accept Invite B') })).id;

    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api/auth', authRouter);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (companyAId) await prisma.company.deleteMany({ where: { id: companyAId } });
    if (companyBId) await prisma.company.deleteMany({ where: { id: companyBId } });
    await prisma.user.deleteMany({ where: { email: { contains: suffix } } });
    await prisma.$disconnect();
  });

  it('invitation-details rejects a PASSWORD_RESET token without leaking user data', async () => {
    const user = await createTestUser(`resetpurpose_${suffix}@accept.tax`, { displayName: 'Secret User' });
    const token = await createInviteToken(user.id, { purpose: 'PASSWORD_RESET' });
    const res = await getDetails(token);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('TOKEN_EXPIRED');
    expect(res.body.email).toBeUndefined();
    expect(res.body.displayName).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain(user.email);
  });

  it('invitation-details returns fallback data for an invite token with no invited membership', async () => {
    const user = await createTestUser(`nomember_${suffix}@accept.tax`, { displayName: null, credential: false });
    const token = await createInviteToken(user.id, { companyId: null });
    const res = await getDetails(token);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.email).toBe(user.email);
    expect(res.body.displayName).toBe('Invited Name');
    expect(res.body.companyName).toBe('TaxShield Ledger');
    expect(res.body.hasExistingAccount).toBe(false);
  });

  it('accept-invite rejects missing token or password with 400', async () => {
    const user = await createTestUser(`missing_${suffix}@accept.tax`);
    const token = await createInviteToken(user.id);
    for (const body of [{ password: 'NewPass2026!' }, { token }, {}]) {
      const res = await postAccept(body);
      expect(res.status).toBe(400);
    }
  });

  it('accept-invite validates new user password length and confirmation', async () => {
    const user = await createTestUser(`short_${suffix}@accept.tax`, { credential: false });
    const token = await createInviteToken(user.id);
    const short = await postAccept({ token, password: 'short' });
    expect(short.status).toBe(400);
    const mismatch = await postAccept({
      token, password: 'NewPass2026!', confirmPassword: 'OtherPass2026!',
    });
    expect(mismatch.status).toBe(400);
  });

  it('accept-invite rejects invalid, expired, used, wrong-purpose, and missing-company tokens', async () => {
    const user = await createTestUser(`badtokens_${suffix}@accept.tax`, { credential: false });
    const expired = await createInviteToken(user.id, { expiresAt: new Date(Date.now() - 1000) });
    const used = await createInviteToken(user.id, { usedAt: new Date() });
    const wrongPurpose = await createInviteToken(user.id, { purpose: 'PASSWORD_RESET' });
    const noCompany = await createInviteToken(user.id, { companyId: null });
    for (const token of [generateOpaqueToken(), expired, used, wrongPurpose, noCompany]) {
      const res = await postAccept({ token, password: 'NewPass2026!' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('TOKEN_INVALID');
    }
  });

  it('accept-invite rejects a wrong existing-user password and keeps the token unused', async () => {
    const user = await createTestUser(`existingwrong_${suffix}@accept.tax`);
    await addMembership(user.id, companyAId, 'INVITED');
    const token = await createInviteToken(user.id);
    const res = await postAccept({ token, password: 'WrongPassword2026!' });
    expect(res.status).toBe(401);
    expect(res.body.error).toContain('Incorrect password');

    const record = await prisma.passwordResetToken.findUnique({ where: { tokenHash: hashToken(token) } });
    expect(record?.usedAt).toBeNull();
    const membership = await prisma.companyMembership.findFirst({
      where: { userId: user.id, companyId: companyAId },
    });
    expect(membership?.status).toBe('INVITED');
  });

  it('accept-invite activates a new user membership, hashes the password, and binds a session cookie', async () => {
    const user = await createTestUser(`newaccept_${suffix}@accept.tax`, { credential: false, displayName: null });
    const membership = await addMembership(user.id, companyAId, 'INVITED');
    const token = await createInviteToken(user.id);
    const newPassword = 'BrandNewPass2026!';
    const res = await postAccept({ token, password: newPassword, confirmPassword: newPassword, displayName: '  New Name  ' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.membership.id).toBe(membership.id);
    expect(res.body.membership.companyId).toBe(companyAId);
    expect(res.body.membership.status).toBe('ACTIVE');

    const updatedUser = await prisma.user.findUnique({
      where: { id: user.id }, include: { credential: true },
    });
    expect(updatedUser?.displayName).toBe('New Name');
    expect(await verifyPassword(newPassword, updatedUser!.credential!.passwordHash)).toBe(true);
    const record = await prisma.passwordResetToken.findUnique({ where: { tokenHash: hashToken(token) } });
    expect(record?.usedAt).not.toBeNull();
    const updatedMembership = await prisma.companyMembership.findUnique({ where: { id: membership.id } });
    expect(updatedMembership?.status).toBe('ACTIVE');
    expect(updatedMembership?.acceptedAt).not.toBeNull();

    expect(res.setCookie).toContain(`${SESSION_COOKIE_NAME}=`);
    const sessionToken = tokenFromSetCookie(res.setCookie)!;
    const session = await validateSession(sessionToken);
    expect(session?.membership?.id).toBe(membership.id);
    expect(session?.membership?.companyId).toBe(companyAId);
  });

  it('accept-invite rejects a replayed token and does not create a new session or change credentials', async () => {
    const user = await createTestUser(`replay_${suffix}@accept.tax`, { credential: false });
    await addMembership(user.id, companyAId, 'INVITED');
    const token = await createInviteToken(user.id);
    const first = await postAccept({ token, password: 'FirstPass2026!' });
    expect(first.status).toBe(200);
    const hashAfterFirst = (await prisma.passwordCredential.findUnique({ where: { userId: user.id } }))!.passwordHash;

    const second = await postAccept({ token, password: 'SecondPass2026!' });
    expect(second.status).toBe(400);
    expect(second.body.code).toBe('TOKEN_INVALID');
    const credential = await prisma.passwordCredential.findUnique({ where: { userId: user.id } });
    expect(credential?.passwordHash).toBe(hashAfterFirst);
    expect(await prisma.session.count({ where: { userId: user.id } })).toBe(1);
  });

  it('accept-invite activates only the invited company while keeping an active membership elsewhere', async () => {
    const user = await createTestUser(`multicompany_${suffix}@accept.tax`);
    const otherMembership = await addMembership(user.id, companyBId, 'ACTIVE');
    const invitedMembership = await addMembership(user.id, companyAId, 'INVITED');
    const token = await createInviteToken(user.id);
    const res = await postAccept({ token, password: 'InitialPass2026!' });
    expect(res.status).toBe(200);
    expect(res.body.membership.id).toBe(invitedMembership.id);
    expect(res.body.membership.companyId).toBe(companyAId);

    const memberships = await prisma.companyMembership.findMany({ where: { userId: user.id } });
    const byId = new Map(memberships.map((m) => [m.id, m]));
    expect(byId.get(invitedMembership.id)?.status).toBe('ACTIVE');
    expect(byId.get(otherMembership.id)?.status).toBe('ACTIVE');
  });
});
