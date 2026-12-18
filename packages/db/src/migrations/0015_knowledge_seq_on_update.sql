-- The sync feed hands out rows with seq > the client's cursor, but seq was
-- only assigned on insert: a revision, status change, anchor clear or delete
-- of an already-synced note never reached other machines. Give every update a
-- new feed position, in one place, so no mutation path can forget it.
CREATE OR REPLACE FUNCTION knowledge_bump_seq() RETURNS trigger AS $$
BEGIN
  NEW.seq := nextval(pg_get_serial_sequence('knowledge', 'seq'));
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS knowledge_bump_seq ON "knowledge";
--> statement-breakpoint
CREATE TRIGGER knowledge_bump_seq BEFORE UPDATE ON "knowledge"
  FOR EACH ROW EXECUTE FUNCTION knowledge_bump_seq();
