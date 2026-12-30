import crypto from 'crypto';
import { prisma } from '../prisma.js';

export const DEFAULT_SESSION_DURATION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export function hashToken(opaqueToken: string): string {
  return crypto.createHash('sha256').update(opaqueToken).digest('hex');
}

export function generateOpaqueToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export interface AuthenticatedUserSession {
  user: {
    id: string;
    email: string;
    displayName: string | null;
    isActive: boolean;
  };
  session: {
    id: string;
    expiresAt: Date;
    createdAt: Date;
  };
  membership: {
    id: string;
    companyId: string;
    role: 'OWNER' | 'EMPLOYEE';
    status: 'ACTIVE' | 'INVITED' | 'DEACTIVATED';
  } | null;
}

/**
 * Creates a new session bound to one ACTIVE company membership for the user.
 */
export async function createSession(
  userId: string,
  membershipId: string,
  expiresInMs: number = DEFAULT_SESSION_DURATION_MS
): Promise<{ opaqueToken: string; sessionId: string; expiresAt: Date }> {
  if (!userId || !membershipId) {
    throw new Error('INVALID_MEMBERSHIP');
  }

  const membership = await prisma.companyMembership.findFirst({
    where: { id: membershipId, userId, status: 'ACTIVE' },
    select: { id: true },
  });
  if (!membership) {
    throw new Error('INVALID_MEMBERSHIP');
  }

  const opaqueToken = generateOpaqueToken();
  const tokenHash = hashToken(opaqueToken);
  const expiresAt = new Date(Date.now() + expiresInMs);

  const session = await prisma.session.create({
    data: {
      userId,
      membershipId: membership.id,
      tokenHash,
      expiresAt,
    },
  });

  return {
    opaqueToken,
    sessionId: session.id,
    expiresAt,
  };
}

/**
 * Validates an opaque session token, checks expiry, revocation, and active user status.
 */
export async function validateSession(opaqueToken: string): Promise<AuthenticatedUserSession | null> {
  if (!opaqueToken || typeof opaqueToken !== 'string') {
    return null;
  }

  const tokenHash = hashToken(opaqueToken);

  const session = await prisma.session.findUnique({
    where: { tokenHash },
    include: {
      user: true,
      membership: true,
    },
  });

  if (!session) {
    return null;
  }

  // Check if session is revoked
  if (session.revokedAt) {
    return null;
  }

  // Check if session is expired
  if (session.expiresAt.getTime() <= Date.now()) {
    return null;
  }

  // Check if user is active
  if (!session.user || !session.user.isActive) {
    return null;
  }

  const boundMembership = session.membership;
  if (!boundMembership || boundMembership.userId !== session.userId) {
    // The bound membership is missing or belongs to another user.
    await prisma.session.updateMany({
      where: { id: session.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return null;
  }

  // Revoke sessions whose bound membership is no longer active.
  if (boundMembership.status !== 'ACTIVE') {
    await prisma.session.updateMany({
      where: { id: session.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return null;
  }

  // Update last seen timestamp asynchronously
  prisma.session.update({
    where: { id: session.id },
    data: { lastSeenAt: new Date() },
  }).catch((err) => {
    console.error('Failed to update session lastSeenAt:', err);
  });

  return {
    user: {
      id: session.user.id,
      email: session.user.email,
      displayName: session.user.displayName,
      isActive: session.user.isActive,
    },
    session: {
      id: session.id,
      expiresAt: session.expiresAt,
      createdAt: session.createdAt,
    },
    membership: {
      id: boundMembership.id,
      companyId: boundMembership.companyId,
      role: boundMembership.role,
      status: boundMembership.status,
    },
  };
}

/**
 * Revokes a session by its opaque token.
 */
export async function revokeSession(opaqueToken: string): Promise<void> {
  if (!opaqueToken) return;
  const tokenHash = hashToken(opaqueToken);

  await prisma.session.updateMany({
    where: { tokenHash, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

/**
 * Revokes all active sessions for a given user.
 */
export async function revokeAllUserSessions(userId: string): Promise<void> {
  await prisma.session.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}
