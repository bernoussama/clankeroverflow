-- The sync feed hands out rows with seq > the client's cursor. Two gaps:
-- 1. seq was only assigned on insert, so a revision, status change, anchor
--    clear or delete of an already-synced note never reached other machines.
-- 2. seq came from the sequence when the row was written, not when the
--    transaction committed. A write that took seq 10 but committed after a
--    write with seq 11 landed behind a cursor a client already held.
-- Fix both in one place: a deferred trigger gives every inserted or updated
-- row a fresh seq at commit time, under a transaction lock, so seq order is
-- commit order. The lock is held only from that point to the end of the
-- commit, and the holder touches only rows it already locked, so a waiter
-- cannot deadlock against it. (SET CONSTRAINTS ... IMMEDIATE would fire it
-- early and break that; nothing uses it.) All knowledge commits are
-- serialized for that short window.
DROP TRIGGER IF EXISTS knowledge_bump_seq ON "knowledge";
--> statement-breakpoint
DROP FUNCTION IF EXISTS knowledge_bump_seq();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION knowledge_assign_seq() RETURNS trigger AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('knowledge_seq'));
  UPDATE "knowledge"
    SET seq = nextval(pg_get_serial_sequence('knowledge', 'seq'))
    WHERE id = NEW.id;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS knowledge_assign_seq ON "knowledge";
--> statement-breakpoint
-- The depth guard keeps the trigger's own UPDATE from queueing another event.
CREATE CONSTRAINT TRIGGER knowledge_assign_seq AFTER INSERT OR UPDATE ON "knowledge"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (pg_trigger_depth() = 0)
  EXECUTE FUNCTION knowledge_assign_seq();
