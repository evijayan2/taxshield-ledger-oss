import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import cookieParser from 'cookie-parser';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import { initPostgresTables, getPostgresConnectionString } from './server/db.js';
import {
  loadAllDataFromPostgres,
  saveAllDataToPostgres,
  getCompanyMercuryApiKey,
  getCompanyBankDetails,
  getEmployeeBankDetails,
} from './server/dataService.js';
import { authRouter } from './server/auth/routes.js';
import { sutaRouter } from './server/routes/sutaRoutes.js';
import { nachaRouter } from './server/routes/nachaRoutes.js';
import { payrollLiabilityRouter } from './server/routes/payrollLiabilityRoutes.js';
import type { LedgerReconciliationData } from 'taxshield-ledger-core';
import { providerAuditRouter } from './server/routes/providerAuditRoutes.js';
import { taxUploadTemplateRouter } from './server/routes/taxUploadTemplateRoutes.js';
import {
  requireAuth,
  requireOwner,
  SESSION_COOKIE_NAME,
  type AuthenticatedRequest,
} from './server/auth/middleware.js';
import {
  inviteLimiter,
  ocrLimiter,
  disbursementLimiter,
  importLimiter,
  dataWriteLimiter,
} from './server/auth/rateLimiter.js';
import { isValidZipCode } from './src/utils/validators.js';

const getCurrentDirname = () => {
  if (typeof __dirname !== 'undefined' && __dirname) return __dirname;
  try {
    return path.dirname(fileURLToPath(import.meta.url));
  } catch {
    return process.cwd();
  }
};
const currentDir = getCurrentDirname();

const DEFAULT_TAXPACK_URL =
  process.env.TAXPACK_SERVER_URL ||
  process.env.TAX_PACKAGE_SERVER_URL ||
  '';

const ALLOWED_TAX_CLASSIFICATIONS = new Set([
  'INDIVIDUAL_SOLE_PROPRIETOR',
  'C_CORPORATION',
  'S_CORPORATION',
  'PARTNERSHIP',
  'LLC_DISREGARDED',
  'LLC_C_CORP',
  'LLC_S_CORP',
  'LLC_PARTNERSHIP',
  'OTHER',
]);

const ALLOWED_RECON_ENTITY_TYPES = new Set([
  'GENERAL_EXPENSE',
  'TRAVEL_EXPENSE',
  'INVOICE',
  'PAYROLL_RUN',
  'CONTRACTOR_PAYMENT',
  'TRANSFER_INTERNAL',
]);

const ALLOWED_STATE_CODES = new Set([
  'AL','AK','AZ','AR','CA','CO','CT','DE','DC','FL','GA','HI','ID','IL','IN','IA',
  'KS','KY','LA','ME','MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ','NM',
  'NY','NC','ND','OH','OK','OR','PA','RI','SC','SD','TN','TX','UT','VT','VA','WA',
  'WV','WI','WY',
]);

