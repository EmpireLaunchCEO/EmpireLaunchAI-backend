/**
 * PAID-ACCESS GATE — does this account have an active plan?
 *
 * Owner decision (Dec 5): a client gets into Studio only if they paid. The app
 * used to let anyone in — an unpaid test account had the whole product — because
 * nothing on the server ever asked Stripe about the person signing in.
 *
 * This module is the ONE place that answer is decided, and it is decided from
 * Stripe, not from anything the client (or the frontend) can type:
 *
 *   • subscriptions first — matched by `client_reference_id` and then by the
 *     customer's email against the account's email (see stripeSubscriptions);
 *   • invoices second — a paid invoice for a period that has not ended yet
 *     (a Payment-Link client whose subscription we cannot attribute still paid);
 *   • `active` / `trialing` / `past_due` count as active — the same three
 *     statuses every other money surface in this app treats as live.
 *
 * FOUR STATUSES, and the two that are not "yes" are not the same thing:
 *
 *   active      Stripe proved a live subscription or a paid period. Studio opens.
 *   inactive    Stripe ANSWERED and there is nothing live. Studio is refused.
 *   unverified  Stripe could not be asked (key missing, network/API failure).
 *               Studio stays OPEN and the record says so. A client must never be
 *               locked out of something they paid for because a provider was
 *               briefly unreachable — and a plausible "you haven't paid" would
 *               be exactly the kind of invented answer this codebase has been
 *               bitten by before.
 *   exempt      The owner's own account and the test clients. Never locked out.
 *
 * The record is written on the user row (`plan_status`, `plan_checked_at`,
 * `plan_detail`) at sign-in and on Studio entry, so the answer is auditable after
 * the fact and `plan_detail` always names the cause — a failure that cannot name
 * its cause cannot be fixed.
 */

import { db, schema } from '../db/index.js';
import { eq } from 'drizzle-orm';
import { isOwnerIdentity, normalizeOwnerEmail } from './ownerIdentity.js';
import {
  matchClientSubscriptions,
  readBillingSnapshot,
  findPaidInvoiceCoverage,
  isLiveStatus,
  StripeBillingUnavailableError,
} from './stripeSubscriptions.js';

const { users } = schema;

export type PlanStatus = 'active' | 'inactive' | 'unverified' | 'exempt';

export type PlanReason =
  | 'owner'
  | 'test_client'
  | 'subscription_active'
  | 'invoice_paid_through'
  | 'no_subscription'
  | 'subscription_not_active'
  | 'stripe_key_missing'
  | 'stripe_unreachable';

export interface PlanAccessRecord {
  status: PlanStatus;
  reason: PlanReason;
  /** ISO instant this answer was produced. */
  checkedAt: string;
  /** The subscription / invoice that proved access, when one did. */
  proof: string | null;
  /** Paid-through instant when Stripe told us one. */
  activeUntil: string | null;
  /** Human-readable cause, written to `users.plan_detail`. */
  detail: string;
}

export interface PlanIdentity {
  id?: string | null;
  email?: string | null;
  tier?: string | null;
  role?: string | null;
  stripeAccountId?: string | null;
}

// ─────────────────────────────── exemptions ────────────────────────────────

/**
 * The test clients that must never be locked out of their own proofs. These two
 * accounts exist to prove the product (EDIT + Faceless renders) and are not real
 * clients — they are pruned before launch.
 */
export const TEST_CLIENT_EMAILS: ReadonlyArray<string> = [
  'proof2@empirelaunch.ai',
  'editproof@empirelaunch.ai',
];

/** Extra exemptions, comma-separated, for a proof account we do not know yet. */
function extraExemptEmails(): string[] {
  return String(process.env.PLAN_GATE_EXEMPT_EMAILS || '')
    .split(',')
    .map((value) => normalizeOwnerEmail(value))
    .filter(Boolean);
}

/**
 * True for the owner's account and the test clients. Read from the USER ROW —
 * never from a header or a body — so a client cannot exempt themselves.
 */
