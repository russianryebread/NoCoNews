CREATE TABLE invite_requests (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined')),
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    reviewed_at INTEGER,
    reviewed_by INTEGER REFERENCES users(id),
    CHECK ((status = 'pending' AND reviewed_at IS NULL AND reviewed_by IS NULL)
        OR (status <> 'pending' AND reviewed_at IS NOT NULL AND reviewed_by IS NOT NULL))
);

CREATE INDEX invite_requests_queue ON invite_requests(status, id DESC);

ALTER TABLE member_invites ADD COLUMN request_id INTEGER REFERENCES invite_requests(id);
