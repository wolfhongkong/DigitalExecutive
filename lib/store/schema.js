import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DEFAULT_SOUL, ensureSoul } from '../soul.js';
import { PREDEFINED_EXECUTIVES, inferKnowledgeDomains, predefinedSoul, validateKnowledgeDomains } from '../builtin-knowledge.js';

const hasColumn = (db, table, name) => db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === name);

// Opens the sandbox database, creating tables and upgrading older layouts in place.
export function openDatabase(directory) {
  const db = new DatabaseSync(join(directory, 'sandbox.sqlite'));
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS profiles (id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS executives (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL,
      bio TEXT NOT NULL, owner_id TEXT NOT NULL REFERENCES profiles(id)
    );
    CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY, executive_id TEXT NOT NULL REFERENCES executives(id),
      profile_id TEXT NOT NULL REFERENCES profiles(id), scope TEXT NOT NULL,
      title TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chunks (
      id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      position INTEGER NOT NULL, content TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY, executive_id TEXT NOT NULL REFERENCES executives(id),
      profile_id TEXT NOT NULL REFERENCES profiles(id), mode TEXT NOT NULL,
      role TEXT NOT NULL, content TEXT NOT NULL, sources TEXT NOT NULL,
      engine TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS originals (
      document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
      storage_name TEXT NOT NULL, filename TEXT NOT NULL, bytes INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recording_reviews (
      document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
      segments TEXT NOT NULL, assignments TEXT NOT NULL, generated TEXT NOT NULL,
      tracking_error TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS voice_samples (
      document_id TEXT NOT NULL,
      segment_index INTEGER NOT NULL,
      profile_id TEXT NOT NULL REFERENCES profiles(id),
      executive_id TEXT NOT NULL REFERENCES executives(id),
      model TEXT NOT NULL, embedding TEXT NOT NULL, duration REAL NOT NULL,
      PRIMARY KEY (document_id, segment_index)
    );
    CREATE INDEX IF NOT EXISTS voice_samples_profile ON voice_samples(profile_id, executive_id);
    CREATE TABLE IF NOT EXISTS executive_memories (
      id TEXT PRIMARY KEY,
      executive_id TEXT NOT NULL REFERENCES executives(id),
      source_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      profile_id TEXT NOT NULL REFERENCES profiles(id), scope TEXT NOT NULL,
      content TEXT NOT NULL, category TEXT NOT NULL, status TEXT NOT NULL,
      date TEXT NOT NULL, created_at TEXT NOT NULL, superseded_by TEXT
    );
    CREATE INDEX IF NOT EXISTS executive_memories_scope ON executive_memories(executive_id, scope, profile_id);
    CREATE TABLE IF NOT EXISTS dream_findings (
      id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      memory_id TEXT REFERENCES executive_memories(id) ON DELETE CASCADE,
      kind TEXT NOT NULL, topic TEXT NOT NULL, content TEXT NOT NULL, date TEXT NOT NULL,
      date_basis TEXT NOT NULL, evidence TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS dream_sources (
      source_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS dream_souls (
      executive_id TEXT PRIMARY KEY REFERENCES executives(id) ON DELETE CASCADE,
      trait_fingerprint TEXT NOT NULL, description TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS embeddings (
      hash TEXT PRIMARY KEY, model TEXT NOT NULL, vector BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS company_profile (
      id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL,
      updated_at TEXT NOT NULL, updated_by TEXT NOT NULL
    );
    INSERT OR IGNORE INTO dream_sources SELECT DISTINCT source_id FROM dream_findings;
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id),
      name TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY, executive_id TEXT NOT NULL REFERENCES executives(id) ON DELETE CASCADE,
      profile_id TEXT NOT NULL REFERENCES profiles(id), mode TEXT NOT NULL,
      project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
      title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
  `);
  if (!hasColumn(db, 'messages', 'conversation_id')) {
    db.exec('BEGIN');
    try {
      db.exec('ALTER TABLE messages ADD COLUMN conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE');
      for (const group of db.prepare('SELECT executive_id, profile_id, mode, MIN(created_at) AS created_at, MAX(created_at) AS updated_at FROM messages GROUP BY executive_id, profile_id, mode').all()) {
        const id = randomUUID();
        const first = db.prepare("SELECT content FROM messages WHERE executive_id = ? AND profile_id = ? AND mode = ? AND role = 'user' ORDER BY rowid LIMIT 1")
          .get(group.executive_id, group.profile_id, group.mode);
        db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, NULL, ?, ?, ?)')
          .run(id, group.executive_id, group.profile_id, group.mode, first?.content.slice(0, 80) || 'Previous conversation', group.created_at, group.updated_at);
        db.prepare('UPDATE messages SET conversation_id = ? WHERE executive_id = ? AND profile_id = ? AND mode = ?')
          .run(id, group.executive_id, group.profile_id, group.mode);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS messages_conversation ON messages(conversation_id)');
  // Episodic memory follows its chat: deleting a message or conversation forgets what was extracted from it.
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_memories (
      id TEXT PRIMARY KEY, executive_id TEXT NOT NULL REFERENCES executives(id),
      profile_id TEXT NOT NULL REFERENCES profiles(id), mode TEXT NOT NULL,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      kind TEXT NOT NULL, topic TEXT NOT NULL, content TEXT NOT NULL, evidence TEXT NOT NULL,
      speaker TEXT NOT NULL, date TEXT NOT NULL, created_at TEXT NOT NULL, superseded_by TEXT
    );
    CREATE INDEX IF NOT EXISTS chat_memories_scope ON chat_memories(executive_id, profile_id, mode);
    CREATE INDEX IF NOT EXISTS chat_memories_message ON chat_memories(message_id);
    CREATE TABLE IF NOT EXISTS executive_relationships (
      id TEXT PRIMARY KEY,
      from_id TEXT NOT NULL REFERENCES executives(id) ON DELETE CASCADE,
      to_id TEXT NOT NULL REFERENCES executives(id) ON DELETE CASCADE,
      type TEXT NOT NULL, created_at TEXT NOT NULL
    );
  `);
  if (!hasColumn(db, 'recording_reviews', 'tracking_error')) {
    db.exec("ALTER TABLE recording_reviews ADD COLUMN tracking_error TEXT NOT NULL DEFAULT ''");
  }
  if (!hasColumn(db, 'recording_reviews', 'analysis_warnings')) {
    db.exec("ALTER TABLE recording_reviews ADD COLUMN analysis_warnings TEXT NOT NULL DEFAULT '[]'");
  }
  for (const [name, definition] of Object.entries({
    voice_embeddings: "TEXT NOT NULL DEFAULT '{}'",
    voice_suggestions: "TEXT NOT NULL DEFAULT '[]'",
    remember_voices: 'INTEGER NOT NULL DEFAULT 0',
    assignments_reviewed: 'INTEGER NOT NULL DEFAULT 1',
    expected_speakers: 'INTEGER',
  })) {
    if (!hasColumn(db, 'recording_reviews', name)) {
      db.exec(`ALTER TABLE recording_reviews ADD COLUMN ${name} ${definition}`);
    }
  }
  if (!hasColumn(db, 'documents', 'derived_from')) {
    db.exec('ALTER TABLE documents ADD COLUMN derived_from TEXT REFERENCES documents(id) ON DELETE CASCADE');
  }
  if (!hasColumn(db, 'executives', 'knowledge_domains')) {
    db.exec('BEGIN');
    try {
      db.exec("ALTER TABLE executives ADD COLUMN knowledge_domains TEXT NOT NULL DEFAULT '[]'");
      for (const item of db.prepare('SELECT id, role FROM executives').all()) {
        db.prepare('UPDATE executives SET knowledge_domains = ? WHERE id = ?').run(JSON.stringify(inferKnowledgeDomains(item.role)), item.id);
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  if (db.prepare('PRAGMA user_version').get().user_version < 1) {
    // Each executive represents a person who can log in; its twin collection belongs to that person.
    db.exec('BEGIN');
    try {
      for (const item of db.prepare(`SELECT executives.id, executives.name FROM executives
        JOIN profiles ON profiles.id = executives.owner_id WHERE profiles.name != executives.name`).all()) {
        db.prepare('INSERT OR IGNORE INTO profiles VALUES (?, ?)').run(item.id, item.name);
        const twin = "executive_id = ? AND scope = 'twin'";
        db.prepare(`UPDATE voice_samples SET profile_id = ? WHERE document_id IN (SELECT id FROM documents WHERE ${twin})`).run(item.id, item.id);
        db.prepare(`UPDATE documents SET profile_id = ? WHERE ${twin}`).run(item.id, item.id);
        db.prepare(`UPDATE executive_memories SET profile_id = ? WHERE ${twin}`).run(item.id, item.id);
        db.prepare("UPDATE conversations SET profile_id = ?, project_id = NULL WHERE executive_id = ? AND mode = 'twin'").run(item.id, item.id);
        db.prepare("UPDATE messages SET profile_id = ? WHERE executive_id = ? AND mode = 'twin'").run(item.id, item.id);
        db.prepare('UPDATE executives SET owner_id = ? WHERE id = ?').run(item.id, item.id);
      }
      db.exec('PRAGMA user_version = 1');
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  return db;
}

// Fills a new database with the sample people and the predefined executives (each seeded only once).
export function seedDatabase({ db, directory, insertExecutive, insertDocument }) {
  if (!db.prepare('SELECT id FROM profiles LIMIT 1').get()) {
    db.prepare('INSERT INTO profiles VALUES (?, ?)').run('alex', 'Alex Morgan');
    db.prepare('INSERT INTO profiles VALUES (?, ?)').run('jordan', 'Jordan Lee');
    insertExecutive.run(
      'alex-executive', 'Alex Morgan', 'Chief Executive Officer',
      'A fictional executive for experimenting with strategy, priorities, and communication.', 'alex',
      JSON.stringify(inferKnowledgeDomains('Chief Executive Officer')),
    );
    insertDocument({
      executiveId: 'alex-executive', profileId: 'alex', scope: 'public',
      title: 'Sample public strategy note (fictional)',
      content: 'Our strategy is to improve customer trust through reliable products, transparent communication, and measurable outcomes. This quarter we prioritize service reliability and customer onboarding over expanding into new markets. Teams should propose small experiments, define success metrics, and share what they learn.',
    });
  }
  if (db.prepare('PRAGMA user_version').get().user_version < 2) {
    // Seeded once, so deleted predefined executives are not recreated on restart.
    db.exec('BEGIN');
    try {
      for (const item of PREDEFINED_EXECUTIVES) {
        if (db.prepare('SELECT 1 FROM executives WHERE id = ?').get(item.id)) continue;
        db.prepare('INSERT OR IGNORE INTO profiles VALUES (?, ?)').run(item.id, item.name);
        insertExecutive.run(item.id, item.name, item.role, item.bio, item.id, JSON.stringify(validateKnowledgeDomains(item.domains)));
        ensureSoul(directory, item.id, predefinedSoul(DEFAULT_SOUL, item));
      }
      db.exec('PRAGMA user_version = 2');
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
}
