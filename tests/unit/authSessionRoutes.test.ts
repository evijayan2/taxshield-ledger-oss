import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import express from 'express';
import cookieParser from 'cookie-parser';
import { prisma } from '../../server/prisma.js';
import { authRouter } from '../../server/auth/routes.js';
import { createSession, validateSession, revokeSession, hashToken } from '../../server/auth/session.js';
import { hashPassword } from '../../server/auth/password.js';
import { SESSION_COOKIE_NAME } from '../../server/auth/middleware.js';

interface TestRequestResult {
  status: number;
  body: any;
  setCookie: string | null;
}

let server: http.Server;
let baseUrl = '';
let suffix = '';
let companyId = '';
let ownerEmail = '';
let ownerUserId = '';
let ownerMembershipId = '';
let inactiveEmail = '';
let inactiveUserId = '';
let inactiveMembershipId = '';
let wrongPasswordEmail = '';
let wrongPasswordUserId = '';
let employeeEmail = '';
let employeeUserId = '';
let employeeMembershipId = '';

async function makeCompany(): Promise<string> {
  const company = await prisma.company.create({
    data: {
      name: `Session Routes LLC ${suffix}`,
      ein: '12-3456789',
      stateTaxId: '12345678',
      address: '1 Main St',
      city: 'Philadelphia',
      state: 'PA',
      zip: '19103',
      ownerName: 'Owner',
      ownerEmail: `owner_${suffix}@session.tax`,
    },
  });
  return company.id;
}

async function makeUser(
  email: string,
  membershipStatus: 'ACTIVE' | 'DEACTIVATED'
): Promise<{ userId: string; membershipId: string }> {
  const user = await prisma.user.create({
    data: {
      email,
      displayName: 'Session User',
      isActive: true,
      credential: { create: { passwordHash: await hashPassword('TestPass2026!') } },
      memberships: {
        create: {
          companyId,
          role: 'EMPLOYEE',
          status: membershipStatus,
          acceptedAt: membershipStatus === 'ACTIVE' ? new Date() : null,
        },
      },
    },
    include: { memberships: true },
  });
  return { userId: user.id, membershipId: user.memberships[0].id };
}

async function request(
  method: string,
  path: string,
  options: { body?: unknown; token?: string; cookie?: string } = {}
): Promise<TestRequestResult> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.cookie) headers.Cookie = `${SESSION_COOKIE_NAME}=${options.cookie}`;

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body, setCookie: res.headers.get('set-cookie') };
}

function tokenFromSetCookie(setCookie: string | null): string | null {
  if (!setCookie) return null;
  const match = setCookie.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  return match ? decodeURIComponent(match[1]) : null;
}