export function planExemption(user: PlanIdentity | null | undefined): PlanReason | null {
  if (!user) return null;
  if (isOwnerIdentity({ id: user.id, email: user.email, tier: user.tier })) return 'owner';
  const email = normalizeOwnerEmail(String(user.email || ''));
  if (!email) return null;
  if (TEST_CLIENT_EMAILS.map((value) => normalizeOwnerEmail(value)).includes(email)) return 'test_client';
  if (extraExemptEmails().includes(email)) return 'test_client';
  return null;
}

// ────────────────────────────── payment link ───────────────────────────────

/**
 * The base plan's Payment Link, in the owner's own Stripe account.
 *
 * `STRIPE_PAYMENT_LINK_URL` wins when set (a full `https://buy.stripe.com/…`),
 * then `STRIPE_PAYMENT_LINK_BRAND1` if it was given as a full URL rather than a
 * bare `plink_` id. The fallback is the $50/mo base subscription link the
 * frontend already ships (EmpireLaunchAI-frontend `src/lib/payment-links.ts`), so
 * the refusal always offers somewhere real to go instead of a dead sentence.
 */
export const DEFAULT_SUBSCRIPTION_PAYMENT_LINK = 'https://buy.stripe.com/cNifZhaIo3vIfzxatFefC04';

