/**
 * Tax Filing Upload Template API Routes.
 * Manages per-company electronic tax upload templates (e.g., PA Keystone EIT/LST, myPATH)
 * and generates populated export files for payroll runs.
 */

import { Router, Response } from 'express';
import { requireAuth, requireOwner, type AuthenticatedRequest } from '../auth/middleware.js';
import { prisma } from '../prisma.js';
import {
  SUPPORTED_UPLOAD_PORTALS,
  parseTaxUploadTemplate,
  generateTaxUploadExport,
  decryptTIN,
  type UploadFileFormat,
} from 'taxshield-ledger-core';
import {
  ClientError,
  formatUtcDateOnly,
  parseStrictDateOnly,
  sendSafeError,
  setNoStoreHeaders,
  validateCompanyAccess,
} from './routeUtils.js';

export const taxUploadTemplateRouter = Router();

const MAX_TEMPLATE_BYTES = 2 * 1024 * 1024;
const PORTAL_KEY_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * GET /companies/:id/upload-templates
 * Lists all configured upload templates for the company alongside supported portal metadata.
 */
taxUploadTemplateRouter.get(
  '/companies/:id/upload-templates',
  requireAuth,
  requireOwner,
  async (req: AuthenticatedRequest, res: Response) => {
    setNoStoreHeaders(res);
    const companyId = req.params.id;
    if (!validateCompanyAccess(req, res, companyId)) return;

    try {
      const templates = await prisma.taxFilingUploadTemplate.findMany({
        where: { companyId },
        orderBy: { updatedAt: 'desc' },
      });

      return res.json({
        success: true,
        templates,
        supportedPortals: SUPPORTED_UPLOAD_PORTALS,
      });
    } catch (err: unknown) {
      return sendSafeError(res, err, 500, 'Failed to load upload templates.', 'uploadTemplate.list');
    }
  }
);

/**
 * PUT /companies/:id/upload-templates/:portalKey
 * Creates or updates an electronic tax upload template for a portal.
 * Enforces that a template file is provided whenever the upload option is enabled.
 */
taxUploadTemplateRouter.put(
  '/companies/:id/upload-templates/:portalKey',
  requireAuth,
  requireOwner,
  async (req: AuthenticatedRequest, res: Response) => {
    setNoStoreHeaders(res);
    const { id: companyId, portalKey } = req.params;
    if (!validateCompanyAccess(req, res, companyId)) return;

    if (!PORTAL_KEY_PATTERN.test(portalKey)) {
      return res.status(400).json({ success: false, error: 'Invalid portalKey format.' });
    }

    const {
      portalLabel,
      jurisdiction,
      fileFormat,
      isEnabled = true,
      templateFileName,
      templateContent,
      businessLocationPsd,
      notes,
    } = req.body ?? {};

    if (!portalLabel || typeof portalLabel !== 'string' || !jurisdiction || typeof jurisdiction !== 'string') {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields: portalLabel and jurisdiction.',
      });
    }

    const contentStr = String(templateContent ?? '');
    if (Buffer.byteLength(contentStr, 'utf8') > MAX_TEMPLATE_BYTES) {
      return res.status(400).json({
        success: false,
        error: 'Template content exceeds maximum allowed size.',
      });
    }

    if (isEnabled && (!templateFileName || typeof templateFileName !== 'string' || !contentStr.trim())) {
      return res.status(400).json({
        success: false,
        error: 'A template file must be provided when enabling an upload option.',
      });
    }

    try {
      const parsed = parseTaxUploadTemplate(
        String(templateFileName || `${portalKey}.csv`),
        contentStr,
        fileFormat as UploadFileFormat | undefined
      );

      const cleanFileName = String(templateFileName || `${portalKey}.csv`).trim().slice(0, 255);
      const cleanPsd = typeof businessLocationPsd === 'string' && businessLocationPsd.trim()
        ? businessLocationPsd.trim().slice(0, 32)
        : null;
      const cleanNotes = typeof notes === 'string' && notes.trim()
        ? notes.trim().slice(0, 1000)
        : null;

      const template = await prisma.$transaction(async (tx) => {
        const upserted = await tx.taxFilingUploadTemplate.upsert({
          where: {
            companyId_portalKey: { companyId, portalKey },
          },
          update: {
            portalLabel: portalLabel.trim().slice(0, 128),
            jurisdiction: jurisdiction.trim().slice(0, 64),
            fileFormat: parsed.fileFormat,
            isEnabled: Boolean(isEnabled),
            templateFileName: cleanFileName,
            templateContent: contentStr,
            templateHashSha256: parsed.templateHashSha256,
            detectedHeaders: parsed.detectedHeaders,
            businessLocationPsd: cleanPsd,
            notes: cleanNotes,
          },
          create: {
            companyId,
            portalKey,
            portalLabel: portalLabel.trim().slice(0, 128),
            jurisdiction: jurisdiction.trim().slice(0, 64),
            fileFormat: parsed.fileFormat,
            isEnabled: Boolean(isEnabled),
            templateFileName: cleanFileName,
            templateContent: contentStr,
            templateHashSha256: parsed.templateHashSha256,
            detectedHeaders: parsed.detectedHeaders,
            businessLocationPsd: cleanPsd,
            notes: cleanNotes,
          },
        });

        await tx.auditLogEntry.create({
          data: {
            companyId,
            action: 'UPSERT_TAX_UPLOAD_TEMPLATE',
            entityType: 'TAX_FILING_UPLOAD_TEMPLATE',
            entityId: upserted.id,
            actorId: req.user!.id,
            newState: {
              portalKey,
              portalLabel: upserted.portalLabel,
              fileFormat: upserted.fileFormat,
              isEnabled: upserted.isEnabled,
              templateFileName: upserted.templateFileName,
              templateHashSha256: upserted.templateHashSha256,
              businessLocationPsd: upserted.businessLocationPsd,
            },
            reason: `Configured ${upserted.portalLabel} upload template (${upserted.templateFileName})`,
          },
        });

        return upserted;
      });

      return res.status(200).json({
        success: true,
        template,
        warnings: parsed.warnings,
      });
    } catch (err: unknown) {
      return sendSafeError(res, err, 400, 'Failed to save upload template.', 'uploadTemplate.upsert');
    }
  }
);

