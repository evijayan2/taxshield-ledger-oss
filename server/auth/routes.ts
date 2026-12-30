import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { prisma } from '../prisma.js';
import { normalizeEmail, hashPassword, verifyPassword } from './password.js';
import {
  createSession,
  revokeSession,
  revokeAllUserSessions,
  hashToken,
  generateOpaqueToken,
} from './session.js';
import {
  requireAuth,
  requireOwner,
  extractSessionToken,
  SESSION_COOKIE_NAME,
  AuthenticatedRequest,
} from './middleware.js';
import {
  loginLimiter,
  resetLimiter,
  inviteLimiter,
  bootstrapLimiter,
  staffResetLimiter,
  credentialUpdateLimiter,
} from './rateLimiter.js';
import { getEmailProvider } from './email/index.js';
import { SUPPORTED_STATES } from '../../src/utils/supportedStates.js';
import { isValidEin, isValidEmail, isValidZipCode } from '../../src/utils/validators.js';
import { recordAuditLog } from '../../src/lib/audit.js';

export const authRouter = Router();

const ALLOWED_PAY_FREQUENCIES = new Set(['WEEKLY', 'BI_WEEKLY', 'SEMI_MONTHLY', 'MONTHLY']);
const ALLOWED_FILING_FREQUENCIES = new Set(['WEEKLY', 'SEMI_WEEKLY', 'MONTHLY', 'QUARTERLY', 'ANNUAL']);

function resolveTrustedBaseUrl(): string {
  const configured = (process.env.APP_BASE_URL || process.env.PUBLIC_APP_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  if (process.env.NODE_ENV === 'production' && process.env.VERCEL_URL) {
    return `https://${process.env.VERCEL_URL}`;
  }
  return `http://localhost:${process.env.PORT || 3000}`;
}

function escapeHtml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function maskEmail(email?: string | null): string {
  if (!email) return '••••';
  const [local, domain] = email.split('@');
  if (!domain) return '••••';
  return `${local.slice(0, 2)}***@${domain}`;
}

function sendSafeError(res: Response, status: number, publicMessage: string, err: unknown, context: string): void {
  const correlationId = crypto.randomUUID().slice(0, 8);
  console.error(`[auth:${context}] correlationId=${correlationId}`, err instanceof Error ? err.message : 'unknown error');
  res.status(status).json({
    success: false,
    error: publicMessage,
    correlationId,
  });
}

function isValidStateCode(code: unknown): code is string {
  return typeof code === 'string' && /^[A-Za-z]{2}$/.test(code.trim());
}

function setSessionCookie(res: Response, token: string, expiresAt: Date) {
  const isProd = process.env.NODE_ENV === 'production';
  res.cookie(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    secure: isProd,
    sameSite: 'lax',
    expires: expiresAt,
    path: '/',
  });
}

function clearSessionCookie(res: Response) {
  res.clearCookie(SESSION_COOKIE_NAME, {
    path: '/',
  });
}

/**
 * GET /api/auth/supported-states
 */
authRouter.get('/supported-states', (_req: Request, res: Response) => {
  res.json({
    success: true,
    states: SUPPORTED_STATES,
  });
});

/**
 * GET /api/auth/bootstrap-status
 * Read-only check indicating whether initial setup is required.
 * Triggers NO database writes or outbound TaxPack syncs.
 */
authRouter.get('/bootstrap-status', async (_req: Request, res: Response) => {
  try {
    const [userCount, companyCount, activeRuleCount] = await Promise.all([
      prisma.user.count(),
      prisma.company.count(),
      prisma.taxRuleVersion.count({ where: { status: 'ACTIVE' } }),
    ]);

    res.json({
      bootstrapRequired: userCount === 0,
      hasCompany: userCount > 0 ? true : companyCount > 0,
      activeTaxRules: activeRuleCount,
    });
  } catch (err: unknown) {
    sendSafeError(res, 500, 'Unable to verify initialization status.', err, 'bootstrap-status');
  }
});

/**
 * POST /api/auth/bootstrap
 * Unified bootstrap endpoint: creates Company + Primary Owner User + Credential + Session atomically.
 */
