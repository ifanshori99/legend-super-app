// Staff side of a paid WFC seat claim, brief 1270 card W5 (check-in, today's
// list, no-show release). Staff only changes the status of a claim that was
// paid through its own link; no request carries an amount, and nothing here
// moves money: a checked-in or no-show claim is not refunded (the claim
// trigger of wfc-seat.custom.sql), the money stays with the outlet.

import {
  businessDateSchema,
  clientInputSchema,
  idrSchema,
  isoDateTimeSchema,
  uuidSchema,
  z,
} from "../core/index.ts";
import {
  wfcAccessSchema,
  wfcProductKindSchema,
  wfcReservationStatusSchema,
} from "./seat.ts";

/** Statuses the staff list shows; unpaid, cancelled and refunded claims are not on it. */
export const WFC_CHECKIN_LIST_STATUSES = [
  "confirmed",
  "checked_in",
  "completed",
  "no_show",
] as const satisfies readonly z.infer<typeof wfcReservationStatusSchema>[];

/** One paid claim of the day as the front desk sees it. */
export const wfcCheckinClaimSchema = z.strictObject({
  id: uuidSchema,
  outletId: uuidSchema,
  seatId: uuidSchema,
  seatCode: z.string(),
  memberName: z.string(),
  kind: wfcProductKindSchema,
  access: wfcAccessSchema,
  businessDate: businessDateSchema,
  startsAt: isoDateTimeSchema,
  endsAt: isoDateTimeSchema,
  status: wfcReservationStatusSchema,
  creditIdr: idrSchema.refine((value) => value >= 0),
  /** The instant from which staff may release the seat as a no-show. */
  noShowFrom: isoDateTimeSchema,
});
export type WfcCheckinClaim = z.infer<typeof wfcCheckinClaimSchema>;

export const listWfcTodayQuerySchema = clientInputSchema({
  outletId: uuidSchema,
});
export type ListWfcTodayInput = z.input<typeof listWfcTodayQuerySchema>;
