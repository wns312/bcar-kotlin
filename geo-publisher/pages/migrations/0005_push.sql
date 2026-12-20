-- One cursor per opted-in browser. Never copy customer details to the delivery queue.
CREATE TABLE consultation_push_devices (
  endpoint TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  last_id INTEGER NOT NULL,
  next_attempt INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  claim TEXT
) STRICT;
