-- events.completed tracks whether a MyLinks event finished processing (added after 0001 was applied remotely).
ALTER TABLE events ADD COLUMN completed INTEGER NOT NULL DEFAULT 0;
