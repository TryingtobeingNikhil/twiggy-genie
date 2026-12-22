import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { promisify } from 'node:util';

const deriveKey = promisify(scrypt);
const sessionLifetime = 7 * 24 * 60 * 60 * 1000;
export const tokenDigest = (token) => createHash('sha256').update(token).digest('hex');

export async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const key = await deriveKey(password, salt, 64);
  return salt + ':' + key.toString('hex');
}

export async function verifyPassword(password, stored) {
  const [salt, hash] = (stored ?? '00000000000000000000000000000000:' + '00'.repeat(64)).split(':');
  const candidate = await deriveKey(password, salt, 64);
  return timingSafeEqual(candidate, Buffer.from(hash, 'hex')) && Boolean(stored);
}

export function transaction(db, callback) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = callback();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function openDatabase(filename) {
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, email TEXT UNIQUE, password TEXT, profile TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS sessions (
      digest TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS carts (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, revision INTEGER NOT NULL,
      constraints_json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS cart_lines (
      user_id TEXT NOT NULL REFERENCES carts(user_id) ON DELETE CASCADE, dish_id TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 50), PRIMARY KEY (user_id, dish_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS confirmations (
      digest TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL, stage TEXT NOT NULL CHECK(stage IN ('extra', 'ready')),
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS confirmations_by_user ON confirmations(user_id);
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      snapshot TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS orders_by_user ON orders(user_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS chat_state (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, state TEXT NOT NULL
    ) STRICT;
  `);
  return db;
}

export function createSession(db, userId, now = Date.now()) {
  const token = randomBytes(32).toString('base64url');
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(tokenDigest(token), userId, now + sessionLifetime);
  return token;
}

export function createUser(db, profile, email = null, password = null) {
  const id = randomUUID();
  const token = transaction(db, () => {
    db.prepare('INSERT INTO users VALUES (?, ?, ?, ?, ?)').run(id, email, password, JSON.stringify(profile), Date.now());
    return createSession(db, id);
  });
  return { user: { id, email, profile }, token };
}

export function getUser(db, userId) {
  const row = db.prepare('SELECT id, email, profile FROM users WHERE id = ?').get(userId);
  return row && { ...row, profile: JSON.parse(row.profile) };
}

export function authenticate(db, token) {
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
  const row = db.prepare('SELECT user_id FROM sessions WHERE digest = ? AND expires_at > ?').get(tokenDigest(token), Date.now());
  return row ? getUser(db, row.user_id) : undefined;
}
