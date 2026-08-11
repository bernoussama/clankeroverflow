import { pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

/**
 * A workspace is the tenant boundary for hosted solution data.
 *
 * The first migration creates the `default` workspace and all legacy rows are
 * assigned to it. Keeping the boundary in the schema makes it difficult to
 * accidentally add an unscoped solution query later.
 */
export const workspace = pgTable(
  "workspace",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [uniqueIndex("workspace_slug_unique").on(table.slug)],
);
