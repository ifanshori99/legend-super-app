// Staff routes of a paid WFC seat claim (brief 1270 card W5): today's list,
// check-in and no-show release. Mounted at /api/wfc/staff by the route index, a
// path outside the edge allowlist (brief §2 U7), so an edge node never serves
// them. Same chain as `wfc-admin.routes.ts`: `requireMenuPermission` checks
// reach, the service re-checks `facility.booth.operate` on the claim's own
// outlet. The claim comes from the path only; no body carries a status, an
// amount or a member.
import { Router } from "express";
import { getAuth, requireAuth } from "../middleware/auth.ts";
import {
  getScopedTenantContext,
  requireMenuPermission,
} from "../middleware/permissions.ts";
import { requireTrustedOrigin } from "../middleware/origin.ts";
import { requireTenantContext } from "../middleware/tenant.ts";
import * as checkin from "../services/wfc-checkin.service.ts";

export const wfcStaffRouter = Router();

const base = [
  requireAuth,
  requireTrustedOrigin,
  requireTenantContext,
  requireMenuPermission("facility.booth.operate"),
];

wfcStaffRouter.get("/today", ...base, async (req, res) => {
  res.json({
    data: await checkin.listTodayWfcClaims(
      getScopedTenantContext(req),
      getAuth(req).user.id,
      {
        outletId:
          typeof req.query.outletId === "string" ? req.query.outletId : "",
      },
    ),
  });
});

wfcStaffRouter.post("/claims/:claimId/check-in", ...base, async (req, res) => {
  res.json({
    data: await checkin.checkInWfcClaim(
      getScopedTenantContext(req),
      getAuth(req).user.id,
      { claimId: req.params.claimId },
    ),
  });
});

wfcStaffRouter.post("/claims/:claimId/no-show", ...base, async (req, res) => {
  res.json({
    data: await checkin.releaseNoShowWfcClaim(
      getScopedTenantContext(req),
      getAuth(req).user.id,
      { claimId: req.params.claimId },
    ),
  });
});
