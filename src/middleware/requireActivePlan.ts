/**
 * THE PAID-ACCESS GATE (owner, Dec 5: "no payment, no Studio").
 *
 * Runs on the Studio surface. It resolves the caller from the session token (the
 * same rule `mobileAuth` applies), asks services/planAccess.ts what that account's
 * plan is, records the answer on the user row, and refuses with 402 when — and
 * only when — Stripe answered and there is nothing live.
 *
 * WHAT IT DELIBERATELY DOES NOT DO:
 *   • it never refuses on `unverified`. A missing key or a Stripe outage is OUR
 *     problem, not the client's, and locking a paying client out of a product
 *     they paid for is worse than letting an unverified account through for a
 *     while. The record on the user row says `unverified` with the cause, so the
 *     state is visible instead of silent.
 *   • it never reads an identity from a header or a body. The exemption for the
 *     owner and the test clients comes from the user row.
 *   • it never mentions money beyond the one line the owner approved.
 */
import { Request, Response, NextFunction } from 'express';
import { callerForRequest } from '../services/authSessions.js';
import {
  resolvePlanAccess,
  recordPlanAccess,
  planAllowsAccess,
  planInactiveBody,
} from '../services/planAccess.js';

/** Attach the resolved plan record to the request for downstream handlers. */
export interface PlanAwareRequest extends Request {
  planAccess?: Awaited<ReturnType<typeof resolvePlanAccess>>;
}

export async function requireActivePlan(req: Request, res: Response, next: NextFunction) {
  let caller;
  try {
    caller = await callerForRequest(req);
  } catch (error: any) {
    // A DB outage is not a payment problem — do not sign everybody out or refuse.
    console.error('[requireActivePlan] session lookup failed:', error?.message || error);
    return res.status(503).json({ error: 'AUTH_UNAVAILABLE' });
  }

  if (!caller) return res.status(401).json({ error: 'AUTH_REQUIRED' });

  const record = await resolvePlanAccess(caller.user, { fresh: false });
  await recordPlanAccess(caller.userId, record);
  (req as PlanAwareRequest).planAccess = record;

  if (!planAllowsAccess(record)) {
    console.log(`[requireActivePlan] refused user ${caller.userId}: ${record.detail}`);
    return res.status(402).json(planInactiveBody(record));
  }

  if (record.status === 'unverified') {
    console.warn(`[requireActivePlan] letting user ${caller.userId} through: ${record.detail}`);
  }
  return next();
}