authRouter.post('/bootstrap', bootstrapLimiter, async (req: Request, res: Response) => {
  try {
    const userCount = await prisma.user.count();
    if (userCount > 0) {
      res.status(409).json({
        success: false,
        error: 'System is already initialized. Bootstrap is locked.',
      });
      return;
    }

    let activeRuleCount = await prisma.taxRuleVersion.count({
      where: { status: 'ACTIVE' },
    });

    if (activeRuleCount === 0) {
      try {
        const defaultTaxPackUrl = process.env.TAXPACK_SERVER_URL || process.env.TAX_PACKAGE_SERVER_URL;
        if (defaultTaxPackUrl) {
          const { syncAllAvailablePackages } = await import('../services/taxPackageClient.js');
          await syncAllAvailablePackages(defaultTaxPackUrl, {
            actorId: 'system_bootstrap',
            activateImmediately: true,
          });
          activeRuleCount = await prisma.taxRuleVersion.count({
            where: { status: 'ACTIVE' },
          });
        }
      } catch (syncErr: unknown) {
        console.error('[auth:bootstrap] Tax package sync failed:', syncErr instanceof Error ? syncErr.message : 'unknown error');
      }
    }

    if (activeRuleCount === 0) {
      res.status(400).json({
        success: false,
        error: 'Company creation blocked: No active regulatory tax rules ingested. Please ensure TaxPack server package sync completes first.',
      });
      return;
    }

    const {
      companyName,
      ein,
      stateTaxId,
      address,
      city,
      state,
      zip,
      companyEmail,
      stateFilingFrequency,
      payFrequency,
      ownerEmail,
      email,
      password,
      confirmPassword,
      displayName,
    } = req.body ?? {};

    const finalCompanyName = String(companyName || '').trim();
    const finalEin = String(ein || '').trim();
    const targetEmail = normalizeEmail(String(email || ownerEmail || companyEmail || ''));
    const userDisplayName = String(displayName || '').trim();
    const finalState = String(state || 'PA').trim().toUpperCase();
    const finalZip = String(zip || '').trim();
    const finalFilingFreq = String(stateFilingFrequency || 'MONTHLY').trim().toUpperCase();
    const finalPayFreq = String(payFrequency || 'BI_WEEKLY').trim().toUpperCase();

    if (!finalCompanyName || finalCompanyName.length > 200) {
      res.status(400).json({ success: false, error: 'Company Legal Name is required (max 200 characters).' });
      return;
    }
    if (!isValidEin(finalEin)) {
      res.status(400).json({ success: false, error: 'A valid 9-digit Federal EIN (XX-XXXXXXX) is required.' });
      return;
    }
    if (!targetEmail || !isValidEmail(targetEmail)) {
      res.status(400).json({ success: false, error: 'A valid owner email address is required.' });
      return;
    }
    if (!isValidStateCode(finalState)) {
      res.status(400).json({ success: false, error: 'State must be a valid 2-letter US state code.' });
      return;
    }
    if (finalZip && !isValidZipCode(finalZip)) {
      res.status(400).json({ success: false, error: 'ZIP code must be 5 digits or ZIP+4.' });
      return;
    }
    if (!ALLOWED_FILING_FREQUENCIES.has(finalFilingFreq)) {
      res.status(400).json({ success: false, error: 'Invalid stateFilingFrequency value.' });
      return;
    }
    if (!ALLOWED_PAY_FREQUENCIES.has(finalPayFreq)) {
      res.status(400).json({ success: false, error: 'Invalid payFrequency value.' });
      return;
    }
    if (typeof password !== 'string' || password.length < 8) {
      res.status(400).json({ success: false, error: 'Password must be at least 8 characters long.' });
      return;
    }
    if (confirmPassword !== undefined && password !== confirmPassword) {
      res.status(400).json({ success: false, error: 'Passwords do not match.' });
      return;
    }

    const passwordHash = await hashPassword(password);

    const result = await prisma.$transaction(async (tx) => {
      const txUserCount = await tx.user.count();
      if (txUserCount > 0) {
        throw new Error('ALREADY_INITIALIZED');
      }

      const existingCompany = await tx.company.findFirst();
      const companyData = {
        name: finalCompanyName,
        ein: finalEin,
        stateTaxId: String(stateTaxId || '').trim(),
        address: String(address || '').trim(),
        city: String(city || '').trim(),
        state: finalState,
        zip: finalZip,
        ownerName: userDisplayName || 'Managing Owner',
        ownerEmail: targetEmail,
        stateFilingFrequency: finalFilingFreq,
        payFrequency: finalPayFreq,
      };
      const company = existingCompany
        ? await tx.company.update({ where: { id: existingCompany.id }, data: companyData })
        : await tx.company.create({ data: companyData });

      const newUser = await tx.user.create({
        data: {
          email: targetEmail,
          displayName: userDisplayName || 'Managing Owner',
          isActive: true,
        },
      });

      await tx.passwordCredential.create({
        data: { userId: newUser.id, passwordHash },
      });

      const membership = await tx.companyMembership.create({
        data: {
          userId: newUser.id,
          companyId: company.id,
          role: 'OWNER',
          status: 'ACTIVE',
          acceptedAt: new Date(),
        },
      });

      const existingTaxYear = await tx.taxYear.findFirst({
        where: { companyId: company.id, year: 2026 },
      });
      if (!existingTaxYear) {
        await tx.taxYear.create({
          data: { companyId: company.id, year: 2026, status: 'OPEN' },
        });
      }

      return { user: newUser, membership, company };
    });

    const { opaqueToken, expiresAt } = await createSession(result.user.id, result.membership.id);
    setSessionCookie(res, opaqueToken, expiresAt);

    res.json({
      success: true,
      user: {
        id: result.user.id,
        email: result.user.email,
        displayName: result.user.displayName,
      },
      membership: {
        id: result.membership.id,
        companyId: result.membership.companyId,
        role: result.membership.role,
        status: result.membership.status,
      },
    });
  } catch (err: unknown) {
    if (err instanceof Error && err.message === 'ALREADY_INITIALIZED') {
      res.status(409).json({ success: false, error: 'System is already initialized. Bootstrap is locked.' });
      return;
    }
    sendSafeError(res, 500, 'Unable to complete initial setup.', err, 'bootstrap');
  }
});

/**
 * POST /api/auth/bootstrap/company
 * Legacy step 1 of bootstrap — guarded transactionally & rate-limited.
 */