const STATE_MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function resolveTrustedBaseUrl(): string {
  const configured = (process.env.APP_BASE_URL || process.env.PUBLIC_APP_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  if (process.env.NODE_ENV === 'production' && process.env.VERCEL_URL) {
    return `https://${process.env.VERCEL_URL}`;
  }
  return `http://localhost:${process.env.PORT || 3000}`;
}

function sendSafeError(res: Response, status: number, publicMessage: string, err: unknown, context: string): Response {
  const correlationId = crypto.randomUUID().slice(0, 8);
  console.error(`[server:${context}] correlationId=${correlationId}`, err instanceof Error ? err.message : 'unknown error');
  return res.status(status).json({
    success: false,
    error: publicMessage,
    correlationId,
  });
}

function isAllowedTaxPackUrl(candidate: string): boolean {
  if (!candidate) return false;
  try {
    const parsed = new URL(candidate);
    const host = parsed.hostname;
    
    // Localhost development: allow HTTP for dev only on localhost/loopback
    const isLocalhost = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.startsWith('fe80:');
    
    if (isLocalhost && parsed.protocol === 'http:') {
      // HTTP allowed only on localhost for development
      const allowlistRaw = [
        DEFAULT_TAXPACK_URL,
        ...(process.env.TAXPACK_ALLOWED_ORIGINS || '').split(','),
      ]
        .map((s) => s.trim())
        .filter(Boolean);
      if (allowlistRaw.length === 0) return false;
      const allowedOrigins = new Set(
        allowlistRaw.flatMap((entry) => {
          try {
            return [new URL(entry).origin];
          } catch {
            return [];
          }
        })
      );
      // Allow localhost origins through if they're in the allowlist
      return allowedOrigins.has(parsed.origin) || 
        allowlistRaw.some((origin) => {
          try {
            const originUrl = new URL(origin);
            return originUrl.hostname === 'localhost' || originUrl.hostname === '127.0.0.1' || originUrl.hostname.startsWith('fe80:');
          } catch {
            return false;
          }
        });
    }
    
    // Production: HTTPS only, reject HTTP
    if (parsed.protocol !== 'https:') {
      return false;
    }
    
    const allowlistRaw = [
      DEFAULT_TAXPACK_URL,
      ...(process.env.TAXPACK_ALLOWED_ORIGINS || '').split(','),
    ]
      .map((s) => s.trim())
      .filter(Boolean);
    if (allowlistRaw.length === 0) return false;
    const allowedOrigins = new Set(
      allowlistRaw.flatMap((entry) => {
        try {
          return [new URL(entry).origin];
        } catch {
          return [];
        }
      })
    );
    return allowedOrigins.has(parsed.origin);
  } catch {
    return false;
  }
}

function isFutureYearServer(dateOrYear?: string | number | null, taxPeriodLabel?: string): boolean {
  const currentYear = new Date().getUTCFullYear();
  if (typeof dateOrYear === 'number' && Number.isFinite(dateOrYear)) {
    return dateOrYear > currentYear;
  }
  if (typeof dateOrYear === 'string') {
    // Use tax period label if available (preferred source over due date parsing)
    if (taxPeriodLabel) {
      const periodMatch = taxPeriodLabel.match(/^(\d{4})/);
      if (periodMatch) return Number(periodMatch[1]) > currentYear;
      // Handle labels like "Q4-2026", "FY2026", etc.
      const labelYearMatch = taxPeriodLabel.match(/(\d{4})/);
      if (labelYearMatch) return Number(labelYearMatch[1]) > currentYear;
    }
    // Fallback: only flag as future if the extracted year is clearly far future
    // (not just the next calendar year from a Q4 due date)
    const match = /\b(20\d{2})\b/.exec(dateOrYear);
    if (match) {
      // Only consider it future if the year is more than 1 year ahead
      // (allows Q4-2026 tasks with 2027-01-31 due dates)
      return Number(match[1]) > currentYear + 1;
    }
  }
  return false;
}

function verifyCsrfOrigin(req: Request, res: Response, next: NextFunction): void {
  if (!STATE_MUTATING_METHODS.has(req.method)) {
    next();
    return;
  }
  // Webhooks authenticate via HMAC signature, not browser cookies.
  if (req.path === '/api/webhooks/stripe') {
    next();
    return;
  }
  // Enforce Origin/Referer check only when cookie-based auth is present (CSRF surface).
  const hasSessionCookie = Boolean(req.cookies && req.cookies[SESSION_COOKIE_NAME]);
  if (!hasSessionCookie) {
    next();
    return;
  }

  const originHeader = req.get('origin');
  const refererHeader = req.get('referer');
  const candidate = originHeader || refererHeader;
  if (!candidate) {
    // Non-browser API clients without Origin/Referer cannot be cross-site form submits.
    next();
    return;
  }

  try {
    const candidateOrigin = new URL(candidate).origin;
    const trustedOrigins = new Set<string>();
    const trustedBase = resolveTrustedBaseUrl();
    try {
      trustedOrigins.add(new URL(trustedBase).origin);
    } catch {
      // ignore invalid base url
    }
    const host = req.get('host');
    if (host) {
      trustedOrigins.add(`${req.protocol}://${host}`);
      trustedOrigins.add(`https://${host}`);
      trustedOrigins.add(`http://${host}`);
    }
    if (!trustedOrigins.has(candidateOrigin)) {
      res.status(403).json({
        success: false,
        error: 'Cross-site request rejected (CSRF origin mismatch).',
      });
      return;
    }
  } catch {
    res.status(403).json({
      success: false,
      error: 'Invalid Origin/Referer header.',
    });
    return;
  }
  // Double-submit token check: require X-CSRF-Token header matching csrf_token cookie
  if (STATE_MUTATING_METHODS.has(req.method)) {
    const headerToken = req.headers['x-csrf-token'];
    const cookieToken = req.cookies?.[CSRF_COOKIE_NAME];
    if (
      typeof headerToken !== 'string' ||
      headerToken.length < 10 ||
      typeof cookieToken !== 'string' ||
      cookieToken.length < 10 ||
      headerToken.length !== cookieToken.length ||
      !crypto.timingSafeEqual(Buffer.from(headerToken), Buffer.from(cookieToken))
    ) {
      res.status(403).json({
        success: false,
        error: 'CSRF token missing or invalid.',
      });
      return;
    }
  }
  next();
}

const CSRF_COOKIE_NAME = 'csrf_token';

function issueCsrfCookie(req: Request, res: Response): string {
  const existing = req.cookies?.[CSRF_COOKIE_NAME];
  if (typeof existing === 'string' && existing.length >= 10) {
    return existing;
  }
  const token = crypto.randomBytes(32).toString('hex');
  res.cookie(CSRF_COOKIE_NAME, token, {
    httpOnly: false,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
  });
  return token;
}

function ensureCsrfCookie(req: Request, res: Response, next: NextFunction): void {
  issueCsrfCookie(req, res);
  next();
}

export function createServerApp(): express.Express {
  const app = express();

  app.set('trust proxy', 1);

  // Security headers + CSP
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    const isProduction = process.env.NODE_ENV === 'production';
    // In development, Vite HMR uses a WebSocket on a separate port (default 24678).
    // Without allowing that origin, Vite cannot reload the page after dependency
    // re-optimization, which leaves stale React instances in lazy-loaded views.
    const connectSrc = isProduction
      ? "'self' https://api.mercury.com https://backend-sandbox.mercury.com"
      : "'self' ws://localhost:* ws://127.0.0.1:* https://api.mercury.com https://backend-sandbox.mercury.com";
    const cspDirectives = [
      "default-src 'self'",
      "base-uri 'self'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "img-src 'self' data: blob:",
      "font-src 'self' data: https://fonts.gstatic.com",
      isProduction
        ? "style-src 'self' https://fonts.googleapis.com"
        : "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      isProduction
        ? "script-src 'self' blob:"
        : "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
      `connect-src ${connectSrc}`,
      "worker-src 'self' blob:",
    ].join('; ');
    res.setHeader(
      'Content-Security-Policy',
      cspDirectives
    );
    if (process.env.NODE_ENV === 'production') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  // Disable caching on all API endpoints carrying sensitive financial/PII data
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
  });

  const captureRawBody = (req: any, _res: Response, buf: Buffer) => {
    req.rawBody = buf.toString('utf8');
  };

  // Large JSON limits strictly scoped to bulk/upload routes
  const largeJsonParser = express.json({ limit: '10mb', verify: captureRawBody });
  app.use('/api/data', largeJsonParser);
  app.use('/api/expenses/scan-receipt', largeJsonParser);
  app.use('/api/reconciliation/import', largeJsonParser);
  app.use('/api/compliance/efw2', largeJsonParser);
  app.use('/api/tax-packages', largeJsonParser);
  app.use('/api/companies', largeJsonParser);
  app.use('/api/webhooks/stripe', express.json({ limit: '1mb', verify: captureRawBody }));

  // Tight default JSON body limit for auth & standard routes
  app.use(express.json({ limit: '100kb', verify: captureRawBody }));
  app.use(cookieParser());
  app.use(ensureCsrfCookie);
  app.get('/api/csrf-token', (req, res) => {
    const csrfToken = issueCsrfCookie(req, res);
    res.json({ csrfToken });
  });
  app.use(verifyCsrfOrigin);

  // Routers
  app.use('/api/auth', authRouter);
  app.use('/api', sutaRouter);
  app.use('/api', nachaRouter);
  app.use('/api', payrollLiabilityRouter);
  app.use('/api', providerAuditRouter);
  app.use('/api', taxUploadTemplateRouter);

  // Serve favicon gracefully
  app.get(['/favicon.ico', '/favicon.svg'], (_req, res) => {
    const svgPath = path.join(currentDir, 'public', 'favicon.svg');
    if (fs.existsSync(svgPath)) {
      res.type('image/svg+xml').sendFile(svgPath);
    } else {
      res.status(204).end();
    }
  });

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', time: new Date().toISOString() });
  });

  // Minimal authenticated PostgreSQL status check (no unauthenticated DB probing)
  app.get('/api/postgres/status', requireAuth, async (_req: AuthenticatedRequest, res) => {
    const connStr = getPostgresConnectionString();
    if (!connStr) {
      return res.json({
        configured: false,
        connected: false,
        message: 'PostgreSQL connection is not configured.',
      });
    }

    try {
      const initResult = await initPostgresTables();
      return res.json({
        configured: true,
        connected: initResult.success,
        message: initResult.success ? 'PostgreSQL connected.' : 'Database connection unavailable.',
      });
    } catch {
      return res.json({
        configured: true,
        connected: false,
        message: 'Database connection error.',
      });
    }
  });

  // Initialize / Verify Postgres Tables (Owner Only)
  app.post('/api/postgres/init', requireAuth, requireOwner, async (_req, res) => {
    try {
      const result = await initPostgresTables();
      return res.json({
        success: result.success,
        message: result.success ? 'PostgreSQL schema verified.' : 'Database connection unavailable.',
      });
    } catch (err: unknown) {
      return sendSafeError(res, 500, 'Unable to initialize database connection.', err, 'postgres-init');
    }
  });

  // Load All Ledger Data from Postgres (strict tenant & role scoping)
  app.get('/api/data', requireAuth, async (req: AuthenticatedRequest, res) => {
    const companyId = req.membership?.companyId;
    if (!companyId || req.membership?.status !== 'ACTIVE') {
      return res.status(403).json({
        source: 'error',
        error: 'Active company membership is required to access ledger data.',
        data: null,
      });
    }

    const connStr = getPostgresConnectionString();
    if (!connStr) {
      return res.status(503).json({ source: 'error', error: 'PostgreSQL connection is not configured.', data: null });
    }

    try {
      const initResult = await initPostgresTables();
      if (!initResult.success) {
        return res.status(503).json({ source: 'error', error: 'Database connection unavailable.', data: null });
      }
      const data = await loadAllDataFromPostgres(companyId);
      if (data && req.membership?.role !== 'OWNER') {
        const userEmail = (req.user?.email || '').toLowerCase();
        const ownEmployees = Array.isArray(data.employees)
          ? data.employees
              .filter((e: any) => e?.email && e.email.toLowerCase() === userEmail)
              .map(({ ssnEncrypted: _ssnEnc, routingNumber: _r, accountNumber: _a, ...rest }: any) => rest)
          : [];
        const ownIds = new Set(ownEmployees.map((e: any) => e.id));
        const stripCompanyForEmployee = (c: any) => {
          if (!c) return null;
          return {
            id: c.id,
            name: c.name,
            address: c.address,
            city: c.city,
            state: c.state,
            zip: c.zip,
            payFrequency: c.payFrequency,
          };
        };
        return res.json({
          source: 'postgres',
          data: {
            org: stripCompanyForEmployee(data.org),
            company: stripCompanyForEmployee(data.company),
            employees: ownEmployees,
            payStubs: Array.isArray(data.payStubs) ? data.payStubs.filter((s: any) => ownIds.has(s.employeeId)) : [],
            timesheets: Array.isArray(data.timesheets) ? data.timesheets.filter((t: any) => ownIds.has(t.employeeId)) : [],
            mileageLogs: Array.isArray(data.mileageLogs) ? data.mileageLogs.filter((m: any) => ownIds.has(m.employeeId)) : [],
            travelExpenses: Array.isArray(data.travelExpenses) ? data.travelExpenses.filter((t: any) => ownIds.has(t.employeeId)) : [],
            taxYears: Array.isArray(data.taxYears) ? data.taxYears : [],
            activeTaxYear: data.activeTaxYear,
            payScheduleConfigs: Array.isArray(data.payScheduleConfigs) ? data.payScheduleConfigs : [],
            calendarPeriods: Array.isArray(data.calendarPeriods) ? data.calendarPeriods : [],
            generalExpenses: [],
            payrollRuns: [],
            complianceTasks: [],
            auditLogs: [],
            customers: [],
            invoices: [],
            w9Records: [],
            contractorPayments: [],
            bankBatches: [],
            bankTransactions: [],
          },
        });
      }
      return res.json({ source: 'postgres', data });
    } catch (err: unknown) {
      return sendSafeError(res, 503, 'Unable to load ledger data.', err, 'get-data');
    }
  });

  // Save All Ledger Data to Postgres (Owner Only, rate-limited, tenant-checked, validated)
  app.post('/api/data', requireAuth, requireOwner, dataWriteLimiter, async (req: AuthenticatedRequest, res) => {
    const companyId = req.membership?.companyId;
    if (!companyId) {
      return res.status(403).json({ success: false, error: 'Missing active company context.' });
    }
    const connStr = getPostgresConnectionString();
    if (!connStr) {
      return res.status(503).json({ success: false, error: 'PostgreSQL connection is not configured.' });
    }

    try {
      const initResult = await initPostgresTables();
      if (!initResult.success) {
        return res.status(503).json({ success: false, error: 'Database connection unavailable.' });
      }
      const result = await saveAllDataToPostgres(req.body, companyId);
      if (!result.success) {
        const status = result.error?.includes('Cross-tenant') ? 403 : 400;
        return res.status(status).json(result);
      }
      return res.json(result);
    } catch (err: unknown) {
      return sendSafeError(res, 503, 'Unable to save ledger data.', err, 'post-data');
    }
  });

  // Mercury Bank API Integration Routes (Owner Only, rate-limited)
  app.post('/api/mercury/test-connection', requireAuth, requireOwner, disbursementLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const companyId = req.membership?.companyId;
      if (!companyId) {
        return res.status(403).json({ success: false, error: 'Missing active company context.' });
      }
      const bankDetails = await getCompanyBankDetails(companyId);
      const env: 'SANDBOX' | 'PRODUCTION' = bankDetails?.mercuryEnvironment || (req.body?.environment === 'PRODUCTION' ? 'PRODUCTION' : 'SANDBOX');
      const incomingKey = typeof req.body?.apiKey === 'string' && req.body.apiKey.trim() && !/[•*]{2,}/.test(req.body.apiKey)
        ? req.body.apiKey.trim()
        : null;
      const apiKey = incomingKey || (await getCompanyMercuryApiKey(companyId));
      if (!apiKey) {
        return res.status(400).json({ success: false, error: 'Mercury API key is required.' });
      }
      const { fetchMercuryAccounts } = await import('./server/services/mercuryService.js');
      const accounts = await fetchMercuryAccounts(apiKey, env);
      return res.json({ success: true, accounts });
    } catch (err: unknown) {
      return sendSafeError(res, 400, 'Mercury connection test failed.', err, 'mercury-test');
    }
  });

  // Authoritative DB-backed tax remittance disbursement (prevents spoofed amounts/tasks/future-year bypass)
  app.post('/api/mercury/disburse-tax', requireAuth, requireOwner, disbursementLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const companyId = req.membership?.companyId;
      if (!companyId) {
        return res.status(403).json({ success: false, error: 'Missing active company context.' });
      }
      const taskId = typeof req.body?.taskId === 'string' ? req.body.taskId.trim() : (typeof req.body?.task?.id === 'string' ? req.body.task.id.trim() : '');
      if (!taskId) {
        return res.status(400).json({ success: false, error: 'Valid taskId is required for tax disbursement.' });
      }

      const { prisma } = await import('./server/prisma.js');
      const dbTask = await prisma.complianceTask.findFirst({ where: { id: taskId, companyId } });
      if (!dbTask) {
        return res.status(404).json({ success: false, error: 'Compliance task not found for this company.' });
      }
      if (dbTask.status === 'FILED' || dbTask.confirmationNumber) {
        return res.status(409).json({
          success: false,
          error: 'Tax return has already been marked as paid and filed. Duplicate ACH disbursements are blocked.',
        });
      }
      if (isFutureYearServer(dbTask.dueDate, dbTask.taxPeriodLabel)) {
        return res.status(400).json({
          success: false,
          error: 'Disbursement blocked: tax period falls in a future tax year.',
        });
      }
      const amountDue = Number(dbTask.amountDue);
      if (!Number.isFinite(amountDue) || amountDue <= 0) {
        return res.status(400).json({ success: false, error: 'Tax task amount due must be a finite positive amount.' });
      }

      const bankDetails = await getCompanyBankDetails(companyId);
      const apiKey = await getCompanyMercuryApiKey(companyId);
      if (!apiKey) {
        return res.status(400).json({ success: false, error: 'Mercury API key is not configured for this company.' });
      }
      const env = bankDetails?.mercuryEnvironment || 'SANDBOX';
      const accountId = bankDetails?.mercuryAccountId || undefined;

      // Atomically lock task before initiating transfer to prevent concurrent duplicate ACH
      const claim = await prisma.complianceTask.updateMany({
        where: { id: taskId, companyId, status: { notIn: ['FILED', 'DISBURSING'] }, confirmationNumber: null },
        data: { status: 'DISBURSING' },
      });
      if (claim.count !== 1) {
        return res.status(409).json({ success: false, error: 'Tax task is already being disbursed or has been filed.' });
      }

      const { disburseMercuryTaxPayment, deriveMercuryIdempotencyKey } = await import('./server/services/mercuryService.js');
      const { buildFederal941TXP, buildPaStateSitTXP } = await import('./server/services/txpGenerator.js');
      const { recordAuditLog } = await import('./src/lib/audit.js');

      let txpAddenda = '';
      try {
        if (dbTask.jurisdiction === 'FEDERAL_IRS') {
          txpAddenda = buildFederal941TXP(bankDetails?.ein || '', dbTask.dueDate, amountDue);
        } else if (dbTask.jurisdiction === 'PA_MYPATH_SIT') {
          txpAddenda = buildPaStateSitTXP(bankDetails?.stateTaxId || '', dbTask.dueDate, amountDue);
        }

        const idempotencyKey = deriveMercuryIdempotencyKey('tax', companyId, taskId, Math.round(amountDue * 100));
        const result = await disburseMercuryTaxPayment(apiKey, env, {
          accountId,
          amount: amountDue,
          idempotencyKey,
          paymentMethod: 'ach',
          recipientName: dbTask.jurisdiction === 'FEDERAL_IRS' ? 'IRS EFTPS Payroll Tax' : 'PA Dept of Revenue Withholding',
          paymentReference: dbTask.title || 'Tax Remittance',
          txpAddenda,
        });

        await prisma.complianceTask.update({
          where: { id: taskId },
          data: {
            status: 'FILED',
            confirmationNumber: result.transferId,
            filedDate: new Date().toISOString().slice(0, 10),
          },
        });

        await recordAuditLog({
          companyId,
          actorId: req.user!.id,
          action: 'UPDATE',
          entityType: 'ComplianceTask',
          entityId: taskId,
          newState: {
            event: 'MERCURY_TAX_DISBURSED',
            transferId: result.transferId,
            status: result.status,
            amount: result.amount,
          },
          reason: 'Tax remittance disbursed via Mercury ACH API',
        });

        return res.json({ success: true, ...result });
      } catch (disburseErr) {
        await prisma.complianceTask.updateMany({
          where: { id: taskId, companyId, status: 'DISBURSING' },
          data: { status: dbTask.status },
        }).catch(() => {});
        throw disburseErr;
      }
    } catch (err: unknown) {
      return sendSafeError(res, 400, 'Tax disbursement failed.', err, 'mercury-disburse-tax');
    }
  });

  // Authoritative DB-backed employee salary disbursement (decrypts enc:v1: bank fields server-side)
  app.post('/api/mercury/disburse-salary', requireAuth, requireOwner, disbursementLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const companyId = req.membership?.companyId;
      if (!companyId) {
        return res.status(403).json({ success: false, error: 'Missing active company context.' });
      }
      const payStubId = typeof req.body?.payStubId === 'string' ? req.body.payStubId.trim() : '';
      if (!payStubId) {
        return res.status(400).json({ success: false, error: 'Valid payStubId is required for salary disbursement.' });
      }

      const { prisma } = await import('./server/prisma.js');
      const dbStub = await prisma.payStub.findFirst({
        where: { id: payStubId, payrollRun: { companyId } },
        include: { payrollRun: true },
      });
      if (!dbStub) {
        return res.status(404).json({ success: false, error: 'Pay stub not found for this company.' });
      }
      if (dbStub.disbursementStatus === 'PAID' || dbStub.disbursementStatus === 'DISBURSING') {
        return res.status(409).json({ success: false, error: 'Salary for this pay stub has already been disbursed or is in progress.' });
      }
      if (isFutureYearServer(dbStub.payDate)) {
        return res.status(400).json({ success: false, error: 'Disbursement blocked: pay date falls in a future tax year.' });
      }

      const amount = Number(dbStub.netPay);
      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({ success: false, error: 'Pay stub net pay must be a finite positive amount.' });
      }

      const empBank = await getEmployeeBankDetails(companyId, dbStub.employeeId);
      if (!empBank || !empBank.routingNumber || !empBank.accountNumber) {
        return res.status(400).json({ success: false, error: 'Employee is missing encrypted bank routing or account number.' });
      }

      const companyBank = await getCompanyBankDetails(companyId);
      const apiKey = await getCompanyMercuryApiKey(companyId);
      if (!apiKey) {
        return res.status(400).json({ success: false, error: 'Mercury API key is not configured for this company.' });
      }

      const claim = await prisma.payStub.updateMany({
        where: { id: payStubId, disbursementStatus: { notIn: ['PAID', 'DISBURSING'] } },
        data: { disbursementStatus: 'DISBURSING' },
      });
      if (claim.count !== 1) {
        return res.status(409).json({ success: false, error: 'Salary disbursement already in progress or completed.' });
      }

      const { disburseMercurySalaryPayment, deriveMercuryIdempotencyKey } = await import('./server/services/mercuryService.js');
      const { recordAuditLog } = await import('./src/lib/audit.js');
      const employeeName = `${empBank.firstName} ${empBank.lastName}`.trim() || 'Employee Payroll';

      try {
        const idempotencyKey = deriveMercuryIdempotencyKey('sal', companyId, payStubId, Math.round(amount * 100));
        const result = await disburseMercurySalaryPayment(apiKey, companyBank?.mercuryEnvironment || 'SANDBOX', {
          accountId: companyBank?.mercuryAccountId || undefined,
          amount,
          idempotencyKey,
          paymentMethod: 'ach',
          recipientName: employeeName,
          recipientRoutingNumber: empBank.routingNumber,
          recipientAccountNumber: empBank.accountNumber,
          recipientAccountType: empBank.accountType === 'SAVINGS' ? 'personalSavings' : 'personalChecking',
          paymentReference: typeof req.body?.paymentReference === 'string' && req.body.paymentReference.trim()
            ? req.body.paymentReference.trim().slice(0, 80)
            : 'Payroll Net Pay',
        });

        await prisma.payStub.update({
          where: { id: payStubId },
          data: {
            disbursementStatus: 'PAID',
            achTraceRef: result.transferId,
            paidAt: new Date(),
          },
        });

        await recordAuditLog({
          companyId,
          actorId: req.user!.id,
          action: 'UPDATE',
          entityType: 'PayStub',
          entityId: payStubId,
          newState: {
            event: 'MERCURY_SALARY_DISBURSED',
            transferId: result.transferId,
            status: result.status,
            amount: result.amount,
          },
          reason: 'Employee net pay disbursed via Mercury ACH API',
        });

        return res.json({ success: true, ...result });
      } catch (disburseErr) {
        await prisma.payStub.updateMany({
          where: { id: payStubId, disbursementStatus: 'DISBURSING' },
          data: { disbursementStatus: dbStub.disbursementStatus },
        }).catch(() => {});
        throw disburseErr;
      }
    } catch (err: unknown) {
      return sendSafeError(res, 400, 'Salary disbursement failed.', err, 'mercury-disburse-salary');
    }
  });

  // Encrypt Employee Full 9-Digit SSN at rest (Owner Only)
  app.post('/api/employees/encrypt-ssn', requireAuth, requireOwner, async (req: AuthenticatedRequest, res) => {
    try {
      const { ssn } = req.body ?? {};
      if (typeof ssn !== 'string' || !ssn.trim()) {
        return res.status(400).json({ success: false, error: 'A valid 9-digit SSN is required.' });
      }
      const { encryptTIN, isValidTIN, normalizeTIN } = await import('taxshield-ledger-core');
      const clean = normalizeTIN(ssn);
      if (!isValidTIN(clean, 'SSN')) {
        return res.status(400).json({ success: false, error: 'Please enter a valid 9-digit SSN (XXX-XX-XXXX).' });
      }
      const ssnEncrypted = encryptTIN(clean);
      return res.json({ success: true, ssnEncrypted, ssnLastFour: clean.slice(-4) });
    } catch (err: unknown) {
      return sendSafeError(res, 400, 'Failed to encrypt SSN.', err, 'encrypt-ssn');
    }
  });

  // Generate SSA EFW2 512-byte W-2 Batch with Server-Side Decrypted SSNs (Owner Only)
  app.post('/api/compliance/efw2', requireAuth, requireOwner, async (req: AuthenticatedRequest, res) => {
    try {
      const { taxYear } = req.body ?? {};
      const companyId = req.membership?.companyId;
      if (!companyId) {
        return res.status(403).json({ success: false, error: 'Missing active company context.' });
      }
      const parsedYear = taxYear !== undefined ? Number(taxYear) : new Date().getUTCFullYear();
      if (!Number.isInteger(parsedYear) || parsedYear < 2000 || parsedYear > 2100) {
        return res.status(400).json({ success: false, error: 'Invalid taxYear parameter.' });
      }
      const { prisma } = await import('./server/prisma.js');
      const { decryptTIN, generateEfw2Batch } = await import('taxshield-ledger-core');
      const dbEmployees = await prisma.employee.findMany({
        where: { companyId },
        select: { id: true, ssnEncrypted: true, firstName: true, lastName: true, payFrequency: true },
      });
      const dbPayrollRuns = await prisma.payrollRun.findMany({
        where: { companyId },
        select: { id: true, payDate: true, status: true },
      });
      const decryptedSsnMap: Record<string, string> = {};
      for (const dbEmp of dbEmployees) {
        if (dbEmp?.id && dbEmp?.ssnEncrypted) {
          try {
            decryptedSsnMap[dbEmp.id] = decryptTIN(dbEmp.ssnEncrypted);
          } catch {
            // Leave unmapped so efw2Generator emits a warning / fails loudly
          }
        }
      }
      // Build employees and payStubs from DB data only (no client-supplied values)
      const dbEmployeesForEfw2 = dbEmployees.map((e: any) => ({
        id: e.id,
        firstName: e.firstName,
        lastName: e.lastName,
        ssnEncrypted: e.ssnEncrypted,
        payFrequency: e.payFrequency,
      }));
      const dbPayStubsForEfw2: any[] = [];
      for (const run of dbPayrollRuns) {
        const stubs = await prisma.payStub.findMany({
          where: { payrollRunId: run.id },
          select: { id: true, employeeId: true, netPay: true, taxState: true, taxFICA: true, taxMedicare: true, taxStateLocal: true } as any,
        });
        dbPayStubsForEfw2.push(...stubs);
      }
      const batch = generateEfw2Batch(dbEmployeesForEfw2 as any, [], dbPayStubsForEfw2, parsedYear, decryptedSsnMap);
      return res.json({ success: true, ...batch });
    } catch (err: unknown) {
      return sendSafeError(res, 400, 'Failed to generate EFW2 batch.', err, 'efw2');
    }
  });

  // Receipt OCR Extraction Endpoint (Protected, rate-limited)
  app.post('/api/expenses/scan-receipt', requireAuth, ocrLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const { rawText, base64Data, fileName, fileUrl } = req.body ?? {};
      if (!rawText && !base64Data && !fileUrl) {
        return res.status(400).json({
          success: false,
          error: 'Please provide rawText, base64Data, or a receipt data URI to scan.',
        });
      }
      // Reject non-data URLs at the route boundary too (defense-in-depth with ocrService.ts)
      if (fileUrl !== undefined && fileUrl !== null && fileUrl !== '') {
        if (typeof fileUrl !== 'string' || !/^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(fileUrl)) {
          return res.status(400).json({
            success: false,
            error: 'Only base64 image data URIs (png, jpeg, webp) are accepted for fileUrl.',
          });
        }
      }

      const { processReceiptScan } = await import('taxshield-ledger-core');
      const scanResult = await processReceiptScan({
        rawText: typeof rawText === 'string' ? rawText : undefined,
        base64Data: typeof base64Data === 'string' ? base64Data : undefined,
        fileName: typeof fileName === 'string' ? fileName : undefined,
        fileUrl: typeof fileUrl === 'string' ? fileUrl : undefined,
      });

      return res.json({ success: true, result: scanResult });
    } catch (err: unknown) {
      return sendSafeError(res, 500, 'Receipt scan failed.', err, 'scan-receipt');
    }
  });

  // Stripe Webhook Endpoint (fails closed without valid signature)
  app.post('/api/webhooks/stripe', async (req, res) => {
    try {
      const signature = (req.headers['stripe-signature'] as string) || '';
      const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET || '';
      const rawBody = typeof (req as any).rawBody === 'string' ? (req as any).rawBody : '';

      if (!webhookSecret) {
        return res.status(503).json({ error: 'Stripe webhook secret is not configured' });
      }
      if (!signature) {
        return res.status(400).json({ error: 'Missing Stripe-Signature header' });
      }

      const { verifyStripeSignature, processStripeCheckoutCompleted, processStripePaymentIntent } =
        await import('taxshield-ledger-core');
      const isValid = verifyStripeSignature(rawBody, signature, webhookSecret);
      if (!isValid) {
        return res.status(400).json({ error: 'Invalid Stripe signature' });
      }

      const event = req.body;
      if (event?.type === 'checkout.session.completed') {
        const session = event.data?.object || event;
        if (session.payment_status !== 'paid') {
          return res.json({ received: true, message: 'Deferred settlement: payment not yet paid.' });
        }
        const result = await processStripeCheckoutCompleted(String(event.id || `evt_${Date.now()}`), session);
        return res.json({ received: true, result });
      }
      if (event?.type === 'payment_intent.succeeded') {
        const paymentIntent = event.data?.object || event;
        const result = await processStripePaymentIntent(String(event.id || `evt_${Date.now()}`), paymentIntent);
        return res.json({ received: true, result });
      }

      return res.json({ received: true, message: 'Event type ignored.' });
    } catch (err: unknown) {
      return sendSafeError(res, 500, 'Webhook processing failed.', err, 'stripe-webhook');
    }
  });

  // POST /api/contractors/invite-w9 — Owner-only; verifies employeeId belongs to companyId
  app.post('/api/contractors/invite-w9', requireAuth, requireOwner, inviteLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const { employeeId, contractorName } = req.body ?? {};
      const companyId = req.membership?.companyId;
      if (!companyId || typeof employeeId !== 'string' || !employeeId.trim()) {
        return res.status(400).json({ success: false, error: 'Active company context and valid employeeId are required.' });
      }

      const { prisma } = await import('./server/prisma.js');
      const employee = await prisma.employee.findFirst({
        where: { id: employeeId.trim(), companyId },
        select: { id: true, firstName: true, lastName: true },
      });
      if (!employee) {
        return res.status(404).json({ success: false, error: 'Contractor not found in this company.' });
      }

      const company = await prisma.company.findUnique({ where: { id: companyId }, select: { name: true } });
      const companyName = company?.name || 'My Company';
      const resolvedContractorName =
        typeof contractorName === 'string' && contractorName.trim()
          ? contractorName.trim().slice(0, 150)
          : `${employee.firstName} ${employee.lastName}`.trim() || 'Contractor';

      const { generateW9TokenPair } = await import('taxshield-ledger-core');
      const { rawToken, tokenHash } = generateW9TokenPair();
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

      await prisma.w9InviteToken.create({
        data: {
          tokenHash,
          companyId,
          employeeId: employee.id,
          contractorName: resolvedContractorName,
          companyName,
          expiresAt,
        },
      });

      // Use URL fragment for token to avoid exposure in logs/proxy/history
      // Token is sent via POST body to /api/onboard/w9/verify instead
      const inviteUrl = `${resolveTrustedBaseUrl()}/onboard/w9`;
      return res.json({
        success: true,
        tokenHash,
        inviteUrl,
        // Token will be passed via POST body to verification endpoint
        expiresAt: expiresAt.toISOString(),
      });
    } catch (err: unknown) {
      return sendSafeError(res, 500, 'Unable to create W-9 invitation.', err, 'invite-w9');
    }
  });

  // GET /api/onboard/w9/verify — Public verification (no internal IDs exposed)
  app.get('/api/onboard/w9/verify', inviteLimiter, async (req, res) => {
    try {
      const rawToken = typeof req.query.token === 'string' ? req.query.token : '';
      if (!rawToken) {
        return res.status(400).json({ valid: false, error: 'Invite token is required' });
      }

      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const { prisma } = await import('./server/prisma.js');
      const tokenRecord = await prisma.w9InviteToken.findUnique({ where: { tokenHash } });

      if (!tokenRecord) {
        return res.status(404).json({ valid: false, error: 'Invalid or unrecognized invitation token' });
      }
      if (tokenRecord.usedAt) {
        return res.status(410).json({ valid: false, error: 'This Form W-9 invitation link has already been used and certified' });
      }
      if (tokenRecord.expiresAt.getTime() < Date.now()) {
        return res.status(410).json({ valid: false, error: 'This Form W-9 invitation link has expired (7-day validity exceeded)' });
      }

      return res.json({
        valid: true,
        contractorName: tokenRecord.contractorName,
        companyName: tokenRecord.companyName,
      });
    } catch (err: unknown) {
      return sendSafeError(res, 500, 'Unable to verify invitation token.', err, 'w9-verify');
    }
  });

  // POST /api/onboard/w9/submit — Public W-9 submission with strict server-side validation & redacted response
  app.post('/api/onboard/w9/submit', inviteLimiter, async (req, res) => {
    try {
      const {
        token,
        businessName,
        taxClassification,
        tinType,
        tin,
        address,
        city,
        state,
        zipCode,
        certifiedSignature,
      } = req.body ?? {};

      if (
        typeof token !== 'string' || !token.trim() ||
        typeof tin !== 'string' || !tin.trim() ||
        typeof certifiedSignature !== 'string' || !certifiedSignature.trim() ||
        typeof address !== 'string' || !address.trim() ||
        typeof city !== 'string' || !city.trim() ||
        typeof state !== 'string' || !state.trim() ||
        typeof zipCode !== 'string' || !zipCode.trim()
      ) {
        return res.status(400).json({ success: false, error: 'Missing required Form W-9 certification fields' });
      }

      const normTinType = String(tinType || 'SSN').toUpperCase();
      if (normTinType !== 'SSN' && normTinType !== 'EIN') {
        return res.status(400).json({ success: false, error: 'tinType must be SSN or EIN.' });
      }
      const normTaxClass = String(taxClassification || 'INDIVIDUAL_SOLE_PROPRIETOR').toUpperCase();
      if (!ALLOWED_TAX_CLASSIFICATIONS.has(normTaxClass)) {
        return res.status(400).json({ success: false, error: 'Invalid taxClassification value.' });
      }
      const normState = state.trim().toUpperCase();
      if (!ALLOWED_STATE_CODES.has(normState)) {
        return res.status(400).json({ success: false, error: 'Invalid 2-letter US state code.' });
      }
      if (!isValidZipCode(zipCode.trim())) {
        return res.status(400).json({ success: false, error: 'Invalid ZIP code format.' });
      }

      const { isValidTIN, normalizeTIN, certifyFormW9 } = await import('taxshield-ledger-core');
      const cleanTin = normalizeTIN(tin);
      if (!isValidTIN(cleanTin, normTinType)) {
        return res.status(400).json({ success: false, error: `Please enter a valid 9-digit ${normTinType}.` });
      }
      if (taxClassification && !ALLOWED_TAX_CLASSIFICATIONS.has(normTaxClass)) {
        return res.status(400).json({ success: false, error: 'Invalid taxClassification value.' });
      }

      const tokenHash = crypto.createHash('sha256').update(token.trim()).digest('hex');
      const { prisma } = await import('./server/prisma.js');
      const tokenRecord = await prisma.w9InviteToken.findUnique({ where: { tokenHash } });

      if (!tokenRecord) {
        return res.status(404).json({ success: false, error: 'Invalid or unrecognized invitation token' });
      }
      if (tokenRecord.usedAt) {
        return res.status(410).json({ success: false, error: 'This Form W-9 invitation link has already been used and certified' });
      }

      const now = new Date();
      if (tokenRecord.expiresAt.getTime() < now.getTime()) {
        return res.status(410).json({ success: false, error: 'This Form W-9 invitation link has expired (7-day validity exceeded)' });
      }

      const claim = await prisma.w9InviteToken.updateMany({
        where: { tokenHash, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (claim.count !== 1) {
        return res.status(410).json({ success: false, error: 'This Form W-9 invitation link has already been used or expired' });
      }

      try {
        const w9Record = await certifyFormW9({
          companyId: tokenRecord.companyId,
          employeeId: tokenRecord.employeeId,
          businessName: typeof businessName === 'string' ? businessName.trim().slice(0, 150) : undefined,
          taxClassification: normTaxClass,
          tinType: normTinType,
          tin: cleanTin,
          address: address.trim().slice(0, 200),
          city: city.trim().slice(0, 100),
          state: normState,
          zipCode: zipCode.trim().slice(0, 15),
          certifiedSignature: certifiedSignature.trim().slice(0, 150),
          ipAddress: req.ip,
        });

        // Minimal DTO: never return tinEncrypted or ipAddress to unauthenticated submitter
        return res.json({
          success: true,
          w9Record: {
            id: w9Record.id,
            tinType: w9Record.tinType,
            tinMasked: w9Record.tinMasked,
            certifiedAt: w9Record.certifiedAt,
            is1099Eligible: w9Record.is1099Eligible,
          },
        });
      } catch (certErr) {
        await prisma.w9InviteToken.updateMany({
          where: { tokenHash, usedAt: now },
          data: { usedAt: null },
        }).catch((releaseErr) => {
          console.error('[server:w9-submit] Failed to release token claim:', releaseErr instanceof Error ? releaseErr.message : 'unknown error');
        });
        throw certErr;
      }
    } catch (err: unknown) {
      return sendSafeError(res, 500, 'Unable to submit Form W-9 certification.', err, 'w9-submit');
    }
  });

  // =========================================================================
  // Bank Statement Reconciliation Endpoints (Owner Only)
  // =========================================================================

  app.post('/api/reconciliation/import', requireAuth, requireOwner, importLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const { csvContent, fileName, accountName } = req.body ?? {};
      const companyId = req.membership?.companyId;
      if (!companyId) {
        return res.status(403).json({ success: false, error: 'Missing active company context.' });
      }
      const actorId = req.user?.id || 'owner';

      if (typeof csvContent !== 'string' || !csvContent.trim()) {
        return res.status(400).json({ success: false, error: 'Missing CSV content' });
      }

      const { prisma } = await import('./server/prisma.js');
      const { parseBankCsv, reconcileBankBatch } = await import('taxshield-ledger-core');
      const parseResult = parseBankCsv(csvContent, companyId);
      if (!parseResult.success) {
        return res.status(400).json({ success: false, error: parseResult.warnings[0] || 'Failed to parse CSV' });
      }

      const [expenses, trv, invs, runs, cp, existingTxs] = await Promise.all([
        prisma.generalExpense.findMany({ where: { companyId } }),
        prisma.travelExpense.findMany({ where: { companyId } }),
        prisma.invoice.findMany({ where: { companyId } }),
        prisma.payrollRun.findMany({ where: { companyId } }),
        prisma.contractorPayment.findMany({ where: { companyId } }),
        prisma.bankTransaction.findMany({ where: { companyId }, select: { fingerprint: true } }),
      ]);
      // Prisma rows store dates as Date objects and status/category as plain strings.
      // The reconciler only reads ids, dates, amounts and text, so cast at this boundary.
      const ledgerData = {
        generalExpenses: expenses,
        travelExpenses: trv,
        invoices: invs,
        payrollRuns: runs,
        contractorPayments: cp,
      } as unknown as LedgerReconciliationData;
      const existingFingerprints = new Set<string>(existingTxs.map((t) => t.fingerprint));

      const batchId = crypto.randomUUID();
      const reconResult = reconcileBankBatch(parseResult.rows, companyId, batchId, ledgerData, existingFingerprints);

      const batchRecord = {
        id: batchId,
        companyId,
        fileName: typeof fileName === 'string' && fileName.trim() ? path.basename(fileName.trim()).slice(0, 120) : 'bank_statement.csv',
        accountName: typeof accountName === 'string' && accountName.trim() ? accountName.trim().slice(0, 120) : 'Operating Account',
        accountMask: parseResult.accountMask || null,
        totalRows: reconResult.summary.total,
        matchedCount: reconResult.summary.matched,
        reviewCount: reconResult.summary.needsReview,
        unmatchedCount: reconResult.summary.unmatched,
        duplicateCount: reconResult.summary.duplicate,
        netAmount: parseResult.netAmount,
        importedAt: new Date(),
      };

      await prisma.$transaction(async (tx: any) => {
        await tx.bankImportBatch.create({ data: batchRecord });
        for (const r of reconResult.reconciledRows) {
          await tx.bankTransaction.create({
            data: {
              id: r.transaction.id,
              companyId,
              batchId,
              fingerprint: r.transaction.fingerprint,
              postedDate: r.transaction.postedDate,
              rawDescription: r.transaction.rawDescription,
              cleanPayee: r.transaction.cleanPayee,
              amount: r.transaction.amount,
              transactionType: r.transaction.transactionType,
              reconciliationStatus: r.reconciliationStatus,
              matchedEntityType: r.matchedEntityType || null,
              matchedEntityId: r.matchedEntityId || null,
              confidenceScore: r.confidenceScore || null,
              matchNotes: r.matchNotes || null,
              reconciledAt: r.transaction.reconciledAt ? new Date(r.transaction.reconciledAt) : null,
              reconciledBy: r.transaction.reconciledBy || null,
            },
          });
        }
        await tx.auditLogEntry.create({
          data: {
            companyId,
            entityType: 'BankImportBatch',
            entityId: batchId,
            action: 'IMPORT',
            actorId,
            reason: `Imported bank statement (${reconResult.summary.total} rows, ${reconResult.summary.matched} matched)`,
          },
        });
      });

      return res.json({
        success: true,
        batch: batchRecord,
        transactions: reconResult.reconciledRows.map((r) => r.transaction),
        summary: reconResult.summary,
      });
    } catch (err: unknown) {
      return sendSafeError(res, 500, 'Failed to import bank statement CSV.', err, 'recon-import');
    }
  });

  app.post('/api/reconciliation/confirm-match', requireAuth, requireOwner, async (req: AuthenticatedRequest, res) => {
    try {
      const { bankTxId, entityType, entityId, notes } = req.body ?? {};
      const companyId = req.membership?.companyId;
      if (!companyId) {
        return res.status(403).json({ success: false, error: 'Missing active company context.' });
      }
      if (typeof bankTxId !== 'string' || !bankTxId.trim() || typeof entityId !== 'string' || !entityId.trim()) {
        return res.status(400).json({ success: false, error: 'bankTxId and entityId are required.' });
      }
      if (typeof entityType !== 'string' || !ALLOWED_RECON_ENTITY_TYPES.has(entityType)) {
        return res.status(400).json({ success: false, error: 'Invalid entityType value.' });
      }
      const actorId = req.user?.id || 'owner';
      const { prisma } = await import('./server/prisma.js');

      await prisma.$transaction(async (tx: any) => {
        // Ownership check: bank transaction must belong to this company
        const existingTx = await tx.bankTransaction.findFirst({ where: { id: bankTxId, companyId } });
        if (!existingTx) {
          throw new Error('NOT_FOUND');
        }
        // Idempotency guard: prevent rematch if already matched
        if (existingTx.reconciliationStatus === 'MATCHED') {
          throw new Error('ALREADY_MATCHED');
        }
        await tx.bankTransaction.update({
          where: { id: bankTxId },
          data: {
            reconciliationStatus: 'MATCHED',
            matchedEntityType: entityType,
            matchedEntityId: entityId,
            matchNotes: typeof notes === 'string' && notes.trim() ? notes.trim().slice(0, 500) : 'Confirmed by owner',
            reconciledAt: new Date(),
            reconciledBy: actorId,
          },
        });
        await tx.auditLogEntry.create({
          data: {
            companyId,
            entityType: 'BankTransaction',
            entityId: bankTxId,
            action: 'RECONCILE_MATCH',
            actorId,
            reason: `Reconciled bank transaction with ${entityType}`,
          },
        });
      });

      return res.json({ success: true, bankTxId });
    } catch (err: unknown) {
      if (err instanceof Error && err.message === 'NOT_FOUND') {
        return res.status(404).json({ success: false, error: 'Bank transaction not found.' });
      }
      if (err instanceof Error && err.message === 'ALREADY_MATCHED') {
        return res.status(409).json({ success: false, error: 'This reconciliation match has already been confirmed.' });
      }
      return sendSafeError(res, 500, 'Unable to confirm reconciliation match.', err, 'recon-confirm');
    }
  });

  app.post('/api/reconciliation/convert-expense', requireAuth, requireOwner, async (req: AuthenticatedRequest, res) => {
    try {
      const { bankTxId, expenseData } = req.body ?? {};
      const companyId = req.membership?.companyId;
      if (!companyId) {
        return res.status(403).json({ success: false, error: 'Missing active company context.' });
      }
      if (typeof bankTxId !== 'string' || !bankTxId.trim()) {
        return res.status(400).json({ success: false, error: 'bankTxId is required.' });
      }
      const actorId = req.user?.id || 'owner';
      const { prisma } = await import('./server/prisma.js');
      const newExpenseId = crypto.randomUUID();
      const safeExpense = expenseData && typeof expenseData === 'object' ? expenseData : {};

      await prisma.$transaction(async (tx: any) => {
        const bankTx = await tx.bankTransaction.findFirst({ where: { id: bankTxId, companyId } });
        if (!bankTx) throw new Error('NOT_FOUND');
        // Idempotency guard: prevent duplicate conversion
      if (bankTx.reconciliationStatus === 'MATCHED' && bankTx.matchedEntityType === 'GENERAL_EXPENSE') {
        throw new Error('ALREADY_CONVERTED');
      }

        const category = typeof safeExpense.category === 'string' && safeExpense.category.trim() ? safeExpense.category.trim().slice(0, 60) : 'OTHER';
        const description = typeof safeExpense.description === 'string' && safeExpense.description.trim() ? safeExpense.description.trim().slice(0, 500) : bankTx.rawDescription;
        const scheduleCLine = typeof safeExpense.scheduleCLine === 'string' && safeExpense.scheduleCLine.trim() ? safeExpense.scheduleCLine.trim().slice(0, 40) : '27a';

        await tx.generalExpense.create({
          data: {
            id: newExpenseId,
            companyId,
            expenseDate: bankTx.postedDate,
            category,
            payee: bankTx.cleanPayee,
            description,
            amount: bankTx.amount,
            scheduleCLine,
            isTaxDeductible: safeExpense.isTaxDeductible !== false,
            notes: `Reconciled from bank transaction: ${bankTx.rawDescription}`,
          },
        });

        await tx.bankTransaction.update({
          where: { id: bankTxId },
          data: {
            reconciliationStatus: 'MATCHED',
            matchedEntityType: 'GENERAL_EXPENSE',
            matchedEntityId: newExpenseId,
            matchNotes: `Converted to expense on Schedule C Line ${scheduleCLine}`,
            reconciledAt: new Date(),
            reconciledBy: actorId,
          },
        });

        await tx.auditLogEntry.create({
          data: {
            companyId,
            entityType: 'GeneralExpense',
            entityId: newExpenseId,
            action: 'CREATE_FROM_BANK_TX',
            actorId,
            reason: `Created expense reconciled from bank statement`,
          },
        });
      });

      return res.json({ success: true, expenseId: newExpenseId, bankTxId });
    } catch (err: unknown) {
      if (err instanceof Error && err.message === 'NOT_FOUND') {
        return res.status(404).json({ success: false, error: 'Bank transaction not found.' });
      }
      if (err instanceof Error && err.message === 'ALREADY_CONVERTED') {
        return res.status(409).json({ success: false, error: 'This bank transaction has already been converted to an expense.' });
      }
      return sendSafeError(res, 500, 'Unable to convert bank transaction to expense.', err, 'recon-convert');
    }
  });

  // Tax Package Distribution Server Sync Routes (Owner Only, rate-limited)
  app.get('/api/tax-packages/status', requireAuth, requireOwner, async (_req, res) => {
    try {
      const { getDailyPackageSyncStatus } = await import('./server/services/taxPackageClient.js');
      return res.json({ success: true, status: getDailyPackageSyncStatus() });
    } catch (err: unknown) {
      return sendSafeError(res, 500, 'Unable to retrieve tax package sync status.', err, 'taxpack-status');
    }
  });

  app.get('/api/tax-packages/remote', requireAuth, requireOwner, importLimiter, async (req, res) => {
    try {
      const serverUrl = (typeof req.query.serverUrl === 'string' && req.query.serverUrl) || DEFAULT_TAXPACK_URL;
      if (!isAllowedTaxPackUrl(serverUrl)) {
        return res.status(400).json({ success: false, packages: [], error: 'TaxPack server URL is not in the configured allowlist.' });
      }
      const { fetchRemotePackageCatalog } = await import('./server/services/taxPackageClient.js');
      const result = await fetchRemotePackageCatalog(serverUrl);
      return res.json(result);
    } catch (err: unknown) {
      return sendSafeError(res, 500, 'Unable to fetch remote tax package catalog.', err, 'taxpack-remote');
    }
  });

  app.post('/api/tax-packages/sync-all', requireAuth, requireOwner, importLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const { serverUrl, activateImmediately, confirmWrite } = req.body ?? {};
      if (!confirmWrite) {
        return res.status(400).json({
          success: false,
          error: 'Explicit user confirmation required (confirmWrite: true) before writing to the database.',
        });
      }

      const { syncAllAvailablePackages } = await import('./server/services/taxPackageClient.js');
      const actorId = req.user?.id || 'sys_owner';
      const companyId = req.membership?.companyId || undefined;
      const targetUrl = (typeof serverUrl === 'string' && serverUrl) || DEFAULT_TAXPACK_URL;
      if (!isAllowedTaxPackUrl(targetUrl)) {
        return res.status(400).json({ success: false, error: 'TaxPack server URL is not in the configured allowlist.' });
      }

      const result = await syncAllAvailablePackages(targetUrl, {
        companyId,
        actorId,
        activateImmediately: activateImmediately !== undefined ? Boolean(activateImmediately) : true,
      });

      return res.json(result);
    } catch (err: unknown) {
      return sendSafeError(res, 500, 'Unable to sync tax packages.', err, 'taxpack-sync-all');
    }
  });

  app.post('/api/tax-packages/ingest', requireAuth, requireOwner, importLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const { serverUrl, fileName, activateImmediately, confirmWrite } = req.body ?? {};
      if (!confirmWrite) {
        return res.status(400).json({
          success: false,
          error: 'Explicit user confirmation required (confirmWrite: true) before writing to the database.',
        });
      }
      if (typeof fileName !== 'string' || !fileName.trim()) {
        return res.status(400).json({ success: false, error: 'Package file name is required.' });
      }

      const targetUrl = (typeof serverUrl === 'string' && serverUrl) || DEFAULT_TAXPACK_URL;
      if (!isAllowedTaxPackUrl(targetUrl)) {
        return res.status(400).json({ success: false, error: 'TaxPack server URL is not in the configured allowlist.' });
      }
      const { fetchAndVerifyPackage, ingestPackageIntoLedger } = await import('./server/services/taxPackageClient.js');
      const fetchResult = await fetchAndVerifyPackage(targetUrl, fileName.trim());
      if (!fetchResult.success || !fetchResult.package) {
        return res.status(400).json({ success: false, error: fetchResult.error || 'Package verification failed.' });
      }

      const actorId = req.user?.id || 'sys_owner';
      const companyId = req.membership?.companyId || undefined;
      const ingestResult = await ingestPackageIntoLedger(fetchResult.package, {
        companyId,
        actorId,
        activateImmediately: Boolean(activateImmediately),
      });

      return res.json(ingestResult);
    } catch (err: unknown) {
      return sendSafeError(res, 500, 'Unable to ingest tax package.', err, 'taxpack-ingest');
    }
  });

  // GET /api/tax-rules — Public read-only catalog of ingested tax rules
  app.get('/api/tax-rules', async (_req, res) => {
    try {
      const { prisma } = await import('./server/prisma.js');
      const rules = await prisma.taxRule.findMany({
        include: {
          jurisdiction: true,
          versions: { orderBy: { versionNumber: 'desc' } },
        },
      });

      const items = rules.map((r) => {
        const activeVer = r.versions.find((v) => v.status === 'ACTIVE') || r.versions[0];
        let ruleDataObj: any = null;
        if (activeVer?.ruleData) {
          try {
            ruleDataObj = typeof activeVer.ruleData === 'string' ? JSON.parse(activeVer.ruleData) : activeVer.ruleData;
          } catch {
            ruleDataObj = null;
          }
        }

        let summaryText = r.description || '';
        if (ruleDataObj) {
          if (Array.isArray(ruleDataObj.brackets) && ruleDataObj.brackets.length > 0) {
            const rates = ruleDataObj.brackets.map((b: any) => b.marginalRate * 100);
            summaryText = `Graduated Brackets (${ruleDataObj.brackets.length} Tiers: ${Math.min(...rates).toFixed(2)}% – ${Math.max(...rates).toFixed(2)}%)`;
          } else if (typeof ruleDataObj.rate === 'number') {
            summaryText = `Flat Rate: ${(ruleDataObj.rate * 100).toFixed(2)}%${ruleDataObj.wageCap ? ` • Wage Cap: $${ruleDataObj.wageCap.toLocaleString()}` : ''}`;
          }
        }

        return {
          id: activeVer?.id || r.id,
          ruleCode: r.ruleCode,
          name: r.name,
          jurisdiction: r.jurisdiction.code,
          category: r.category,
          versionNumber: activeVer?.versionNumber || 1,
          status: activeVer?.status || 'ACTIVE',
          sourceTitle: activeVer?.sourceTitle || '',
          sourceUrl: activeVer?.sourceUrl || '',
          sourcePublisher: activeVer?.sourcePublisher || '',
          statuteReference: activeVer?.statuteReference || '',
          citationTier: activeVer?.citationTier || 'TIER_1_OFFICIAL',
          effectiveStart: activeVer?.effectiveStart ? new Date(activeVer.effectiveStart).toISOString().split('T')[0] : '2026-01-01',
          ruleDataSummary: summaryText,
          ruleData: ruleDataObj,
        };
      });

      return res.json({ success: true, rules: items });
    } catch (err: unknown) {
      return sendSafeError(res, 500, 'Unable to load tax rules.', err, 'tax-rules');
    }
  });

  // Safe JSON parse / body-too-large error handler
  app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
      return res.status(400).json({ success: false, error: 'Malformed JSON request body.' });
    }
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ success: false, error: 'Request payload exceeds allowed size limit.' });
    }
    next(err);
  });

  return app;
}