/**
 * DELETE /companies/:id/upload-templates/:portalKey
 * Removes a configured upload template and records an immutable audit log entry.
 */
taxUploadTemplateRouter.delete(
  '/companies/:id/upload-templates/:portalKey',
  requireAuth,
  requireOwner,
  async (req: AuthenticatedRequest, res: Response) => {
    setNoStoreHeaders(res);
    const { id: companyId, portalKey } = req.params;
    if (!validateCompanyAccess(req, res, companyId)) return;

    if (!PORTAL_KEY_PATTERN.test(portalKey)) {
      return res.status(400).json({ success: false, error: 'Invalid portalKey format.' });
    }

    try {
      const existing = await prisma.taxFilingUploadTemplate.findUnique({
        where: { companyId_portalKey: { companyId, portalKey } },
      });

      if (!existing) {
        return res.status(404).json({ success: false, error: 'Upload template not found.' });
      }

      await prisma.$transaction(async (tx) => {
        await tx.taxFilingUploadTemplate.delete({
          where: { companyId_portalKey: { companyId, portalKey } },
        });

        await tx.auditLogEntry.create({
          data: {
            companyId,
            action: 'DELETE_TAX_UPLOAD_TEMPLATE',
            entityType: 'TAX_FILING_UPLOAD_TEMPLATE',
            entityId: existing.id,
            actorId: req.user!.id,
            previousState: {
              portalKey: existing.portalKey,
              templateFileName: existing.templateFileName,
              templateHashSha256: existing.templateHashSha256,
            },
            reason: `Removed ${existing.portalLabel} upload template`,
          },
        });
      });

      return res.json({ success: true });
    } catch (err: unknown) {
      return sendSafeError(res, err, 500, 'Failed to delete upload template.', 'uploadTemplate.delete');
    }
  }
);

/**
 * POST /companies/:id/payroll-runs/:runId/upload-export/:portalKey
 * Generates a populated tax upload file for a specific payroll run using the stored template.
 */
