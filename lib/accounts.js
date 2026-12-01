import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { InputError, text } from './input.js';

const hashToken = token => createHash('sha256').update(token).digest('hex');

// Login accounts map provider identities to a person (profile); sessions are stored only as token hashes.
export function createAccountStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id),
      name TEXT NOT NULL, email TEXT, created_at TEXT NOT NULL, last_login_at TEXT
    );
    CREATE TABLE IF NOT EXISTS account_identities (
      provider TEXT NOT NULL, subject TEXT NOT NULL, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      email TEXT, email_verified INTEGER NOT NULL DEFAULT 0, password_hash TEXT, created_at TEXT NOT NULL,
      PRIMARY KEY (provider, subject)
    );
    CREATE TABLE IF NOT EXISTS auth_sessions (
      token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL, expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS auth_sessions_account ON auth_sessions(account_id);
  `);
  const identities = accountId => db.prepare(`SELECT provider, email, email_verified AS emailVerified
    FROM account_identities WHERE account_id = ? ORDER BY created_at`).all(accountId)
    .map(item => ({ ...item, emailVerified: Boolean(item.emailVerified) }));
  const account = id => {
    const item = db.prepare(`SELECT accounts.id, accounts.profile_id AS profileId, accounts.name, accounts.email,
      accounts.created_at AS createdAt, accounts.last_login_at AS lastLoginAt, profiles.name AS profileName
      FROM accounts JOIN profiles ON profiles.id = accounts.profile_id WHERE accounts.id = ?`).get(id);
    return item && { ...item, identities: identities(item.id) };
  };
  return {
    identity(provider, subject) {
      const row = db.prepare('SELECT account_id AS accountId, password_hash AS passwordHash FROM account_identities WHERE provider = ? AND subject = ?')
        .get(provider, subject);
      return row && { ...account(row.accountId), passwordHash: row.passwordHash };
    },
    // Every new account gets its own new person; admins can later link it to an existing one.
    create({ provider, subject, name, email = null, emailVerified = false, passwordHash = null }) {
      const now = new Date().toISOString();
      const id = randomUUID();
      const profileId = randomUUID();
      const displayName = text(name, 'Name', 80);
      db.exec('BEGIN');
      try {
        if (db.prepare('SELECT 1 FROM account_identities WHERE provider = ? AND subject = ?').get(provider, subject)) {
          throw new InputError(provider === 'password' ? 'An account with this email already exists. Sign in instead.' : 'This login is already registered.', 409);
        }
        db.prepare('INSERT INTO profiles VALUES (?, ?)').run(profileId, displayName);
        db.prepare('INSERT INTO accounts (id, profile_id, name, email, created_at) VALUES (?, ?, ?, ?, ?)').run(id, profileId, displayName, email, now);
        db.prepare(`INSERT INTO account_identities (provider, subject, account_id, email, email_verified, password_hash, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(provider, subject, id, email, emailVerified ? 1 : 0, passwordHash, now);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return account(id);
    },
    updateIdentity(provider, subject, { email, emailVerified }) {
      db.prepare('UPDATE account_identities SET email = ?, email_verified = ? WHERE provider = ? AND subject = ?')
        .run(email ?? null, emailVerified ? 1 : 0, provider, subject);
    },
    account,
    list() {
      return db.prepare('SELECT id FROM accounts ORDER BY created_at, rowid').all().map(item => account(item.id));
    },
    link(accountId, profileId) {
      if (!account(text(accountId, 'Account ID'))) throw new InputError('Account not found.', 404);
      if (!db.prepare('SELECT 1 FROM profiles WHERE id = ?').get(text(profileId, 'Person'))) throw new InputError('Person not found.', 404);
      db.prepare('UPDATE accounts SET profile_id = ? WHERE id = ?').run(profileId, accountId);
      return account(accountId);
    },
    createSession(accountId, days) {
      const token = randomBytes(32).toString('base64url');
      const now = new Date();
      db.prepare('DELETE FROM auth_sessions WHERE expires_at < ?').run(now.toISOString());
      db.prepare('INSERT INTO auth_sessions VALUES (?, ?, ?, ?)').run(hashToken(token), accountId, now.toISOString(),
        new Date(now.getTime() + days * 86_400_000).toISOString());
      db.prepare('UPDATE accounts SET last_login_at = ? WHERE id = ?').run(now.toISOString(), accountId);
      return token;
    },
    session(token) {
      if (!token) return null;
      const row = db.prepare('SELECT account_id AS accountId FROM auth_sessions WHERE token_hash = ? AND expires_at > ?')
        .get(hashToken(token), new Date().toISOString());
      return row ? account(row.accountId) : null;
    },
    deleteSession(token) {
      if (token) db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(hashToken(token));
    },
  };
}
