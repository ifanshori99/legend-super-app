// One real engine month (bead legend-f2rv, 1280) where everything the PPh 21
// deposit T is made of is above 0 at once: the employee's withheld part W, the
// gross-up tax allowance, the employer-borne tax (net scheme) and the employee
// receivable (W capped at 100_000 by employeeWithholdingCapIdr). The numbers
// come from `computePph21Period`, never typed by hand, so a change of the
// engine shows up here.
import {
  DEFAULT_PPH21_POLICY,
  computePph21Period,
} from "@starter/shared/hris/payroll";
import { REFERENCE_TABLES } from "./statutory-tables.ts";

const CAP_IDR = 100_000;
const LINES = [
  { amountIdr: 8_000_000, taxScheme: "gross" as const },
  { amountIdr: 6_000_000, taxScheme: "gross_up" as const },
  { amountIdr: 2_000_000, taxScheme: "net" as const },
];

export function coverReceivableMonth() {
  const r = computePph21Period(REFERENCE_TABLES, DEFAULT_PPH21_POLICY, {
    ptkpStatus: "TK/0",
    hasTaxId: true,
    lastTaxPeriod: false,
    monthsWorked: 1,
    taxableLines: LINES,
    employerBenefitIdr: 0,
    employeeDeductibleIdr: 0,
    employeeWithholdingCapIdr: CAP_IDR,
    prior: {
      taxableGrossIdr: 0,
      employeeDeductibleIdr: 0,
      pph21WithheldIdr: 0,
      pph21EmployerBorneIdr: 0,
      taxAllowanceIdr: 0,
      pph21ReceivableIdr: 0,
      grossSchemeBaseIdr: 0,
      employerSchemeBaseIdr: 0,
    },
  });
  return {
    /** Sum of the taxable earning lines (pay before the tax allowance). */
    linesIdr: LINES.reduce((sum, line) => sum + line.amountIdr, 0),
    terRateBp: r.terRateBp,
    taxableGrossIdr: Number(r.taxableGrossIdr),
    /** The deposit T. */
    pph21Idr: Number(r.pph21Idr),
    /** Deducted from the employee: W + tax allowance. */
    pph21WithheldIdr: Number(r.pph21WithheldIdr),
    taxAllowanceIdr: Number(r.taxAllowanceIdr),
    pph21EmployerBorneIdr: Number(r.pph21EmployerBorneIdr),
    pph21ReceivableIdr: Number(r.pph21ReceivableIdr),
  };
}
