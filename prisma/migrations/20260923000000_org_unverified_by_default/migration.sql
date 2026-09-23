-- Organizations must not verify themselves. The previous DEFAULT true was a
-- backfill device for the rows that existed when the column was added; those
-- rows keep their current value (ALTER COLUMN ... SET DEFAULT only affects
-- future inserts). Every organization created from now on starts pending and
-- is verified only when its first admin clicks the emailed link.
ALTER TABLE "organizations" ALTER COLUMN "isVerified" SET DEFAULT false;
