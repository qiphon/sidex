-- Schema v4 had query helpers for these tables but did not create them.
CREATE TABLE IF NOT EXISTS chat_sessions (
    id            TEXT PRIMARY KEY,
    title         TEXT NOT NULL,
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL,
    model         TEXT NOT NULL,
    mode          TEXT NOT NULL,
    workspace     TEXT NOT NULL,
    message_count INTEGER NOT NULL DEFAULT 0,
    pinned        INTEGER NOT NULL DEFAULT 0,
    archived      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS chat_workspace
    ON chat_sessions(workspace, pinned DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS chat_messages (
    id           TEXT PRIMARY KEY,
    session_id   TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
    role         TEXT NOT NULL,
    content      TEXT NOT NULL,
    tool_calls   TEXT,
    tool_call_id TEXT,
    created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_by_session ON chat_messages(session_id, created_at);

-- Protect pending work from deletion until explicitly dismissed or finished.
CREATE TABLE IF NOT EXISTS team_checkpoints (
    session_id TEXT PRIMARY KEY REFERENCES chat_sessions(id) ON DELETE RESTRICT,
    turn       TEXT NOT NULL,
    ticket     TEXT NOT NULL,
    identity   TEXT NOT NULL,
    info       TEXT NOT NULL,
    data       TEXT NOT NULL
);
