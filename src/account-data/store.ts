import type { DatabaseSync } from 'node:sqlite'
import type { AccountData } from './schema.js'

export class AccountDataStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS account_data (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        data TEXT NOT NULL
      ) STRICT;
    `)
  }

  get(userId: number) {
    const row = this.db
      .prepare('SELECT revision, data FROM account_data WHERE user_id = ?')
      .get(userId) as { revision: number; data: string } | undefined
    return row
      ? { revision: row.revision, data: JSON.parse(row.data) as AccountData }
      : { revision: 0, data: null }
  }

  put(userId: number, revision: number, data: AccountData): number | undefined {
    const json = JSON.stringify(data)
    const result =
      revision === 0
        ? this.db
            .prepare(
              'INSERT INTO account_data VALUES (?, 1, ?) ON CONFLICT(user_id) DO NOTHING',
            )
            .run(userId, json)
        : this.db
            .prepare(
              'UPDATE account_data SET revision = revision + 1, data = ? WHERE user_id = ? AND revision = ?',
            )
            .run(json, userId, revision)
    if (result.changes === 1) return revision + 1
    const replay = this.db
      .prepare(
        'SELECT revision FROM account_data WHERE user_id = ? AND revision = ? AND data = ?',
      )
      .get(userId, revision + 1, json)
    if (replay) return revision + 1
  }
}
