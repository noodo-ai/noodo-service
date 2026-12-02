import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

const sessionSeconds = 7 * 24 * 60 * 60

function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex')
}

function passwordKey(password: string, salt: Uint8Array) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(
      password,
      salt,
      64,
      { N: 2 ** 15, r: 8, p: 3, maxmem: 48 * 1024 * 1024 },
      (error, key) => {
        if (error) reject(error)
        else resolve(key)
      },
    )
  })
}

export class Accounts {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY,
        username TEXT NOT NULL COLLATE NOCASE UNIQUE,
        salt BLOB NOT NULL,
        password_key BLOB NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS sessions_expires_at ON sessions(expires_at);
    `)
  }

  async register(username: string, password: string, previousToken?: string) {
    const salt = randomBytes(16)
    const key = await passwordKey(password, salt)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const user = this.db
        .prepare(
          'INSERT INTO users (username, salt, password_key) VALUES (?, ?, ?) ON CONFLICT(username) DO NOTHING RETURNING id',
        )
        .get(username, salt, key) as { id: number } | undefined
      const session =
        user && this.issueSession(user.id, username, previousToken)
      this.db.exec('COMMIT')
      return session
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  async login(username: string, password: string, previousToken?: string) {
    const user = this.db
      .prepare(
        'SELECT id, username, salt, password_key FROM users WHERE username = ?',
      )
      .get(username) as
      | {
          id: number
          username: string
          salt: Uint8Array
          password_key: Uint8Array
        }
      | undefined
    const key = await passwordKey(password, user?.salt ?? Buffer.alloc(16))
    if (!timingSafeEqual(key, user?.password_key ?? Buffer.alloc(64)) || !user)
      return
    return this.issueSession(user.id, user.username, previousToken)
  }

  current(token?: string) {
    if (!token) return
    return this.db
      .prepare(
        `
      SELECT users.id, users.username FROM sessions JOIN users ON users.id = sessions.user_id
      WHERE token_hash = ? AND expires_at > ?
    `,
      )
      .get(hashToken(token), Date.now()) as
      { id: number; username: string } | undefined
  }

  revoke(token?: string) {
    if (token)
      this.db
        .prepare('DELETE FROM sessions WHERE token_hash = ?')
        .run(hashToken(token))
  }

  private issueSession(
    userId: number,
    username: string,
    previousToken?: string,
  ) {
    const token = randomBytes(32).toString('base64url')
    const now = Date.now()
    this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now)
    this.db
      .prepare('INSERT INTO sessions VALUES (?, ?, ?)')
      .run(hashToken(token), userId, now + sessionSeconds * 1000)
    this.revoke(previousToken)
    return { user: { username }, token, maxAge: sessionSeconds }
  }
}