taxUploadTemplateRouter.post(
  '/companies/:id/payroll-runs/:runId/upload-export/:portalKey',
  requireAuth,
  requireOwner,
  async (req: AuthenticatedRequest, res: Response) => {
    setNoStoreHeaders(res);
    const { id: companyId, runId, portalKey } = req.params;
    if (!validateCompanyAccess(req, res, companyId)) return;

    if (!PORTAL_KEY_PATTERN.test(portalKey)) {
      return res.status(400).json({ success: false, error: 'Invalid portalKey format.' });
    }

    try {
      const [company, template, payrollRun, employees] = await Promise.all([
        prisma.company.findUnique({ where: { id: companyId } }),
        prisma.taxFilingUploadTemplate.findUnique({
          where: { companyId_portalKey: { companyId, portalKey } },
        }),
        prisma.payrollRun.findFirst({
          where: { id: runId, companyId },
          include: { payStubs: true },
        }),
        prisma.employee.findMany({
          where: { companyId },
          include: {
            residenceHistory: {
              orderBy: { effectiveDate: 'desc' },
            },
          },
        }),
      ]);

      if (!company) {
        return res.status(404).json({ success: false, error: 'Company not found.' });
      }
      if (!template) {
        return res.status(404).json({ success: false, error: 'Upload template not configured for this portal.' });
      }

      const fallbackRun = req.body?.payrollRun;
      const fallbackStubs = Array.isArray(req.body?.payStubs) ? req.body.payStubs : null;
      const fallbackEmployees = Array.isArray(req.body?.employees) ? req.body.employees : [];

      if (!payrollRun) {
        return res.status(404).json({ success: false, error: 'Payroll run not found.' });
      }

      const toIsoDate = (val: Date | string): string =>
        val instanceof Date ? formatUtcDateOnly(val) : String(val || '').slice(0, 10);

      let resolvedRun: { id: string; periodStart: string; periodEnd: string; payDate: string };
      if (payrollRun) {
        resolvedRun = {
          id: payrollRun.id,
          periodStart: toIsoDate(payrollRun.periodStart as Date | string),
          periodEnd: toIsoDate(payrollRun.periodEnd as Date | string),
          payDate: toIsoDate(payrollRun.payDate as Date | string),
        };
      } else {
        // This branch should now be unreachable due to the check above, but kept for type coverage
        const pStart = parseStrictDateOnly(fallbackRun?.periodStart);
        const pEnd = parseStrictDateOnly(fallbackRun?.periodEnd);
        const pDate = parseStrictDateOnly(fallbackRun?.payDate || fallbackRun?.periodEnd);
        if (!pStart || !pEnd || !pDate) {
          return res.status(400).json({ success: false, error: 'Invalid payroll run dates. Expected YYYY-MM-DD.' });
        }
        resolvedRun = {
          id: String(fallbackRun?.id),
          periodStart: pStart.iso,
          periodEnd: pEnd.iso,
          payDate: pDate.iso,
        };
      }

      const resolvedStubs = payrollRun?.payStubs?.length
        ? payrollRun.payStubs
        : [];

      const rawEmployees = employees.length > 0 ? employees : [];
      const dbEmployeesById = new Map<string, any>(employees.map((e: any) => [e.id, e]));
      const resolvedEmployees = rawEmployees.map((emp: any) => {
        // Only ever decrypt ssnEncrypted fetched from this company's DB rows (prevents decryption oracle).
        const dbEmp = dbEmployeesById.get(emp?.id);
        let ssn: string | undefined;
        if (dbEmp?.ssnEncrypted) {
          try {
            ssn = decryptTIN(dbEmp.ssnEncrypted);
          } catch {
            // Fall back to ssnLastFour if decryption key is unavailable or payload is invalid
          }
        }
        return { ...emp, ...(ssn ? { ssn } : {}) };
      });

      const exported = generateTaxUploadExport({
        template: {
          ...template,
          businessLocationPsd: template.businessLocationPsd ?? undefined,
          notes: template.notes ?? undefined,
          updatedAt:
            template.updatedAt instanceof Date
              ? template.updatedAt.toISOString()
              : String(template.updatedAt ?? ''),
          detectedHeaders: Array.isArray(template.detectedHeaders)
            ? (template.detectedHeaders as string[])
            : [],
        },
        company,
        payrollRun: resolvedRun,
        payStubs: resolvedStubs as any,
        employees: resolvedEmployees as any,
      });

      return res.json({ success: true, ...exported });
    } catch (err: unknown) {
      // Surface SSN gaps so the client can name the staff member who needs a full SSN.
      if (err instanceof Error && err.message.startsWith('Valid full 9-digit SSN is required')) {
        return sendSafeError(
          res,
          new ClientError(400, err.message),
          400,
          'Failed to generate tax upload export.',
          'uploadTemplate.export'
        );
      }
      return sendSafeError(res, err, 400, 'Failed to generate tax upload export.', 'uploadTemplate.export');
    }
  }
);
