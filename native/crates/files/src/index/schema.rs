//! The SQL text of `shared-files-runtime.ts`, spacing included: SQLite stores it in the file as written.

pub(crate) const BASE_SCHEMA: &str = r#"CREATE TABLE IF NOT EXISTS shared_files (
      id TEXT PRIMARY KEY, root_id TEXT NOT NULL, relative_path TEXT NOT NULL, state TEXT NOT NULL,
      identity TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, version TEXT NOT NULL, stat_token TEXT);
    CREATE TABLE IF NOT EXISTS shared_files_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);"#;

pub(crate) const NAMES_SCHEMA: &str = r#"CREATE VIRTUAL TABLE IF NOT EXISTS shared_file_names USING fts5(name, content='', contentless_delete=1, tokenize='trigram');
    CREATE TABLE IF NOT EXISTS shared_dirs (id INTEGER PRIMARY KEY, root_id TEXT NOT NULL, relative_path TEXT NOT NULL, UNIQUE(root_id, relative_path));
    CREATE VIRTUAL TABLE IF NOT EXISTS shared_dir_names USING fts5(name, content='', contentless_delete=1, tokenize='trigram');
    CREATE TRIGGER IF NOT EXISTS shared_files_names_ai AFTER INSERT ON shared_files WHEN new.state = 'present' BEGIN
      INSERT OR REPLACE INTO shared_file_names(rowid, name) VALUES (new.rowid, substr(new.relative_path, length(rtrim(new.relative_path, replace(new.relative_path, '/', ''))) + 1));
    END;
    CREATE TRIGGER IF NOT EXISTS shared_files_names_au AFTER UPDATE ON shared_files
      WHEN old.relative_path IS NOT new.relative_path OR old.state IS NOT new.state BEGIN
      DELETE FROM shared_file_names WHERE rowid = old.rowid;
      INSERT OR REPLACE INTO shared_file_names(rowid, name) SELECT new.rowid, substr(new.relative_path, length(rtrim(new.relative_path, replace(new.relative_path, '/', ''))) + 1) WHERE new.state = 'present';
    END;
    CREATE TRIGGER IF NOT EXISTS shared_files_names_ad AFTER DELETE ON shared_files BEGIN
      DELETE FROM shared_file_names WHERE rowid = old.rowid;
    END;
    CREATE TRIGGER IF NOT EXISTS shared_dirs_names_ai AFTER INSERT ON shared_dirs BEGIN
      INSERT OR REPLACE INTO shared_dir_names(rowid, name) VALUES (new.id, substr(new.relative_path, length(rtrim(new.relative_path, replace(new.relative_path, '/', ''))) + 1));
    END;
    CREATE TRIGGER IF NOT EXISTS shared_dirs_names_ad AFTER DELETE ON shared_dirs BEGIN
      DELETE FROM shared_dir_names WHERE rowid = old.id;
    END;"#;
