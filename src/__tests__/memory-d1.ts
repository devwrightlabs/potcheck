import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

/** Minimal D1-compatible wrapper over node:sqlite for local tests. */
export function createMemoryD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../../migrations/0001_payment_slots.sql', import.meta.url), 'utf8'));
  function statement(sql: string, args: unknown[] = []) {
    return {
      bind(...next: unknown[]) {
        return statement(sql, next);
      },
      async first() {
        const row = db.prepare(sql).get(...(args as never[]));
        return row ?? null;
      },
      async all() {
        return { results: db.prepare(sql).all(...(args as never[])) };
      },
      async run() {
        const result = db.prepare(sql).run(...(args as never[]));
        return { success: true, meta: { changes: Number(result.changes) } };
      },
      _exec() {
        const result = db.prepare(sql).run(...(args as never[]));
        return Number(result.changes);
      },
    };
  }
  return {
    prepare(sql: string) {
      return statement(sql);
    },
    async batch(stmts: Array<{ _exec: () => number }>) {
      db.exec('BEGIN');
      try {
        const out = stmts.map((s) => ({ success: true, meta: { changes: s._exec() } }));
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    _db: db,
  };
}
