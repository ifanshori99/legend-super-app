-- legend-0uroq (review K of 5p09a): the approve of a resolution refuses a
-- proposal that a withdrawal took back.
-- A step-one proposal is withdrawn by the service
-- (payroll-payout-withdraw.service.ts): the proposal columns go back to NULL and
-- one audit row per item, payroll.disbursement.manual_resolve_item_withdrawn,
-- names the propose operation taken back (maskedChanges.after.proposeRef). The
-- nightly recon flags an item whose standing proposal was withdrawn and that
-- holds a proposal again (5p09a), but until it ran, app.payout_resolve_approve
-- still found the old propose attestation + grant (PAYOUT-71) and freed the slip.
-- 1. app.payout_proposal_withdrawn(tenant, item, operation, since): true when the
--    tenant has a withdrawn audit row for that item naming that operation. A
--    withdrawal comes after the propose step, so only audit rows from one day
--    before the step (since = its attested_at; the day absorbs a stepped-back
--    clock) are read: the (tenant_id, created_at) index is used. A
--    SECURITY DEFINER read of audit_logs owned by the migrator, EXECUTE for
--    legend_payout only (the payout role has no table right on audit_logs), it
--    returns one boolean and filters the tenant itself.
-- 2. app.payout_resolve_approve (0461 body): the propose step the PAYOUT-71 check
--    accepts must not be a withdrawn one. A new proposal is a new operation, so
--    a legit second round (the same or another person) still passes. The rule is
--    on every propose step that matches the item (actor, proof key, outcome), not
--    only the newest: an item pointed back at a withdrawn proposal by a direct
--    write is refused even while a newer proposal exists (the stricter choice,
--    refusing only lowers what is paid). Same error code PAYOUT-71.
-- Limit: audit_logs is retained for 2 years (audit_2y); after that the trace of a
-- withdrawal is gone and this check no longer sees it (the recon then has no
-- trace either).
DROP FUNCTION IF EXISTS app.payout_proposal_withdrawn(uuid, uuid, text);
--> statement-breakpoint
CREATE FUNCTION app.payout_proposal_withdrawn(p_tenant uuid, p_item uuid, p_operation text, p_since timestamptz)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.audit_logs al
     WHERE al.tenant_id = p_tenant
       AND al.created_at >= p_since - interval '1 day'
       AND al.event->>'action' = 'payroll.disbursement.manual_resolve_item_withdrawn'
       AND al.event->>'objectId' = p_item::text
       AND al.event #>> '{maskedChanges,after,proposeRef}' = p_operation)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.payout_proposal_withdrawn(uuid, uuid, text, timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.payout_proposal_withdrawn(uuid, uuid, text, timestamptz) TO legend_payout;
--> statement-breakpoint
GRANT legend_payout TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
--> statement-breakpoint
GRANT CREATE ON SCHEMA app TO legend_payout;
--> statement-breakpoint
SET ROLE legend_payout;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION app.payout_resolve_approve(
  p_batch uuid, p_item_ids uuid[], p_outcome text, p_key varchar, p_grant text
) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_tenant uuid := app.require_tenant_id();
  v_grant uuid;
  v_actor text;
  v_session text;
  v_assertion jsonb;
  v_batch public.payroll_disbursement_batches%ROWTYPE;
  v_items uuid[];
  v_n integer;
  v_operation uuid := pg_catalog.gen_random_uuid();
  v_now timestamptz := pg_catalog.statement_timestamp();