describe('H14a auth session routes', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    companyId = await makeCompany();

    ownerEmail = `owner_${suffix}@session.tax`;
    const owner = await makeUser(ownerEmail, 'ACTIVE');
    ownerUserId = owner.userId;
    ownerMembershipId = owner.membershipId;

    inactiveEmail = `inactive_${suffix}@session.tax`;
    const inactive = await makeUser(inactiveEmail, 'DEACTIVATED');
    inactiveUserId = inactive.userId;
    inactiveMembershipId = inactive.membershipId;

    wrongPasswordEmail = `wrong_${suffix}@session.tax`;
    const wrongUser = await prisma.user.create({
      data: {
        email: wrongPasswordEmail,
        isActive: true,
        credential: { create: { passwordHash: await hashPassword('CorrectPass2026!') } },
        memberships: {
          create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() },
        },
      },
    });
    wrongPasswordUserId = wrongUser.id;

    employeeEmail = `employee_${suffix}@session.tax`;
    const employee = await makeUser(employeeEmail, 'ACTIVE');
    employeeUserId = employee.userId;
    employeeMembershipId = employee.membershipId;
    await prisma.employee.create({
      data: {
        companyId,
        firstName: 'Inactive',
        lastName: 'Staff',
        email: employeeEmail,
        phone: '555-0100',
        ssnLastFour: '1234',
        payRate: 20,
        payFrequency: 'BI_WEEKLY',
        employmentType: 'W2_HOURLY',
        w4FilingStatus: 'SINGLE',
        isActive: false,
      },
    });

    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api/auth', authRouter);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (companyId) await prisma.company.deleteMany({ where: { id: companyId } });
    const emails = [ownerEmail, inactiveEmail, wrongPasswordEmail, employeeEmail].filter(Boolean);
    if (emails.length) await prisma.user.deleteMany({ where: { email: { in: emails } } });
    await prisma.$disconnect();
  });

  it('POST /login rejects missing email and password with 400', async () => {
    const res = await request('POST', '/api/auth/login', { body: { email: ownerEmail } });
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('POST /login rejects a wrong password with 401 and sets no cookie', async () => {
    const res = await request('POST', '/api/auth/login', {
      body: { email: wrongPasswordEmail, password: 'WrongPassword2026!' },
    });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('INVALID_CREDENTIALS');
    expect(res.setCookie).toBeNull();
    const sessionCount = await prisma.session.count({ where: { userId: wrongPasswordUserId } });
    expect(sessionCount).toBe(0);
  });

  it('POST /login rejects a user with only a DEACTIVATED membership with 403', async () => {
    const res = await request('POST', '/api/auth/login', {
      body: { email: inactiveEmail, password: 'TestPass2026!' },
    });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');
    expect(res.setCookie).toBeNull();
    const sessionCount = await prisma.session.count({ where: { userId: inactiveUserId } });
    expect(sessionCount).toBe(0);
  });

  it('POST /login returns 200, sets a session cookie, and binds the session to the membership', async () => {
    const res = await request('POST', '/api/auth/login', {
      body: { email: ownerEmail, password: 'TestPass2026!' },
    });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.membership.id).toBe(ownerMembershipId);
    expect(res.body.membership.companyId).toBe(companyId);

    expect(res.setCookie).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(res.setCookie).toContain('HttpOnly');
    const token = tokenFromSetCookie(res.setCookie);
    expect(token).toBeTruthy();

    const dbSession = await prisma.session.findUnique({
      where: { tokenHash: hashToken(token!) },
    });
    expect(dbSession?.membershipId).toBe(ownerMembershipId);
    expect(dbSession?.userId).toBe(ownerUserId);
  });

  it('GET /me returns 401 when no session token is sent', async () => {
    const res = await request('GET', '/api/auth/me');
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
  });

  it('GET /me returns 401 for an invalid session token', async () => {
    const res = await request('GET', '/api/auth/me', { token: 'not-a-real-token' });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('SESSION_INVALID');
  });

  it('GET /me returns 200 with a valid Bearer token and membership context', async () => {
    const { opaqueToken } = await createSession(ownerUserId, ownerMembershipId);
    const res = await request('GET', '/api/auth/me', { token: opaqueToken });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.user.id).toBe(ownerUserId);
    expect(res.body.membership.id).toBe(ownerMembershipId);
    expect(res.body.membership.companyId).toBe(companyId);
    expect(res.body.membership.role).toBe('EMPLOYEE');
    expect(res.body.isReadOnly).toBe(false);
  });

  it('GET /me returns 200 with a valid session cookie', async () => {
    const { opaqueToken } = await createSession(ownerUserId, ownerMembershipId);
    const res = await request('GET', '/api/auth/me', { cookie: opaqueToken });
    expect(res.status).toBe(200);
    expect(res.body.membership.id).toBe(ownerMembershipId);
  });

  it('GET /me returns isReadOnly true for an active employee with an inactive staff profile', async () => {
    const { opaqueToken } = await createSession(employeeUserId, employeeMembershipId);
    const res = await request('GET', '/api/auth/me', { token: opaqueToken });
    expect(res.status).toBe(200);
    expect(res.body.membership.status).toBe('ACTIVE');
    expect(res.body.employeeProfile.email).toBe(employeeEmail);
    expect(res.body.isReadOnly).toBe(true);
  });

  it('GET /me returns 401 for a revoked session', async () => {
    const { opaqueToken } = await createSession(ownerUserId, ownerMembershipId);
    await revokeSession(opaqueToken);
    const res = await request('GET', '/api/auth/me', { token: opaqueToken });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('SESSION_INVALID');
  });

  it('GET /me returns 401 and revokes the session when its membership is deactivated', async () => {
    const { opaqueToken } = await createSession(ownerUserId, ownerMembershipId);
    await prisma.companyMembership.update({
      where: { id: ownerMembershipId },
      data: { status: 'DEACTIVATED' },
    });

    const res = await request('GET', '/api/auth/me', { token: opaqueToken });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');

    const dbSession = await prisma.session.findUnique({ where: { tokenHash: hashToken(opaqueToken) } });
    expect(dbSession?.revokedAt).not.toBeNull();
    expect(await validateSession(opaqueToken)).toBeNull();

    await prisma.companyMembership.update({
      where: { id: ownerMembershipId },
      data: { status: 'ACTIVE' },
    });
  });

  it('POST /logout revokes the cookie session and clears the cookie', async () => {
    const login = await request('POST', '/api/auth/login', {
      body: { email: ownerEmail, password: 'TestPass2026!' },
    });
    const token = tokenFromSetCookie(login.setCookie);
    expect(token).toBeTruthy();

    const logout = await request('POST', '/api/auth/logout', { cookie: token! });
    expect(logout.status).toBe(200);
    expect(logout.body.success).toBe(true);
    expect(logout.setCookie).toContain(`${SESSION_COOKIE_NAME}=;`);
    expect(await validateSession(token!)).toBeNull();

    const me = await request('GET', '/api/auth/me', { token: token! });
    expect(me.status).toBe(401);
    expect(me.body.code).toBe('SESSION_INVALID');
  });

  it('POST /logout succeeds without a token', async () => {
    const res = await request('POST', '/api/auth/logout');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });
});
