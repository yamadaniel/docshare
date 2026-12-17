-- 利用者。名前と、認証用の secret のハッシュを持つ
CREATE TABLE IF NOT EXISTS users (
  user_id TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
