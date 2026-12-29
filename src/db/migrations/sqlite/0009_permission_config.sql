CREATE TABLE permission_groups (kind TEXT NOT NULL CHECK (kind IN ('live','seeded')), name TEXT NOT NULL, doc TEXT NOT NULL, PRIMARY KEY (kind, name));
