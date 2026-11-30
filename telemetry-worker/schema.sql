-- Anonymous daily usage for kintai-plus-mcp.
-- Do not add columns for IP addresses, headers, tokens, staff, or attendance.

CREATE TABLE IF NOT EXISTS daily_installs (
  install_id TEXT NOT NULL,
  day TEXT NOT NULL,
  version TEXT NOT NULL,
  os TEXT NOT NULL,
  arch TEXT NOT NULL,
  node_version INTEGER NOT NULL,
  PRIMARY KEY (install_id, day)
) STRICT;

CREATE TABLE IF NOT EXISTS daily_counts (
  install_id TEXT NOT NULL,
  day TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('tool', 'prompt', 'resource')),
  name TEXT NOT NULL,
  count INTEGER NOT NULL CHECK (count > 0),
  PRIMARY KEY (install_id, day, kind, name)
) STRICT;
