import { sql } from "drizzle-orm";
import {
  foreignKey,
  index,
  jsonb,
  pgTable,
  primaryKey,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import type { AuditEvent } from "@starter/shared/audit";
import { outlets } from "./platform-org";

export const auditLogs = pgTable(
  "audit_logs",
  {
    tenantId: uuid("tenant_id").notNull(),
    id: uuid("id").notNull(),
    outletId: uuid("outlet_id"),
    event: jsonb("event").$type<AuditEvent>().notNull(),
    retentionClass: varchar("retention_class", { length: 32 })
      .notNull()
      .default("audit_2y"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id] }),
    // legend-bd95: an audit row may only name an outlet of its own tenant.
    // outlet_id is nullable, so MATCH SIMPLE keeps tenant-wide rows valid.
    foreignKey({
      name: "audit_logs_outlet_fk",
      columns: [table.tenantId, table.outletId],
      foreignColumns: [outlets.tenantId, outlets.id],
    }),
    index("audit_logs_retention_idx").on(table.tenantId, table.createdAt),
    // legend-nu06m: the audit rows of one object (an order issue, a hold, ...)
    // without walking the tenant's whole time range; the held ORD-09 refund
    // sweep and list read the latest block row of one issue at a time.
    index("audit_logs_object_idx")
      .on(
        table.tenantId,
        sql`(${table.event}->>'objectId')`,
        table.createdAt,
      )
      .where(sql`${table.event}->>'objectId' IS NOT NULL`),
  ],
);
