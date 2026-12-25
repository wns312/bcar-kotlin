-- Existing events and server-side receipts still represent one action.
ALTER TABLE events ADD COLUMN action_count INTEGER NOT NULL DEFAULT 1 CHECK (action_count BETWEEN 1 AND 50);
ALTER TABLE events ADD COLUMN last_photo INTEGER CHECK (last_photo BETWEEN 1 AND 9999);