authRouter.post('/bootstrap/company', bootstrapLimiter, async (req: Request, res: Response) => {
  try {
    const {
      name,
      ein,
      stateTaxId,
      address,
      city,
      state,
      zip,
      ownerName,
      ownerEmail,
      ownerTaxBracket,
      stateFilingFrequency,
      payFrequency,
    } = req.body ?? {};

    const finalName = String(name || '').trim();
    const finalEin = String(ein || '').trim();
    const finalState = String(state || 'PA').trim().toUpperCase();
    const finalZip = String(zip || '').trim();
    const finalFilingFreq = String(stateFilingFrequency || 'MONTHLY').trim().toUpperCase();
    const finalPayFreq = String(payFrequency || 'BI_WEEKLY').trim().toUpperCase();

    if (!finalName || !isValidEin(finalEin)) {
      res.status(400).json({
        success: false,
        error: 'Company legal name and a valid 9-digit Federal EIN (XX-XXXXXXX) are required.',
      });
      return;
    }
    const cleanOwnerEmail = normalizeEmail(String(ownerEmail || ''));
    if (cleanOwnerEmail && !isValidEmail(cleanOwnerEmail)) {
      res.status(400).json({ success: false, error: 'Please enter a valid owner email address.' });
      return;
    }
    if (!isValidStateCode(finalState)) {
      res.status(400).json({ success: false, error: 'State must be a valid 2-letter US state code.' });
      return;
    }
    if (finalZip && !isValidZipCode(finalZip)) {
      res.status(400).json({ success: false, error: 'ZIP code must be 5 digits or ZIP+4.' });
      return;
    }
    if (!ALLOWED_FILING_FREQUENCIES.has(finalFilingFreq)) {
      res.status(400).json({ success: false, error: 'Invalid stateFilingFrequency value.' });
      return;
    }
    if (!ALLOWED_PAY_FREQUENCIES.has(finalPayFreq)) {
      res.status(400).json({ success: false, error: 'Invalid payFrequency value.' });
      return;
    }
    let bracketVal = 24.0;
    if (ownerTaxBracket !== undefined && ownerTaxBracket !== null) {
      if (typeof ownerTaxBracket !== 'number' || !Number.isFinite(ownerTaxBracket) || ownerTaxBracket < 0 || ownerTaxBracket > 100) {
        res.status(400).json({ success: false, error: 'ownerTaxBracket must be a finite number between 0 and 100.' });
        return;
      }
      bracketVal = ownerTaxBracket;
    }

    const company = await prisma.$transaction(async (tx) => {
      const txUserCount = await tx.user.count();
      if (txUserCount > 0) {
        throw new Error('ALREADY_INITIALIZED');
      }

      const existing = await tx.company.findFirst();
      const companyData = {
        name: finalName,
        ein: finalEin,
        stateTaxId: String(stateTaxId || '').trim(),
        address: String(address || '').trim(),
        city: String(city || '').trim(),
        state: finalState,
        zip: finalZip,
        ownerName: String(ownerName || '').trim(),
        ownerEmail: cleanOwnerEmail,
        ownerTaxBracket: bracketVal,
        stateFilingFrequency: finalFilingFreq,
        payFrequency: finalPayFreq,
      };
      return existing
        ? tx.company.update({ where: { id: existing.id }, data: companyData })
        : tx.company.create({ data: companyData });
    });

    res.json({
      success: true,
      companyId: company.id,
      companyName: company.name,
      defaultOwnerEmail: company.ownerEmail,
    });
  } catch (err: unknown) {
    if (err instanceof Error && err.message === 'ALREADY_INITIALIZED') {
      res.status(409).json({ success: false, error: 'System is already initialized. Bootstrap is locked.' });
      return;
    }
    sendSafeError(res, 500, 'Unable to configure company during bootstrap.', err, 'bootstrap-company');
  }
});

/**
 * POST /api/auth/bootstrap/owner
 * Legacy step 2 of bootstrap — guarded transactionally, rate-limited, validates email & active rules.
 */
authRouter.post('/bootstrap/owner', bootstrapLimiter, async (req: Request, res: Response) => {
  try {
    const { companyId, email, password, confirmPassword, displayName } = req.body ?? {};

    if (!email || !password) {
      res.status(400).json({ success: false, error: 'Email and password are required.' });
      return;
    }
    const cleanEmail = normalizeEmail(String(email));
    if (!isValidEmail(cleanEmail)) {
      res.status(400).json({ success: false, error: 'A valid owner email address is required.' });
      return;
    }
    if (typeof password !== 'string' || password.length < 8) {
      res.status(400).json({ success: false, error: 'Password must be at least 8 characters long.' });
      return;
    }
    if (confirmPassword !== undefined && password !== confirmPassword) {
      res.status(400).json({ success: false, error: 'Passwords do not match.' });
      return;
    }

    const activeRuleCount = await prisma.taxRuleVersion.count({ where: { status: 'ACTIVE' } });
    if (activeRuleCount === 0) {
      res.status(400).json({
        success: false,
        error: 'Owner creation blocked: No active regulatory tax rules ingested.',
      });
      return;
    }

    const passwordHash = await hashPassword(password);

    const result = await prisma.$transaction(async (tx) => {
      const txUserCount = await tx.user.count();
      if (txUserCount > 0) {
        throw new Error('ALREADY_INITIALIZED');
      }

      const targetCompany = companyId
        ? await tx.company.findUnique({ where: { id: String(companyId) } })
        : await tx.company.findFirst();

      if (!targetCompany) {
        throw new Error('COMPANY_MISSING');
      }

      const newUser = await tx.user.create({
        data: {
          email: cleanEmail,
          displayName: String(displayName || '').trim() || targetCompany.ownerName || 'Managing Owner',
          isActive: true,
        },
      });

      await tx.passwordCredential.create({
        data: { userId: newUser.id, passwordHash },
      });

      const membership = await tx.companyMembership.create({
        data: {
          userId: newUser.id,
          companyId: targetCompany.id,
          role: 'OWNER',
          status: 'ACTIVE',
          acceptedAt: new Date(),
        },
      });

      return { user: newUser, membership };
    });

    const { opaqueToken, expiresAt } = await createSession(result.user.id, result.membership.id);
    setSessionCookie(res, opaqueToken, expiresAt);

    res.json({
      success: true,
      user: {
        id: result.user.id,
        email: result.user.email,
        displayName: result.user.displayName,
      },
      membership: {
        id: result.membership.id,
        companyId: result.membership.companyId,
        role: result.membership.role,
        status: result.membership.status,
      },
    });
  } catch (err: unknown) {
    if (err instanceof Error && err.message === 'ALREADY_INITIALIZED') {
      res.status(409).json({ success: false, error: 'System is already initialized. Bootstrap is locked.' });
      return;
    }
    if (err instanceof Error && err.message === 'COMPANY_MISSING') {
      res.status(400).json({
        success: false,
        error: 'Please register your company in Step 1 before creating the owner account.',
      });
      return;
    }
    sendSafeError(res, 500, 'Unable to create owner account during bootstrap.', err, 'bootstrap-owner');
  }
});

