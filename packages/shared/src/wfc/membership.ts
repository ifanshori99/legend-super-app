// Monthly WFC pass contract of brief 1270 card W4 (decision 28 §3): a member
// prepays one period (QRIS only, as W2), renews by hand (the new period starts
// the day after the old one ends), books at most one off-peak visit a day and
// at most the pass's visits per period; what is left lapses. Each visit is a
// seat claim of kind `monthly` that carries the visit's credit as data only
// (the credit ledger is card W11). Requests never carry an amount, a member, a
// period or a payment method: the server derives them.

import {
  businessDateSchema,
  clientInputSchema,
  idrSchema,
  isoDateTimeSchema,
  uuidSchema,
  z,
} from "../core/index.ts";
import { wfcPaymentCodeSchema } from "./sale.ts";

const nonnegativeIdr = idrSchema.refine((value) => value >= 0);

export const wfcMembershipStatusSchema = z.enum([
  "pending_payment",
  "active",
  "cancelled",
]);
export type WfcMembershipStatus = z.infer<typeof wfcMembershipStatusSchema>;

/** Statuses that hold a period (the exclusion constraint of the table). */
export const WFC_LIVE_MEMBERSHIP_STATUSES = [
  "pending_payment",
  "active",
] as const satisfies readonly WfcMembershipStatus[];

/** One monthly pass (one period) of the signed-in member. */
export const wfcMembershipSchema = z.strictObject({
  id: uuidSchema,
  outletId: uuidSchema,
  productId: uuidSchema,
  status: wfcMembershipStatusSchema,
  /** First and last business date of the period (both included). */
  startsOn: businessDateSchema,
  endsOn: businessDateSchema,
  visits: z.number().int().min(1),
  /** Visits booked so far (a cancelled visit gives its turn back). */
  visitsUsed: z.number().int().min(0),
  visitMinutes: z.number().int().min(1),
  priceIdr: nonnegativeIdr,
  seatFeeIdr: nonnegativeIdr,
  /** Food and drink credit of each visit (valid on the visit's day only). */
  creditPerVisitIdr: nonnegativeIdr,
  paidIdr: nonnegativeIdr,
  holdExpiresAt: isoDateTimeSchema.nullable(),
  payment: wfcPaymentCodeSchema.nullable(),
});
export type WfcMembership = z.infer<typeof wfcMembershipSchema>;

/** Buys a period of a monthly product: a first pass or the next one (renewal). */
export const buyWfcMembershipSchema = clientInputSchema({
  productId: uuidSchema,
});
export type BuyWfcMembershipInput = z.input<typeof buyWfcMembershipSchema>;

export const wfcMembershipParamsSchema = clientInputSchema({
  membershipId: uuidSchema,
});

/** Books one visit of an active pass; `seatId` picks a seat, else the first free one. */
export const bookWfcVisitSchema = clientInputSchema({
  startsAt: isoDateTimeSchema,
  seatId: uuidSchema.optional(),
});
export type BookWfcVisitInput = z.input<typeof bookWfcVisitSchema>;