export function paymentLinkUrl(): string {
  const explicit = String(process.env.STRIPE_PAYMENT_LINK_URL || '').trim();
  if (/^https?:\/\//i.test(explicit)) return explicit;
  const brand1 = String(process.env.STRIPE_PAYMENT_LINK_BRAND1 || '').trim();
  if (/^https?:\/\//i.test(brand1)) return brand1;
  return DEFAULT_SUBSCRIPTION_PAYMENT_LINK;
}

// ────────────────────────────── the resolution ─────────────────────────────

/**
 * Ask Stripe what this account's plan is, right now.
 *
 * Never throws: every failure becomes `unverified` WITH its cause. Callers can
 * therefore treat a throw as a bug, not as a client's payment problem.
 */
export async function resolvePlanAccess(
  user: PlanIdentity | null | undefined,
  options: { fresh?: boolean } = {},
): Promise<PlanAccessRecord> {
  const checkedAt = new Date().toISOString();

  const exemption = planExemption(user);
  if (exemption) {
    return {
      status: 'exempt',
      reason: exemption,
      checkedAt,
      proof: null,
      activeUntil: null,
      detail: exemption === 'owner' ? 'exempt: owner account' : 'exempt: test client',
    };
  }

  const email = String(user?.email || '').trim();
  const userId = String(user?.id || '').trim();

  if (!String(process.env.STRIPE_SECRET_KEY || '').trim()) {
    // No key: nobody can be checked. Say so — never refuse on it.
    return {
      status: 'unverified',
      reason: 'stripe_key_missing',
      checkedAt,
      proof: null,
      activeUntil: null,
      detail: 'unverified: STRIPE_SECRET_KEY is not set on the server',
    };
  }

  // ── door 1: subscriptions ──
  try {
    const snapshot = await readBillingSnapshot({ fresh: options.fresh === true });
    const matches = matchClientSubscriptions(snapshot, { userId, email });
    const live = matches.filter((match) => match.subscription.live || isLiveStatus(match.subscription.status));

    if (live.length) {
      const ends = live
        .map((match) => match.subscription.currentPeriodEnd)
        .filter((value): value is string => !!value)
        .sort();
      const primary = live.find((match) => match.subscription.brandSlot === 'subscription') || live[0];
      return {
        status: 'active',
        reason: 'subscription_active',
        checkedAt,
        proof: primary.subscription.id,
        activeUntil: ends.length ? ends[ends.length - 1] : null,
        detail: `active: subscription ${primary.subscription.id} (${primary.subscription.status}, matched by ${primary.matchedBy})`,
      };
    }

    // ── door 2: a paid invoice covering today ──
    const invoice = await findPaidInvoiceCoverage(
      { userId, email },
      { customerId: (user as any)?.stripeAccountId || null },
    );
    if (invoice) {
      return {
        status: 'active',
        reason: 'invoice_paid_through',
        checkedAt,
        proof: invoice.invoiceId,
        activeUntil: invoice.periodEnd,
        detail: `active: invoice ${invoice.invoiceId} paid through ${invoice.periodEnd}`,
      };
    }

    // Stripe answered: nothing live.
    if (matches.length) {
      const statuses = Array.from(new Set(matches.map((match) => match.subscription.status))).join(', ');
      return {
        status: 'inactive',
        reason: 'subscription_not_active',
        checkedAt,
        proof: matches[0].subscription.id,
        activeUntil: null,
        detail: `inactive: subscription(s) ${matches.map((match) => match.subscription.id).join(', ')} — status ${statuses}`,
      };
    }
    return {
      status: 'inactive',
      reason: 'no_subscription',
      checkedAt,
      proof: null,
      activeUntil: null,
      detail: `inactive: no subscription or paid invoice found for ${email || userId || 'this account'}`,
    };
  } catch (error: any) {
    const message = error instanceof StripeBillingUnavailableError
      ? error.message
      : (error?.message || String(error));
    console.warn('[planAccess] Stripe check failed — recording unverified:', message);
    return {
      status: 'unverified',
      reason: 'stripe_unreachable',
      checkedAt,
      proof: null,
      activeUntil: null,
      detail: `unverified: Stripe unreachable — ${message}`,
    };
  }
}

// ─────────────────────────────── the record ────────────────────────────────

/** Rewrite the plan record at most this often on Studio entry (a DB write per request is waste). */
const RECORD_MIN_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Write the answer onto the user row. Best-effort: a failed write must never
 * block or refuse a request — the answer itself is returned to the caller either
 * way, and the failure is logged with its cause.
 *
 * `force` (sign-in) always writes, so every sign-in leaves a fresh, timestamped
 * record of what Stripe said.
 */
export async function recordPlanAccess(
  userId: string,
  record: PlanAccessRecord,
  options: { force?: boolean } = {},
): Promise<void> {
  const id = String(userId || '').trim();
  if (!id) return;
  try {
    if (!options.force) {
      const [row] = await db.select({
        planStatus: users.planStatus,
        planCheckedAt: users.planCheckedAt,
      }).from(users).where(eq(users.id, id)).limit(1);
      if (row) {
        const last = row.planCheckedAt ? new Date(row.planCheckedAt as any).getTime() : 0;
        const unchanged = row.planStatus === record.status;
        if (unchanged && last && Date.now() - last < RECORD_MIN_INTERVAL_MS) return;
      }
    }
    await db.update(users).set({
      planStatus: record.status,
      planCheckedAt: new Date(record.checkedAt),
      planDetail: record.detail.slice(0, 500),
      updatedAt: new Date(),
    }).where(eq(users.id, id));
  } catch (error: any) {
    console.error('[planAccess] could not record plan status:', error?.message || error);
  }
}

// ─────────────────────────────── the words ─────────────────────────────────

/** The ONE client-facing line. No money wording beyond this sentence. */
export const PLAN_INACTIVE_MESSAGE = "Your plan isn't active yet.";

export const PLAN_INACTIVE_CODE = 'PLAN_INACTIVE';

export interface PlanInactiveBody {
  error: string;
  code: string;
  /** Where to go to activate the plan — the owner's own Payment Link. */
  paymentLink: string;
  status: PlanStatus;
  checkedAt: string;
}

export function planInactiveBody(record: PlanAccessRecord): PlanInactiveBody {
  return {
    error: PLAN_INACTIVE_MESSAGE,
    code: PLAN_INACTIVE_CODE,
    paymentLink: paymentLinkUrl(),
    status: record.status,
    checkedAt: record.checkedAt,
  };
}

/** True when the record allows Studio. Only an answered "no" refuses. */
export function planAllowsAccess(record: PlanAccessRecord | null | undefined): boolean {
  if (!record) return true; // never refuse on a missing answer
  return record.status !== 'inactive';
}

export const planAccess = {
  resolvePlanAccess,
  recordPlanAccess,
  planExemption,
  planAllowsAccess,
  planInactiveBody,
  paymentLinkUrl,
};
