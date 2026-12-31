-- Saved marks, used to improve the marker (since 1 Jan 2027; before that, answers were never stored). One row per finished mark
-- sent with `save: 1`. No name, email or code: `id` links to the row in marks. Apply before deploying the Worker.
CREATE TABLE saved (
  id INTEGER PRIMARY KEY,         -- marks.id
  stem TEXT NOT NULL,
  answer TEXT NOT NULL,
  output TEXT NOT NULL,           -- what the resident saw at the end
  draft TEXT                      -- Version 2: the marking before the comment check, when the check changed it
);