/**
 * POST /api/auth/login
 */
authRouter.post('/login', loginLimiter, async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body ?? {};
    if (!email || !password || typeof email !== 'string' || typeof password !== 'string') {
      res.status(400).json({ success: false, error: 'Email and password are required.' });
      return;
    }

    const cleanEmail = normalizeEmail(email);
    const user = await prisma.user.findUnique({
      where: { email: cleanEmail },
      include: {
        credential: true,
        memberships: {
          where: { status: 'ACTIVE' },
          orderBy: [{ acceptedAt: 'desc' }, { id: 'asc' }],
          take: 1,
        },
      },
    });

    if (!user || !user.credential || !user.isActive) {
      res.status(401).json({
        success: false,
        error: 'Invalid email or password.',
        code: 'INVALID_CREDENTIALS',
      });
      return;
    }

    const isMatch = await verifyPassword(password, user.credential.passwordHash);
    if (!isMatch) {
      res.status(401).json({
        success: false,
        error: 'Invalid email or password.',
        code: 'INVALID_CREDENTIALS',
      });
      return;
    }

    const activeMembership = user.memberships[0] || null;
    if (!activeMembership) {
      res.status(403).json({
        success: false,
        error: 'Your company membership is not active. Contact your company administrator.',
        code: 'MEMBERSHIP_INACTIVE',
      });
      return;
    }

    const { opaqueToken, expiresAt } = await createSession(user.id, activeMembership.id);
    setSessionCookie(res, opaqueToken, expiresAt);

    res.json({
      success: true,
      user: {
        id: user.id,
        email: user.email,
        displayName: user.displayName,
      },
      membership: activeMembership
        ? {
            id: activeMembership.id,
            companyId: activeMembership.companyId,
            role: activeMembership.role,
            status: activeMembership.status,
          }
        : null,
      expiresAt,
    });
  } catch (err: unknown) {
    sendSafeError(res, 500, 'Authentication service error.', err, 'login');
  }
});

/**
 * POST /api/auth/logout
 */
authRouter.post('/logout', async (req: Request, res: Response) => {
  try {
    const token = extractSessionToken(req);
    if (token) {
      await revokeSession(token);
    }
    clearSessionCookie(res);
    res.json({ success: true, message: 'Signed out successfully.' });
  } catch (err: unknown) {
    console.error('[auth:logout]', err instanceof Error ? err.message : 'unknown error');
    clearSessionCookie(res);
    res.json({ success: true });
  }
});

/**
 * GET /api/auth/me
 * Strictly scopes employeeProfile lookup to req.membership.companyId.
 */
authRouter.get('/me', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const companyId = req.membership?.companyId;
    const employeeRecord =
      req.user?.email && companyId
        ? await prisma.employee.findFirst({
            where: {
              companyId,
              email: { equals: req.user.email, mode: 'insensitive' },
            },
            select: { id: true, firstName: true, lastName: true, isActive: true, email: true },
          })
        : null;

    const isReadOnly =
      req.membership?.role === 'EMPLOYEE' &&
      req.membership?.status === 'ACTIVE' &&
      employeeRecord?.isActive === false;

    res.json({
      success: true,
      user: req.user,
      session: req.sessionInfo,
      membership: req.membership,
      employeeProfile: employeeRecord,
      isReadOnly,
    });
  } catch (err: unknown) {
    sendSafeError(res, 500, 'Unable to load current user session.', err, 'me');
  }
});

/**
 * POST /api/auth/reset-request
 */
authRouter.post('/reset-request', resetLimiter, async (req: Request, res: Response) => {
  const genericSuccess = {
    success: true,
    message: 'If an account exists with this email, instructions to reset your password have been sent.',
  };

  try {
    const { email } = req.body ?? {};
    if (!email || typeof email !== 'string') {
      res.json(genericSuccess);
      return;
    }

    const cleanEmail = normalizeEmail(email);
    if (!isValidEmail(cleanEmail)) {
      res.json(genericSuccess);
      return;
    }

    const user = await prisma.user.findUnique({ where: { email: cleanEmail } });
    if (!user || !user.isActive) {
      res.json(genericSuccess);
      return;
    }

    // Invalidate existing password-reset tokens only (never wipe active invite tokens)
    await prisma.passwordResetToken.deleteMany({
      where: { userId: user.id, purpose: 'PASSWORD_RESET' },
    });

    const rawToken = generateOpaqueToken();
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);

    await prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        purpose: 'PASSWORD_RESET',
        tokenHash,
        expiresAt,
      },
    });

    const resetUrl = `${resolveTrustedBaseUrl()}?token=${encodeURIComponent(rawToken)}&action=reset`;
    const safeEmail = escapeHtml(user.email);
    const safeResetUrl = escapeHtml(resetUrl);

    const emailProvider = getEmailProvider();
    await emailProvider.send({
      to: user.email,
      subject: 'TaxShield Ledger — Password Reset Request',
      textBody: `Hello,\n\nA request was made to reset the password for your TaxShield Ledger account (${user.email}).\n\nClick the link below to set a new password:\n${resetUrl}\n\nThis link is valid for 1 hour.\nIf you did not request this, please disregard this email.`,
      htmlBody: `
        <div style="font-family: sans-serif; max-width: 500px; margin: auto; padding: 20px; border: 1px solid #e2e8f0; border-radius: 8px;">
          <h2 style="color: #0f172a;">TaxShield Ledger</h2>
          <p>Hello,</p>
          <p>A request was made to reset the password for your account (<strong>${safeEmail}</strong>).</p>
          <p style="margin: 24px 0;">
            <a href="${safeResetUrl}" style="background-color: #059669; color: white; padding: 10px 20px; border-radius: 6px; text-decoration: none; font-weight: bold;">
              Reset Password
            </a>
          </p>
          <p style="font-size: 12px; color: #64748b;">This link expires in 1 hour.<br/>If you did not make this request, you can safely ignore this email.</p>
        </div>
      `,
    });

    res.json(genericSuccess);
  } catch (err: unknown) {
    console.error('[auth:reset-request]', err instanceof Error ? err.message : 'unknown error');
    res.json(genericSuccess);
  }
});

