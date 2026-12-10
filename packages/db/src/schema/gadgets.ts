import { sql } from "drizzle-orm";
import { index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "./auth";
import { organizations } from "./tenancy";

/**
 * A voice gadget paired to one person in one organization: a small device with a screen, a microphone and a speaker
 * that talks, for that person, to the agents they may talk to (the built-in right hand first, ADR 0137), each in
 * their own DM with it. Its token (`agg_…`) is
 * stored as SHA-256 only; removing the gadget sets `deleted_at` and its token stops working at once.
 */
export const gadgets = pgTable(
  "gadgets",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The person it speaks for: messages go into their DM with the agent picked on the gadget. */
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text().notNull(),
    /** What the gadget said about itself: its board and firmware version. */
    model: text().notNull().default(""),
    firmware: text().notNull().default(""),
    /**
     * Its board, as its firmware names it (`waveshare-154`, `spotpear-154-muma`): each board gets its own firmware
     * file. Empty for gadgets that connected before firmware named its board, which were all `waveshare-154`.
     */
    board: text().notNull().default(""),
    tokenHash: text().unique(),
    lastSeenAt: timestamp({ withTimezone: true }),
    deletedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index().on(t.orgId, t.userId)],
);

/**
 * An invitation to connect a Charm, made in the app by the person it will speak for (like a computer's connect link,
 * ADR 0036 §5): the install page writes it into the Charm with the server's address, the Charm sends it when it asks
 * for a pairing code, and that person is notified to accept, without a QR code. Single use and short lived; the code
 * is stored as SHA-256 only. It grants nothing by itself: the person still compares the code and accepts.
 */
export const gadgetInvites = pgTable(
  "gadget_invites",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    codeHash: text().notNull().unique(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    /** When a Charm used it: it works once. */
    usedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index().on(t.userId, t.createdAt)],
);

/**
 * Pairing a gadget, like connecting a computer (ADR 0036 §5): the gadget asks for a code and shows it with a QR code
 * to the confirm page; the person signed in there compares the code and accepts; the gadget polls until it gets its
 * token, once. `device_code` is stored as SHA-256 only. `org_id` and `user_id` are set on confirm.
 */
export const gadgetPairCodes = pgTable(
  "gadget_pair_codes",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    orgId: uuid().references(() => organizations.id, { onDelete: "cascade" }),
    userId: text().references(() => users.id, { onDelete: "cascade" }),
    deviceCodeHash: text().notNull().unique(),
    /** 6 characters, normalized (no separator). Unique among pending codes. */
    userCode: text().notNull(),
    /** `pending`, `confirmed`, `denied` or `redeemed` (expiry comes from `expires_at`). */
    status: text().notNull().default("pending"),
    model: text().notNull().default(""),
    firmware: text().notNull().default(""),
    requesterIp: text().notNull().default(""),
    /** The gadget made on confirm; its token is issued when the gadget polls. */
    gadgetId: uuid(),
    /** The invitation the gadget sent: only its person is asked, and only they may accept. */
    inviteId: uuid().references(() => gadgetInvites.id, { onDelete: "set null" }),
    lastPolledAt: timestamp({ withTimezone: true }),
    decidedAt: timestamp({ withTimezone: true }),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("gadget_pair_codes_pending_user_code").on(t.userCode).where(sql`${t.status} = 'pending'`),
    index().on(t.requesterIp, t.createdAt),
  ],
);
