/**
 * SUTA Experience Rating API Routes.
 * Exposes endpoints for managing company SUTA experience ratings and DOL notice tracking.
 */

import { Router, Response } from 'express';
import { requireAuth, requireOwner, type AuthenticatedRequest } from '../auth/middleware.js';
import { prisma } from '../prisma.js';
import {
  getStatutorySutaRule,
  validateSutaRateBounds,
  decimalToBps,
  formatRatePercent,
} from 'taxshield-ledger-core';
import {
  fromCents,
  isFiniteInRange,
  parseStrictDateOnly,
  sendSafeError,
  setNoStoreHeaders,
  toCents,
  validateCompanyAccess,
} from './routeUtils.js';

export const sutaRouter = Router();

/**
 * GET /companies/:id/suta-rates
 * Returns all SUTA tax settings and historical experience rates for the company.
 */
sutaRouter.get('/companies/:id/suta-rates', requireAuth, requireOwner, async (req: AuthenticatedRequest, res: Response) => {
  setNoStoreHeaders(res);
  const companyId = req.params.id;
  if (!validateCompanyAccess(req, res, companyId)) return;

  try {
    const settings = await prisma.companyTaxSetting.findMany({
      where: { companyId, taxKind: 'SUTA' },
      include: {
        rateHistories: {
          orderBy: { effectiveFrom: 'desc' },
        },
      },
    });

    return res.json({ success: true, settings });
  } catch (err: unknown) {
    return sendSafeError(res, err, 500, 'Failed to load SUTA rates.', 'suta.list');
  }
});

/**
 * POST /companies/:id/suta-rates
 * Creates or updates a company SUTA experience rate and records an audit log entry.
 */
sutaRouter.post('/companies/:id/suta-rates', requireAuth, requireOwner, async (req: AuthenticatedRequest, res: Response) => {
  setNoStoreHeaders(res);
  const companyId = req.params.id;
  if (!validateCompanyAccess(req, res, companyId)) return;

  const {
    jurisdiction,
    stateAccountId,
    rateDecimal,
    effectiveFrom,
    effectiveTo,
    noticeReference,
    wageBaseOverride,
  } = req.body ?? {};

  if (typeof jurisdiction !== 'string' || !isFiniteInRange(rateDecimal, 0, 1) || !effectiveFrom) {
    return res.status(400).json({
      success: false,
      error: 'Invalid or missing required fields: jurisdiction (2-letter state), rateDecimal (finite 0..1), effectiveFrom (YYYY-MM-DD).',
    });
  }

  const normState = jurisdiction.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(normState)) {
    return res.status(400).json({
      success: false,
      error: 'jurisdiction must be a valid 2-letter state code.',
    });
  }

  const parsedFrom = parseStrictDateOnly(effectiveFrom);
  if (!parsedFrom) {
    return res.status(400).json({
      success: false,
      error: 'Invalid effectiveFrom date. Expected YYYY-MM-DD.',
    });
  }

  const parsedTo = effectiveTo !== undefined && effectiveTo !== null && effectiveTo !== ''
    ? parseStrictDateOnly(effectiveTo)
    : null;
  if (effectiveTo !== undefined && effectiveTo !== null && effectiveTo !== '' && !parsedTo) {
    return res.status(400).json({
      success: false,
      error: 'Invalid effectiveTo date. Expected YYYY-MM-DD.',
    });
  }
  if (parsedTo && parsedTo.utcDate.getTime() <= parsedFrom.utcDate.getTime()) {
    return res.status(400).json({
      success: false,
      error: 'effectiveTo must be after effectiveFrom.',
    });
  }

  let validatedWageBase: number | null = null;
  if (wageBaseOverride !== undefined && wageBaseOverride !== null && wageBaseOverride !== '') {
    const wbCents = toCents(wageBaseOverride);
    if (wbCents === null || wbCents <= 0) {
      return res.status(400).json({
        success: false,
        error: 'wageBaseOverride must be a positive finite amount.',
      });
    }
    validatedWageBase = fromCents(wbCents);
  }

  const cleanAccountId = typeof stateAccountId === 'string' && stateAccountId.trim()
    ? stateAccountId.trim().slice(0, 64)
    : null;
  const cleanNoticeRef = typeof noticeReference === 'string' && noticeReference.trim()
    ? noticeReference.trim().slice(0, 128)
    : null;

  const fromDate = parsedFrom.utcDate;
  const toDate = parsedTo ? parsedTo.utcDate : null;

  try {
    const statutoryRule = getStatutorySutaRule(normState, fromDate);
    const validation = validateSutaRateBounds(rateDecimal, statutoryRule);

    if (!validation.valid) {
      return res.status(400).json({ success: false, error: validation.error });
    }

    const result = await prisma.$transaction(async (tx) => {
      let setting = await tx.companyTaxSetting.findUnique({
        where: {
          companyId_jurisdiction_taxKind: {
            companyId,
            jurisdiction: normState,
            taxKind: 'SUTA',
          },
        },
      });

      if (!setting) {
        setting = await tx.companyTaxSetting.create({
          data: {
            companyId,
            jurisdiction: normState,
            taxKind: 'SUTA',
            stateAccountId: cleanAccountId,
            status: 'ACTIVE',
          },
        });
      } else if (cleanAccountId && setting.stateAccountId !== cleanAccountId) {
        setting = await tx.companyTaxSetting.update({
          where: { id: setting.id },
          data: { stateAccountId: cleanAccountId },
        });
      }

      // Only supersede active rates that actually overlap the new effectiveFrom date.
      await tx.experienceRateHistory.updateMany({
        where: {
          companyTaxSettingId: setting.id,
          status: 'ACTIVE',
          effectiveFrom: { lt: fromDate },
          OR: [{ effectiveTo: null }, { effectiveTo: { gt: fromDate } }],
        },
        data: {
          status: 'SUPERSEDED',
          effectiveTo: fromDate,
        },
      });

      await tx.experienceRateHistory.updateMany({
        where: {
          companyTaxSettingId: setting.id,
          status: 'ACTIVE',
          effectiveFrom: fromDate,
        },
        data: {
          status: 'SUPERSEDED',
        },
      });

      const rateBps = decimalToBps(rateDecimal);
      const history = await tx.experienceRateHistory.create({
        data: {
          companyId,
          companyTaxSettingId: setting.id,
          rateDecimal,
          rateBps,
          wageBaseOverride: validatedWageBase,
          effectiveFrom: fromDate,
          effectiveTo: toDate,
          noticeReference: cleanNoticeRef,
          status: 'ACTIVE',
          verifiedBy: req.user!.id,
          verifiedAt: new Date(),
        },
      });

      // Write immutable audit log
      await tx.auditLogEntry.create({
        data: {
          companyId,
          action: 'UPDATE_SUTA_RATE',
          entityType: 'COMPANY_TAX_SETTING',
          entityId: setting.id,
          actorId: req.user!.id,
          newState: {
            jurisdiction: normState,
            rateDecimal,
            ratePercent: formatRatePercent(rateDecimal),
            rateBps,
            noticeReference: cleanNoticeRef,
            effectiveFrom: parsedFrom.iso,
          },
          reason: `Updated SUTA experience rate to ${formatRatePercent(rateDecimal)} for ${normState}`,
        },
      });

      return { setting, history };
    });

    return res.status(201).json({ success: true, ...result });
  } catch (err: unknown) {
    return sendSafeError(res, err, 500, 'Failed to save SUTA experience rate.', 'suta.save');
  }
});