/**
 * POST /api/auth/reset-confirm
 * Enforces purpose='PASSWORD_RESET' and atomic single-use token claim.
 */
authRouter.post('/reset-confirm', resetLimiter, async (req: Request, res: Response) => {
  try {
    const { token, newPassword, confirmPassword } = req.body ?? {};
    if (!token || typeof token !== 'string' || !newPassword || typeof newPassword !== 'string') {
      res.status(400).json({ success: false, error: 'Token and new password are required.' });
      return;
    }
    if (newPassword.length < 8) {
      res.status(400).json({ success: false, error: 'Password must be at least 8 characters long.' });
      return;
    }
    if (confirmPassword !== undefined && newPassword !== confirmPassword) {
      res.status(400).json({ success: false, error: 'Passwords do not match.' });
      return;
    }

    const tokenHash = hashToken(token);
    const resetRecord = await prisma.passwordResetToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });

    const now = new Date();
    if (
      !resetRecord ||
      resetRecord.purpose !== 'PASSWORD_RESET' ||
      resetRecord.usedAt ||
      resetRecord.expiresAt.getTime() <= now.getTime()
    ) {
      res.status(400).json({
        success: false,
        error: 'Invalid or expired password reset link. Please request a new one.',
        code: 'TOKEN_INVALID',
      });
      return;
    }

    const passwordHash = await hashPassword(newPassword);

    await prisma.$transaction(async (tx) => {
      const claim = await tx.passwordResetToken.updateMany({
        where: {
          id: resetRecord.id,
          purpose: 'PASSWORD_RESET',
          usedAt: null,
          expiresAt: { gt: now },
        },
        data: { usedAt: now },
      });
      if (claim.count !== 1) {
        throw new Error('TOKEN_ALREADY_USED');
      }

      await tx.passwordCredential.upsert({
        where: { userId: resetRecord.userId },
        update: { passwordHash },
        create: { userId: resetRecord.userId, passwordHash },
      });
    });

    await revokeAllUserSessions(resetRecord.userId);
    clearSessionCookie(res);

    res.json({
      success: true,
      email: resetRecord.user.email,
      message: 'Password successfully updated. Please sign in with your new credentials.',
    });
  } catch (err: unknown) {
    if (err instanceof Error && err.message === 'TOKEN_ALREADY_USED') {
      res.status(400).json({
        success: false,
        error: 'Invalid or expired password reset link. Please request a new one.',
        code: 'TOKEN_INVALID',
      });
      return;
    }
    sendSafeError(res, 500, 'Unable to reset password.', err, 'reset-confirm');
  }
});

/**
 * POST /api/auth/invite
 * Never mutates an existing user's global displayName before acceptance.
 * Stores purpose='INVITE', companyId, and invitedDisplayName on token record.
 */
authRouter.post('/invite', requireAuth, requireOwner, inviteLimiter, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { email, displayName } = req.body ?? {};
    if (!email || typeof email !== 'string') {
      res.status(400).json({ success: false, error: 'Employee email address is required.' });
      return;
    }

    const cleanEmail = normalizeEmail(email);
    if (!isValidEmail(cleanEmail)) {
      res.status(400).json({ success: false, error: 'Please enter a valid email address.' });
      return;
    }
    const companyId = req.membership?.companyId;
    if (!companyId) {
      res.status(400).json({ success: false, error: 'No active company context found.' });
      return;
    }

    const cleanDisplayName = typeof displayName === 'string' && displayName.trim() ? displayName.trim().slice(0, 120) : null;

    let user = await prisma.user.findUnique({ where: { email: cleanEmail } });
    if (!user) {
      user = await prisma.user.create({
        data: {
          email: cleanEmail,
          displayName: cleanDisplayName,
          isActive: true,
        },
      });
    }

    let membership = await prisma.companyMembership.findUnique({
      where: {
        userId_companyId: {
          userId: user.id,
          companyId,
        },
      },
    });

    if (membership && membership.status === 'ACTIVE') {
      res.status(400).json({
        success: false,
        error: 'This user is already an active member of your company.',
      });
      return;
    }

    if (!membership) {
      membership = await prisma.companyMembership.create({
        data: {
          userId: user.id,
          companyId,
          role: 'EMPLOYEE',
          status: 'INVITED',
          invitedBy: req.user?.id,
        },
      });
    }

    const rawToken = generateOpaqueToken();
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    await prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        purpose: 'INVITE',
        companyId,
        invitedDisplayName: cleanDisplayName,
        tokenHash,
        expiresAt,
      },
    });

    const inviteUrl = `${resolveTrustedBaseUrl()}?token=${encodeURIComponent(rawToken)}&action=invite`;
    const company = await prisma.company.findUnique({ where: { id: companyId } });
    const companyName = company?.name || 'TaxShield Ledger';
    const safeCompanyName = escapeHtml(companyName);
    const safeInviteUrl = escapeHtml(inviteUrl);
    const emailProvider = getEmailProvider();

    await emailProvider.send({
      to: cleanEmail,
      subject: `Invitation to join ${companyName}`,
      textBody: `Hello,\n\nYou have been invited by ${req.user?.displayName || 'the Managing Owner'} to join ${companyName} as an Employee.\n\nClick the link below to set your account password and join:\n${inviteUrl}\n\nThis invitation is valid for 7 days.`,
      htmlBody: `
        <div style="font-family: sans-serif; max-width: 500px; margin: auto; padding: 20px; border: 1px solid #e2e8f0; border-radius: 8px;">
          <h2 style="color: #0f172a;">${safeCompanyName}</h2>
          <p>Hello,</p>
          <p>You have been invited to join <strong>${safeCompanyName}</strong> as an employee.</p>
          <p style="margin: 24px 0;">
            <a href="${safeInviteUrl}" style="background-color: #059669; color: white; padding: 10px 20px; border-radius: 6px; text-decoration: none; font-weight: bold;">
              Accept Invitation & Set Password
            </a>
          </p>
          <p style="font-size: 12px; color: #64748b;">This invitation link expires in 7 days.</p>
        </div>
      `,
    });

    res.json({
      success: true,
      message: `Invitation successfully sent to ${cleanEmail}.`,
    });
  } catch (err: unknown) {
    sendSafeError(res, 500, 'Unable to send employee invitation.', err, 'invite');
  }
});

