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
import {
  createSession,
  validateSession,
  generateOpaqueToken,
  hashToken,
} from '../../server/auth/session.js';
import { SESSION_COOKIE_NAME } from '../../server/auth/middleware.js';

interface TestRequestResult {
  status: number;
  body: any;
  setCookie: string | null;
}

const INITIAL_PASSWORD = 'InitialPass2026!';

let server: http.Server;
let baseUrl = '';
let suffix = '';
let companyId = '';
let requestUserId = '';
let requestEmail = '';
let confirmUserId = '';
let confirmEmail = '';
let confirmMembershipId = '';
let inactiveEmail = '';
let initialHash = '';

async function post(path: string, body: unknown, cookie?: string): Promise<TestRequestResult> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  const res = await fetch(`${baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  let parsed: any = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed, setCookie: res.headers.get('set-cookie') };
}

async function createUser(email: string, isActive: boolean, status: 'ACTIVE' | 'DEACTIVATED') {
  const user = await prisma.user.create({
    data: {
      email,
      displayName: 'Reset User',
      isActive,
      credential: { create: { passwordHash: initialHash } },
      memberships: {
        create: { companyId, role: 'EMPLOYEE', status, acceptedAt: status === 'ACTIVE' ? new Date() : null },
      },
    },
    include: { memberships: true },
  });
  return { userId: user.id, membershipId: user.memberships[0].id };
}

async function createResetToken(
  userId: string,
  options: { purpose?: 'PASSWORD_RESET' | 'INVITE'; expiresAt?: Date; usedAt?: Date } = {}
) {
  const rawToken = generateOpaqueToken();
  await prisma.passwordResetToken.create({
    data: {
      userId,
      tokenHash: hashToken(rawToken),
      purpose: options.purpose ?? 'PASSWORD_RESET',
      expiresAt: options.expiresAt ?? new Date(Date.now() + 60 * 60 * 1000),
      usedAt: options.usedAt,
      ...(options.purpose === 'INVITE' ? { companyId } : {}),
    },
  });
  return rawToken;
}

describe('H14b password reset routes', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    initialHash = await hashPassword(INITIAL_PASSWORD);

    const company = await prisma.company.create({
      data: {
        name: `Reset Routes LLC ${suffix}`,
        ein: '98-7654321',
        stateTaxId: '87654321',
        address: '2 Main St',
        city: 'Philadelphia',
        state: 'PA',
        zip: '19103',
        ownerName: 'Owner',
        ownerEmail: `owner_${suffix}@reset.tax`,
      },
    });
    companyId = company.id;

    requestEmail = `requester_${suffix}@reset.tax`;
    requestUserId = (await createUser(requestEmail, true, 'ACTIVE')).userId;

    confirmEmail = `confirm_${suffix}@reset.tax`;
    const confirmUser = await createUser(confirmEmail, true, 'ACTIVE');
    confirmUserId = confirmUser.userId;
    confirmMembershipId = confirmUser.membershipId;

    inactiveEmail = `inactive_${suffix}@reset.tax`;
    await createUser(inactiveEmail, false, 'DEACTIVATED');

    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api/auth', authRouter);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  beforeEach(async () => {
    sendMock.mockReset();
    await prisma.passwordResetToken.deleteMany({ where: { userId: { in: [requestUserId, confirmUserId] } } });
    await prisma.passwordCredential.update({
      where: { userId: confirmUserId },
      data: { passwordHash: initialHash },
    });
    await prisma.session.deleteMany({ where: { userId: confirmUserId } });
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (companyId) await prisma.company.deleteMany({ where: { id: companyId } });
    const emails = [requestEmail, confirmEmail, inactiveEmail].filter(Boolean);
    if (emails.length) await prisma.user.deleteMany({ where: { email: { in: emails } } });
    await prisma.$disconnect();
  });

  it('reset-request returns generic success for missing or invalid email and creates no token', async () => {
    for (const email of [undefined, '', 'not-an-email']) {
      const res = await post('/api/auth/reset-request', { email });
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    }
    expect(await prisma.passwordResetToken.count({ where: { userId: requestUserId } })).toBe(0);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('reset-request returns generic success for unknown or inactive users and sends no email', async () => {
    for (const email of [`unknown_${suffix}@reset.tax`, inactiveEmail]) {
      const res = await post('/api/auth/reset-request', { email });
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    }
    expect(await prisma.passwordResetToken.count({ where: { userId: requestUserId } })).toBe(0);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('reset-request creates one PASSWORD_RESET token and emails a working link for an active user', async () => {
    const before = Date.now();
    const res = await post('/api/auth/reset-request', { email: ` ${requestEmail.toUpperCase()} ` });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    const tokens = await prisma.passwordResetToken.findMany({ where: { userId: requestUserId } });
    expect(tokens).toHaveLength(1);
    expect(tokens[0].purpose).toBe('PASSWORD_RESET');
    expect(tokens[0].usedAt).toBeNull();
    const expiry = tokens[0].expiresAt.getTime();
    expect(expiry).toBeGreaterThan(before + 59 * 60 * 1000);
    expect(expiry).toBeLessThanOrEqual(before + 61 * 60 * 1000);

    expect(sendMock).toHaveBeenCalledTimes(1);
    const sent = sendMock.mock.calls[0][0];
    expect(sent.to).toBe(requestEmail);
    const match = String(sent.textBody).match(/token=([^&\s]+)/);
    expect(match).toBeTruthy();
    const rawToken = decodeURIComponent(match![1]);
    expect(hashToken(rawToken)).toBe(tokens[0].tokenHash);
  });

  it('reset-request replaces the old PASSWORD_RESET token but keeps INVITE tokens', async () => {
    const oldReset = await createResetToken(requestUserId);
    const invite = await createResetToken(requestUserId, { purpose: 'INVITE' });

    const res = await post('/api/auth/reset-request', { email: requestEmail });
    expect(res.status).toBe(200);

    const tokens = await prisma.passwordResetToken.findMany({ where: { userId: requestUserId } });
    expect(tokens).toHaveLength(2);
    expect(tokens.some((t) => t.tokenHash === hashToken(oldReset))).toBe(false);
    expect(tokens.some((t) => t.tokenHash === hashToken(invite))).toBe(true);
    expect(tokens.filter((t) => t.purpose === 'PASSWORD_RESET')).toHaveLength(1);
  });

  it('reset-confirm validates required fields, password length, and confirmation match', async () => {
    const token = await createResetToken(confirmUserId);
    const cases = [
      { newPassword: 'NewPass2026!' },
      { token, newPassword: 'short' },
      { token, newPassword: 'NewPass2026!', confirmPassword: 'DifferentPass2026!' },
    ];
    for (const body of cases) {
      const res = await post('/api/auth/reset-confirm', body);
      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    }
    const record = await prisma.passwordResetToken.findUnique({
      where: { tokenHash: hashToken(token) },
    });
    expect(record?.usedAt).toBeNull();
  });

  it('reset-confirm rejects invalid, expired, already-used, and non-reset tokens', async () => {
    const expired = await createResetToken(confirmUserId, { expiresAt: new Date(Date.now() - 1000) });
    const used = await createResetToken(confirmUserId, { usedAt: new Date() });
    const invite = await createResetToken(confirmUserId, { purpose: 'INVITE' });
    const tokens = [generateOpaqueToken(), expired, used, invite];

    for (const token of tokens) {
      const res = await post('/api/auth/reset-confirm', { token, newPassword: 'NewPass2026!' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('TOKEN_INVALID');
    }
    const credential = await prisma.passwordCredential.findUnique({ where: { userId: confirmUserId } });
    expect(credential?.passwordHash).toBe(initialHash);
  });

  it('reset-confirm updates the password, marks the token used, revokes sessions, and clears cookie', async () => {
    const token = await createResetToken(confirmUserId);
    const sessionA = await createSession(confirmUserId, confirmMembershipId);
    const sessionB = await createSession(confirmUserId, confirmMembershipId);
    const newPassword = 'BrandNewPass2026!';

    const res = await post(
      '/api/auth/reset-confirm',
      { token, newPassword, confirmPassword: newPassword },
      sessionA.opaqueToken
    );
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.email).toBe(confirmEmail);
    expect(res.setCookie).toContain(`${SESSION_COOKIE_NAME}=;`);

    const record = await prisma.passwordResetToken.findUnique({
      where: { tokenHash: hashToken(token) },
    });
    expect(record?.usedAt).not.toBeNull();
    const credential = await prisma.passwordCredential.findUnique({ where: { userId: confirmUserId } });
    expect(await verifyPassword(newPassword, credential!.passwordHash)).toBe(true);
    expect(await verifyPassword(INITIAL_PASSWORD, credential!.passwordHash)).toBe(false);

    expect(await validateSession(sessionA.opaqueToken)).toBeNull();
    expect(await validateSession(sessionB.opaqueToken)).toBeNull();
    const activeCount = await prisma.session.count({ where: { userId: confirmUserId, revokedAt: null } });
    expect(activeCount).toBe(0);
  });

  it('reset-confirm rejects a replayed token and does not change the password again', async () => {
    const token = await createResetToken(confirmUserId);
    const first = await post('/api/auth/reset-confirm', { token, newPassword: 'FirstNewPass2026!' });
    expect(first.status).toBe(200);
    const hashAfterFirst = (await prisma.passwordCredential.findUnique({
      where: { userId: confirmUserId },
    }))!.passwordHash;

    const second = await post('/api/auth/reset-confirm', { token, newPassword: 'SecondNewPass2026!' });
    expect(second.status).toBe(400);
    expect(second.body.code).toBe('TOKEN_INVALID');

    const credential = await prisma.passwordCredential.findUnique({ where: { userId: confirmUserId } });
    expect(credential?.passwordHash).toBe(hashAfterFirst);
    expect(await verifyPassword('FirstNewPass2026!', credential!.passwordHash)).toBe(true);
    expect(await verifyPassword('SecondNewPass2026!', credential!.passwordHash)).toBe(false);
  });
});