BEGIN
  SELECT g.grant_id, g.actor, g.session_id INTO v_grant, v_actor, v_session
    FROM app.payout_grant_consume(v_tenant, p_grant, 'resolve', 'approve', p_batch,
           p_item_ids, p_key, NULL, NULL, p_outcome) AS g;
  v_assertion := app.payout_assert_actor(v_tenant, v_actor, v_session, 'payroll.disburse.approve');
  IF p_outcome IS NULL OR p_outcome NOT IN ('failed', 'not_sent') THEN
    RAISE EXCEPTION 'PAYOUT-76: the outcome of a resolution is failed or not_sent'
      USING ERRCODE = '23514';
  END IF;
  IF p_item_ids IS NULL OR pg_catalog.cardinality(p_item_ids) = 0
    OR (SELECT pg_catalog.count(DISTINCT i) FROM pg_catalog.unnest(p_item_ids) AS i)
         <> pg_catalog.cardinality(p_item_ids) THEN
    RAISE EXCEPTION 'PAYOUT-76: the items of a resolution must be a non-empty set of distinct items'
      USING ERRCODE = '23514';
  END IF;
  IF p_key IS NULL OR pg_catalog.char_length(p_key) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'PAYOUT-76: a resolution needs a proof key of 1 to 500 characters'
      USING ERRCODE = '23514';
  END IF;
  v_items := ARRAY(SELECT i FROM pg_catalog.unnest(p_item_ids) AS i ORDER BY i);
  SELECT b.* INTO v_batch
    FROM public.payroll_disbursement_batches b
   WHERE b.tenant_id = v_tenant AND b.id = p_batch
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PAYOUT-69: payout batch not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_batch.channel <> 'manual_bank' OR v_batch.status <> 'exported' THEN
    RAISE EXCEPTION 'PAYOUT-76: a resolution is only for an exported manual bank batch'
      USING ERRCODE = '23514';
  END IF;
  PERFORM i.id
    FROM public.payroll_disbursement_items i
   WHERE i.tenant_id = v_tenant AND i.batch_id = p_batch AND i.id = ANY (v_items)
   ORDER BY i.id
     FOR UPDATE;
  -- Every item is exported with a step-one proposal of the same outcome.
  SELECT pg_catalog.count(*) INTO v_n
    FROM public.payroll_disbursement_items i
   WHERE i.tenant_id = v_tenant AND i.batch_id = p_batch AND i.id = ANY (v_items)
     AND i.status = 'exported'
     AND i.resolved_by IS NOT NULL AND i.resolved_by_2 IS NULL
     AND i.resolution_outcome = p_outcome;
  IF v_n <> pg_catalog.cardinality(v_items) THEN
    RAISE EXCEPTION 'PAYOUT-76: only exported items with a proposal of this outcome can be approved'
      USING ERRCODE = '23514';
  END IF;
  -- The proof is the one the first person recorded.
  IF EXISTS (
    SELECT 1 FROM public.payroll_disbursement_items i
     WHERE i.tenant_id = v_tenant AND i.batch_id = p_batch AND i.id = ANY (v_items)
       AND i.resolution_evidence_key IS DISTINCT FROM p_key
  ) OR NOT EXISTS (
    SELECT 1 FROM public.payroll_payout_evidence_files f
     WHERE f.tenant_id = v_tenant AND f.evidence_key = p_key AND f.batch_id = p_batch
  ) THEN
    RAISE EXCEPTION 'PAYOUT-65: the proof must be the one the first person recorded for this batch'
      USING ERRCODE = '23514';
  END IF;
  -- A closed key frees no slip: same refusal code as the item guard (0415).
  IF app.payout_proof_key_closed(v_tenant, p_key) THEN
    RAISE EXCEPTION 'PAYOUT-72: the payout proof key is closed, the payslip is not released for a new attempt'
      USING ERRCODE = '23514';
  END IF;
  -- Two different people, neither the requester of the batch.
  IF EXISTS (
    SELECT 1 FROM public.payroll_disbursement_items i
     WHERE i.tenant_id = v_tenant AND i.batch_id = p_batch AND i.id = ANY (v_items)
       AND i.resolved_by = v_actor
  ) THEN
    RAISE EXCEPTION 'PAYOUT-64: the second step of a resolution needs another person'
      USING ERRCODE = '42501';
  END IF;
  IF v_batch.requested_by = v_actor OR EXISTS (
    SELECT 1 FROM public.payroll_disbursement_items i
     WHERE i.tenant_id = v_tenant AND i.batch_id = p_batch AND i.id = ANY (v_items)
       AND i.resolved_by = v_batch.requested_by
  ) THEN
    RAISE EXCEPTION 'PAYOUT-18: the requester of the batch cannot resolve its items'
      USING ERRCODE = '23514';
  END IF;
  -- Step one was made under a grant of this outcome, by the person on the item.
  IF EXISTS (
    SELECT 1 FROM public.payroll_disbursement_items i
     WHERE i.tenant_id = v_tenant AND i.batch_id = p_batch AND i.id = ANY (v_items)
       AND NOT EXISTS (
         SELECT 1
           FROM public.payroll_payout_attestations a
           JOIN public.payroll_payout_grants gr
             ON gr.tenant_id = a.tenant_id AND gr.id = a.grant_id
          WHERE a.tenant_id = v_tenant AND a.kind = 'resolve' AND a.step = 'propose'
            AND a.grant_id IS NOT NULL
            AND a.batch_id = p_batch
            AND a.actor = i.resolved_by
            AND a.evidence_key = i.resolution_evidence_key
            AND i.id = ANY (a.item_ids)
            AND gr.detail = i.resolution_outcome
            -- (0uroq) and the propose step is not one a withdrawal took back
            AND NOT app.payout_proposal_withdrawn(v_tenant, i.id, a.operation_id::text, a.attested_at))
  ) THEN
    RAISE EXCEPTION 'PAYOUT-71: the first step of this resolution has no grant; propose it again'
      USING ERRCODE = '23514';
  END IF;
  -- A payslip held by the reconciliation (a flag without an approved clearance,
  -- 990), or settled by hand as overpaid, is not freed for a new payment here.
  IF EXISTS (
    SELECT 1 FROM public.payroll_disbursement_items i
     WHERE i.tenant_id = v_tenant AND i.batch_id = p_batch AND i.id = ANY (v_items)
       AND (app.payout_payslip_held_by_recon(i.tenant_id, i.payslip_id)
         OR EXISTS (
              SELECT 1 FROM public.payroll_disbursement_items o
               WHERE o.tenant_id = i.tenant_id AND o.payslip_id = i.payslip_id
                 AND o.status = 'overpaid'))
  ) THEN
    RAISE EXCEPTION 'PAYOUT-62: a payslip of these items is held back or settled as overpaid'
      USING ERRCODE = '23514';
  END IF;
  UPDATE public.payroll_disbursement_items
     SET resolved_by_2 = v_actor, status = p_outcome,
         failure_class = CASE WHEN p_outcome = 'failed' THEN 'definitive' END,
         updated_at = v_now
   WHERE tenant_id = v_tenant AND batch_id = p_batch AND id = ANY (v_items)
     AND status = 'exported' AND resolved_by IS NOT NULL AND resolved_by_2 IS NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> pg_catalog.cardinality(v_items) THEN
    RAISE EXCEPTION 'PAYOUT-76: the items changed while the resolution was approved'
      USING ERRCODE = '23514';
  END IF;
  PERFORM app.payout_attest(v_tenant, 'resolve', v_operation, 'approve', p_batch, v_items,
    p_key, NULL, v_grant, v_assertion);
  RETURN v_n;
END $$;
--> statement-breakpoint

RESET ROLE;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA app FROM legend_payout;
--> statement-breakpoint
REVOKE SET OPTION FOR legend_payout FROM CURRENT_USER;