/**
 * GET /api/auth/invitation-details
 * Enforces purpose='INVITE' and scopes metadata to token's companyId.
 */
authRouter.get('/invitation-details', inviteLimiter, async (req: Request, res: Response) => {
  try {
    const { token } = req.query;
    if (!token || typeof token !== 'string') {
      res.status(400).json({ success: false, error: 'Invitation token is required.' });
      return;
    }

    const tokenHash = hashToken(token);
    const resetRecord = await prisma.passwordResetToken.findUnique({
      where: { tokenHash },
      include: {
        user: {
          include: {
            credential: true,
            memberships: {
              include: { company: true },
            },
          },
        },
      },
    });

    if (
      !resetRecord ||
      resetRecord.purpose !== 'INVITE' ||
      resetRecord.usedAt ||
      resetRecord.expiresAt.getTime() <= Date.now()
    ) {
      res.status(400).json({
        success: false,
        error: 'This invitation link has expired or has already been used. Please contact your company administrator.',
        code: 'TOKEN_EXPIRED',
      });
      return;
    }

    const invitedMembership = resetRecord.user.memberships?.find((m) =>
      resetRecord.companyId ? m.companyId === resetRecord.companyId && m.status === 'INVITED' : m.status === 'INVITED'
    );

    const scopedCompanyId = resetRecord.companyId || invitedMembership?.companyId;
    const employeeRecord = scopedCompanyId
      ? await prisma.employee.findFirst({
          where: {
            companyId: scopedCompanyId,
            email: { equals: resetRecord.user.email, mode: 'insensitive' },
          },
          select: { firstName: true, lastName: true },
        })
      : null;

    const displayName = (
      employeeRecord
        ? `${employeeRecord.firstName || ''} ${employeeRecord.lastName || ''}`.trim()
        : resetRecord.invitedDisplayName || resetRecord.user.displayName || ''
    ).trim();

    const companyName = invitedMembership?.company?.name || 'TaxShield Ledger';
    const hasExistingAccount = Boolean(resetRecord.user.credential?.passwordHash);

    res.json({
      success: true,
      email: resetRecord.user.email,
      displayName,
      companyName,
      hasExistingAccount,
    });
  } catch (err: unknown) {
    sendSafeError(res, 500, 'Unable to verify invitation details.', err, 'invitation-details');
  }
});

/**
 * POST /api/auth/accept-invite
 * Enforces purpose='INVITE', atomic token claim, and activates ONLY the invited company membership.
 */
