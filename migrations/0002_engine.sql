-- Which marking engine a row used: 1 = the original rules (Raw | Adjusted), 2 = "Version 2 engine" (one score, in raw).
-- Apply before deploying the Worker that writes it.
ALTER TABLE marks ADD COLUMN engine INTEGER NOT NULL DEFAULT 1;