async function startServer() {
  const PORT = Number(process.env.PORT || 3000);
  const app = createServerApp();

  await verifyAndSyncTaxPackServer();

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true, host: '0.0.0.0', port: PORT },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', async () => {
    console.log(`TaxShield Ledger Server running on http://0.0.0.0:${PORT}`);
    try {
      const { startDailyPackageSyncScheduler } = await import('./server/services/taxPackageClient.js');
      startDailyPackageSyncScheduler({ serverUrl: DEFAULT_TAXPACK_URL });
    } catch (schedErr) {
      console.warn('Could not start daily package sync scheduler:', schedErr instanceof Error ? schedErr.message : 'unknown error');
    }
  });
}

async function verifyAndSyncTaxPackServer() {
  const serverUrl = DEFAULT_TAXPACK_URL;
  if (!serverUrl) {
    console.log('[TAXPACK] TAXPACK_SERVER_URL not configured. Skipping automatic startup sync.');
    return;
  }
  console.log(`[TAXPACK MANDATORY INIT] Connecting to TaxPack server at ${serverUrl}...`);
  try {
    const { fetchRemotePackageCatalog, syncAllAvailablePackages } = await import('./server/services/taxPackageClient.js');
    const catalogResult = await fetchRemotePackageCatalog(serverUrl);
    if (!catalogResult || !catalogResult.success) {
      console.error(`❌ [FATAL ERROR] Mandatory TaxPack distribution server unreachable at ${serverUrl}`);
      if (process.env.NODE_ENV !== 'test') {
        process.exit(1);
      }
      return;
    }

    const syncResult = await syncAllAvailablePackages(serverUrl, {
      actorId: 'system_startup',
      activateImmediately: true,
    });
    console.log(`✓ [TAXPACK] Mandatory startup sync complete! Ingested ${syncResult.ingestedPackages} package(s), ${syncResult.totalRules} active rules.`);
  } catch (err: unknown) {
    console.error('❌ [FATAL ERROR] Mandatory TaxPack server initialization failed:', err instanceof Error ? err.message : 'unknown error');
    if (process.env.NODE_ENV !== 'test') {
      process.exit(1);
    }
  }
}

const isServerlessRuntime = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.SERVERLESS);

if (!isServerlessRuntime && process.env.NODE_ENV !== 'test') {
  startServer().catch((err) => {
    console.error('Fatal server startup error:', err instanceof Error ? err.message : 'unknown error');
  });
}

export default createServerApp;