authRouter.post('/accept-invite', inviteLimiter, async (req: Request, res: Response) => {
  try {
    const { token, password, confirmPassword, displayName } = req.body ?? {};
    if (!token || typeof token !== 'string' || !password || typeof password !== 'string') {
      res.status(400).json({ success: false, error: 'Token and password are required.' });
      return;
    }

    const tokenHash = hashToken(token);
    const resetRecord = await prisma.passwordResetToken.findUnique({
      where: { tokenHash },
      include: {
        user: {
          include: {
            credential: true,
            memberships: true,
          },
        },
      },
    });

    const now = new Date();
    if (
      !resetRecord ||
      resetRecord.purpose !== 'INVITE' ||
      !resetRecord.companyId ||
      resetRecord.usedAt ||
      resetRecord.expiresAt.getTime() <= now.getTime()
    ) {
      res.status(400).json({
        success: false,
        error: 'This invitation link has expired or has already been used. Please request a new invitation.',
        code: 'TOKEN_INVALID',
      });
      return;
    }

    const targetCompanyId = resetRecord.companyId;
    const hasExistingAccount = Boolean(resetRecord.user.credential?.passwordHash);
    const cleanDisplayName = typeof displayName === 'string' && displayName.trim() ? displayName.trim().slice(0, 120) : undefined;

    if (hasExistingAccount) {
      const isMatch = await verifyPassword(password, resetRecord.user.credential!.passwordHash);
      if (!isMatch) {
        res.status(401).json({
          success: false,
          error: 'Incorrect password. Please enter your existing account password to accept this invitation.',
        });
        return;
      }

      await prisma.$transaction(async (tx) => {
        const claim = await tx.passwordResetToken.updateMany({
          where: { id: resetRecord.id, purpose: 'INVITE', usedAt: null, expiresAt: { gt: now } },
          data: { usedAt: now },
        });
        if (claim.count !== 1) throw new Error('TOKEN_ALREADY_USED');

        if (cleanDisplayName && !resetRecord.user.displayName) {
          await tx.user.update({
            where: { id: resetRecord.userId },
            data: { displayName: cleanDisplayName, isActive: true },
          });
        } else if (!resetRecord.user.isActive) {
          await tx.user.update({
            where: { id: resetRecord.userId },
            data: { isActive: true },
          });
        }

        await tx.companyMembership.updateMany({
          where: {
            userId: resetRecord.userId,
            companyId: targetCompanyId,
            status: 'INVITED',
          },
          data: { status: 'ACTIVE', acceptedAt: now },
        });
      });
    } else {
      if (password.length < 8) {
        res.status(400).json({ success: false, error: 'Password must be at least 8 characters long.' });
        return;
      }
      if (confirmPassword !== undefined && password !== confirmPassword) {
        res.status(400).json({ success: false, error: 'Passwords do not match.' });
        return;
      }

      const passwordHash = await hashPassword(password);
      await prisma.$transaction(async (tx) => {
        const claim = await tx.passwordResetToken.updateMany({
          where: { id: resetRecord.id, purpose: 'INVITE', usedAt: null, expiresAt: { gt: now } },
          data: { usedAt: now },
        });
        if (claim.count !== 1) throw new Error('TOKEN_ALREADY_USED');

        await tx.passwordCredential.upsert({
          where: { userId: resetRecord.userId },
          update: { passwordHash },
          create: { userId: resetRecord.userId, passwordHash },
        });

        await tx.user.update({
          where: { id: resetRecord.userId },
          data: {
            displayName: cleanDisplayName || resetRecord.invitedDisplayName || resetRecord.user.displayName,
            isActive: true,
          },
        });

        await tx.companyMembership.updateMany({
          where: {
            userId: resetRecord.userId,
            companyId: targetCompanyId,
            status: 'INVITED',
          },
          data: { status: 'ACTIVE', acceptedAt: now },
        });
      });
    }

    const activeMembership = await prisma.companyMembership.findFirst({
      where: { userId: resetRecord.userId, companyId: targetCompanyId, status: 'ACTIVE' },
    });
    if (!activeMembership) {
      res.status(409).json({
        success: false,
        error: 'Unable to activate company membership for this invitation.',
      });
      return;
    }

    const { opaqueToken, expiresAt } = await createSession(resetRecord.userId, activeMembership.id);
    setSessionCookie(res, opaqueToken, expiresAt);

    res.json({
      success: true,
      user: {
        id: resetRecord.user.id,
        email: resetRecord.user.email,
        displayName: cleanDisplayName || resetRecord.user.displayName,
      },
      membership: activeMembership,
    });
  } catch (err: unknown) {
    if (err instanceof Error && err.message === 'TOKEN_ALREADY_USED') {
      res.status(400).json({
        success: false,
        error: 'This invitation link has expired or has already been used. Please request a new invitation.',
        code: 'TOKEN_INVALID',
      });
      return;
    }
    sendSafeError(res, 500, 'Unable to accept invitation.', err, 'accept-invite');
  }
});

/**
 * POST /api/auth/update-credentials
 */
