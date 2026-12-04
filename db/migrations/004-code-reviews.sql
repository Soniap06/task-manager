CREATE TABLE code_reviews (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL,
    pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
    head_sha TEXT NOT NULL CHECK (length(head_sha) = 40),
    state TEXT NOT NULL CHECK (state IN ('running', 'completed', 'limited', 'skipped', 'stale', 'error')),
    review_url TEXT,
    summary TEXT NOT NULL DEFAULT '',
    error TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (project_id, pull_request_number, head_sha)
) STRICT;

CREATE INDEX code_reviews_project_pr ON code_reviews(project_id, pull_request_number, updated_at);
