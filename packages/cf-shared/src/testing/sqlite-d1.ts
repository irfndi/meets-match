/**
 * Real-SQLite-backed D1Database double for E2E tests.
 *
 * Node builtins are loaded dynamically with local structural types so
 * this file typechecks under cf-shared's Workers-only tsconfig (no
 * @types/node dependency for the shipped package).
 */

interface SqliteStatement {
  run: (...params: SqlValue[]) => {
    changes: number | bigint;
    lastInsertRowid: number | bigint;
  };
  get: (...params: SqlValue[]) => Record<string, SqlValue> | undefined;
  all: (...params: SqlValue[]) => Array<Record<string, SqlValue>>;
}

interface TestCastInput {}

function castForTest<T>(value: TestCastInput): T {
  return value as T;
}

export interface DatabaseSyncInstance {
  exec: (sql: string) => void;
  prepare: (sql: string) => SqliteStatement;
  close: () => void;
}

export interface SqliteD1 {
  db: D1Database;
  raw: DatabaseSyncInstance;
  close: () => void;
}

type SqlValue = string | number | null;

type BindValue = string | number | boolean | null | undefined;

function normalizeParams(values: ReadonlyArray<BindValue>): SqlValue[] {
  return values.map((v) => {
    if (v === undefined || v === null) return null;
    if (v === true) return 1;
    if (v === false) return 0;
    return v;
  });
}

/**
 * Applies every migration in `migrationsDir` (sorted) to an in-memory
 * SQLite database and serves prepare/bind/run/first/all/batch against
 * it. Unlike the hand-rolled mock D1s, column drift, NOT NULL
 * omissions, and constraint behavior fail loudly here — this is the
 * E2E ground truth for repository SQL.
 */
export async function createSqliteD1(migrationsDir: string): Promise<SqliteD1> {
  const sqliteSpec = "node:sqlite";
  const fsSpec = "node:fs";
  const pathSpec = "node:path";
  const sqlite = (await import(/* @vite-ignore */ sqliteSpec)) as {
    DatabaseSync: new (filename: string) => DatabaseSyncInstance;
  };
  const fs = (await import(/* @vite-ignore */ fsSpec)) as {
    readdirSync: (path: string) => string[];
    readFileSync: (path: string, encoding: string) => string;
  };
  const path = (await import(/* @vite-ignore */ pathSpec)) as {
    join: (...parts: string[]) => string;
  };

  const raw = new sqlite.DatabaseSync(":memory:");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f: string) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    raw.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
  }

  const makeStmt = (sql: string, params: SqlValue[]) => ({
    bind: (...values: BindValue[]) => makeStmt(sql, normalizeParams(values)),
    run: async () => {
      const stmt = raw.prepare(sql);
      const result = stmt.run(...params);
      return {
        success: true,
        meta: {
          changes: Number(result.changes),
          last_row_id: Number(result.lastInsertRowid),
        },
      };
    },
    first: async () => {
      const stmt = raw.prepare(sql);
      const row = stmt.get(...params);
      return row ?? null;
    },
    all: async () => {
      const stmt = raw.prepare(sql);
      return { results: stmt.all(...params) };
    },
    _sql: sql,
    _params: params,
  });

  type Stmt = ReturnType<typeof makeStmt>;

  const db = {
    prepare: (sql: string) => makeStmt(sql, []),
    batch: async (stmts: Stmt[]) => {
      const results = [];
      raw.exec("BEGIN");
      try {
        for (const stmt of stmts) {
          results.push(await stmt.run());
        }
        raw.exec("COMMIT");
      } catch (error) {
        raw.exec("ROLLBACK");
        throw error;
      }
      return results;
    },
    exec: async (sql: string) => {
      raw.exec(sql);
      return { count: 0, duration: 0 };
    },
    dump: async () => new ArrayBuffer(0),
    withSession: () => db,
  };

  return {
    db: castForTest<D1Database>(db),
    raw,
    close: () => raw.close(),
  };
}