authRouter.post('/update-credentials', requireAuth, credentialUpdateLimiter, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { currentPassword, newEmail, newPassword, confirmPassword, displayName } = req.body ?? {};
    const userId = req.user?.id;
    const companyId = req.membership?.companyId;
    const membershipId = req.membership?.id;

    if (!userId || !companyId || !membershipId) {
      res.status(401).json({ success: false, error: 'Unauthorized request.' });
      return;
    }
    if (!currentPassword || typeof currentPassword !== 'string') {
      res.status(400).json({ success: false, error: 'Current password is required to update credentials.' });
      return;
    }

    const cred = await prisma.passwordCredential.findUnique({ where: { userId } });
    if (!cred) {
      res.status(400).json({ success: false, error: 'Account credentials not found.' });
      return;
    }
    const isMatch = await verifyPassword(currentPassword, cred.passwordHash);
    if (!isMatch) {
      res.status(401).json({ success: false, error: 'Current password does not match.' });
      return;
    }

    let cleanNewEmail: string | null = null;
    const isOwner = req.membership?.role === 'OWNER';

    if (newEmail && typeof newEmail === 'string' && newEmail.trim() !== '') {
      if (!isOwner) {
        res.status(403).json({ success: false, error: 'Employee email addresses are managed by company administration.' });
        return;
      }
      cleanNewEmail = normalizeEmail(newEmail);
      if (!isValidEmail(cleanNewEmail)) {
        res.status(400).json({ success: false, error: 'Please enter a valid email address.' });
        return;
      }
      if (cleanNewEmail !== req.user?.email) {
        const existing = await prisma.user.findUnique({ where: { email: cleanNewEmail } });
        if (existing) {
          res.status(409).json({ success: false, error: 'An account with this email already exists.' });
          return;
        }
      }
    }

    let newPasswordHash: string | null = null;
    if (newPassword && typeof newPassword === 'string' && newPassword.trim() !== '') {
      if (newPassword.length < 8) {
        res.status(400).json({ success: false, error: 'New password must be at least 8 characters long.' });
        return;
      }
      if (confirmPassword !== undefined && newPassword !== confirmPassword) {
        res.status(400).json({ success: false, error: 'New passwords do not match.' });
        return;
      }
      newPasswordHash = await hashPassword(newPassword);
    }

    const cleanDisplayName = typeof displayName === 'string' && displayName.trim() !== '' ? displayName.trim().slice(0, 120) : undefined;
    if (!cleanNewEmail && !newPasswordHash && !cleanDisplayName) {
      res.status(400).json({ success: false, error: 'No new credential updates specified.' });
      return;
    }

    const updatedUser = await prisma.$transaction(async (tx) => {
      const userUpdateData: Record<string, unknown> = {};
      if (cleanNewEmail && cleanNewEmail !== req.user?.email) {
        userUpdateData.email = cleanNewEmail;
      }
      if (cleanDisplayName !== undefined) {
        userUpdateData.displayName = cleanDisplayName;
      }

      let u = req.user!;
      if (Object.keys(userUpdateData).length > 0) {
        u = await tx.user.update({
          where: { id: userId },
          data: userUpdateData,
        });
      }

      if (cleanNewEmail && isOwner) {
        await tx.company.update({
          where: { id: companyId },
          data: { ownerEmail: cleanNewEmail },
        });
      }

      if (newPasswordHash) {
        await tx.passwordCredential.update({
          where: { userId },
          data: { passwordHash: newPasswordHash },
        });
      }

      return u;
    });

    if (cleanNewEmail && isOwner) {
      await recordAuditLog({
        companyId,
        action: 'UPDATE',
        entityType: 'OWNER_CREDENTIALS_UPDATE',
        entityId: userId,
        actorId: userId,
        previousState: { emailMasked: maskEmail(req.user?.email) },
        newState: { emailMasked: maskEmail(cleanNewEmail) },
        reason: 'Owner updated account email address',
      });
    }

    if (newPasswordHash) {
      await recordAuditLog({
        companyId,
        action: 'UPDATE',
        entityType: 'PASSWORD_CHANGE',
        entityId: userId,
        actorId: userId,
        previousState: { passwordUpdated: false },
        newState: { passwordUpdated: true },
        reason: 'Account password rotated',
      });

      await revokeAllUserSessions(userId);
      const { opaqueToken, expiresAt } = await createSession(userId, membershipId);
      setSessionCookie(res, opaqueToken, expiresAt);
    }

    res.json({
      success: true,
      message: 'Account security credentials updated successfully.',
      user: {
        id: updatedUser.id,
        email: updatedUser.email,
        displayName: updatedUser.displayName,
      },
    });
  } catch (err: unknown) {
    sendSafeError(res, 500, 'Unable to update account credentials.', err, 'update-credentials');
  }
});

/**
 * POST /api/auth/trigger-staff-reset
 */
authRouter.post('/trigger-staff-reset', requireAuth, requireOwner, staffResetLimiter, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { email } = req.body ?? {};
    const companyId = req.membership?.companyId;
    if (!email || typeof email !== 'string' || !companyId) {
      res.status(400).json({ success: false, error: 'Employee email is required.' });
      return;
    }

    const cleanEmail = normalizeEmail(email);
    if (!isValidEmail(cleanEmail)) {
      res.status(400).json({ success: false, error: 'Please enter a valid employee email address.' });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { email: cleanEmail },
      include: { memberships: { where: { companyId } } },
    });

    if (!user || user.memberships.length === 0) {
      res.status(404).json({ success: false, error: 'Employee not found in this company.' });
      return;
    }

    await prisma.passwordResetToken.deleteMany({
      where: { userId: user.id, purpose: 'PASSWORD_RESET' },
    });

    const rawToken = generateOpaqueToken();
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);

    await prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        purpose: 'PASSWORD_RESET',
        tokenHash,
        expiresAt,
      },
    });

    await recordAuditLog({
      companyId,
      action: 'UPDATE',
      entityType: 'STAFF_PASSWORD_RESET',
      entityId: user.id,
      actorId: req.user!.id,
      previousState: { emailMasked: maskEmail(cleanEmail) },
      newState: { resetTokenIssued: true },
      reason: 'Owner triggered employee password reset email',
    });

    const resetUrl = `${resolveTrustedBaseUrl()}?token=${encodeURIComponent(rawToken)}&action=reset`;
    const safeEmail = escapeHtml(cleanEmail);
    const safeResetUrl = escapeHtml(resetUrl);

    const emailProvider = getEmailProvider();
    await emailProvider.send({
      to: cleanEmail,
      subject: 'TaxShield Ledger — Staff Password Reset',
      textBody: `Hello,\n\nA password reset was initiated for your employee account (${cleanEmail}) by your company administrator.\n\nClick the link below to set a new password:\n${resetUrl}\n\nThis link is valid for 1 hour.`,
      htmlBody: `
        <div style="font-family: sans-serif; max-width: 500px; margin: auto; padding: 20px; border: 1px solid #e2e8f0; border-radius: 8px;">
          <h2 style="color: #0f172a;">TaxShield Ledger</h2>
          <p>Hello,</p>
          <p>A password reset was initiated for your employee account (<strong>${safeEmail}</strong>) by your company administrator.</p>
          <p style="margin: 24px 0;">
            <a href="${safeResetUrl}" style="background-color: #059669; color: white; padding: 10px 20px; border-radius: 6px; text-decoration: none; font-weight: bold;">
              Reset Employee Password
            </a>
          </p>
          <p style="font-size: 12px; color: #64748b;">This link expires in 1 hour.</p>
        </div>
      `,
    });

    res.json({
      success: true,
      message: `Password reset link dispatched to ${cleanEmail}.`,
    });
  } catch (err: unknown) {
    sendSafeError(res, 500, 'Unable to trigger staff password reset.', err, 'trigger-staff-reset');
  }
});
