/**
 * GET /api/access/plan — what this account's plan is, and whether Studio opens.
 *
 * The Studio page asks this on entry so it can show the one plain line and the
 * payment link BEFORE the client fills in a brief that would be refused. The
 * same answer is enforced server-side by `requireActivePlan` on /api/studio, so
 * this endpoint is a courtesy to the UI, never the gate itself.
 */
import { Router } from 'express';
import { mobileAuth } from '../middleware/mobileAuth.js';
import {
  resolvePlanAccess,
  recordPlanAccess,
  planAllowsAccess,
  planInactiveBody,
  paymentLinkUrl,
} from '../services/planAccess.js';

const router = Router();

router.get('/plan', mobileAuth, async (req, res) => {
  const user = (req as any).user;
  const userId = (req as any).userId;

  const record = await resolvePlanAccess(user, { fresh: false });
  await recordPlanAccess(userId, record);

  const allowed = planAllowsAccess(record);
  return res.json({
    allowed,
    status: record.status,
    reason: record.reason,
    checkedAt: record.checkedAt,
    activeUntil: record.activeUntil,
    paymentLink: paymentLinkUrl(),
    // Present only when Studio is closed — the same one line the 402 carries.
    message: allowed ? null : planInactiveBody(record).error,
  });
});

export default router;
