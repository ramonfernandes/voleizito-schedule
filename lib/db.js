'use strict';
// Camada de banco com dois modos:
//  - Turso (SQLite na nuvem, via HTTP) quando TURSO_DATABASE_URL está definido — usado na Vercel
//  - SQLite local em arquivo (node:sqlite) caso contrário — usado em dev e no Docker
// Ambos expõem: execute(sql, args) e executeMany([{sql, args}]) → [{ rows, rowsAffected, lastInsertRowid }]

const path = require('node:path');
const fs = require('node:fs');

// Toda alteração em jogadores incrementa a versão da lista via trigger,
// assim cada operação da API é um único comando SQL (atômico).
const NOW_MS = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS games (
    id          TEXT PRIMARY KEY,
    title       TEXT NOT NULL DEFAULT '',
    location    TEXT NOT NULL,
    date        TEXT NOT NULL,
    time        TEXT NOT NULL,
    total_cents INTEGER,       -- valor total (ex.: aluguel da quadra), em centavos
    max_players INTEGER,       -- número de vagas
    notes       TEXT NOT NULL DEFAULT '',
    pass_salt   TEXT NOT NULL,
    pass_hash   TEXT NOT NULL,
    admin_salt  TEXT,          -- senha de admin (opcional): se definida, a senha da lista
    admin_hash  TEXT,          -- só permite ver e adicionar nomes
    team_count  INTEGER,       -- quantidade de times (NULL = times desligados)
    version     INTEGER NOT NULL DEFAULT 1,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS players (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    game_id    TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    paid       INTEGER NOT NULL DEFAULT 0,
    position   INTEGER NOT NULL,
    team       INTEGER,        -- 1..games.team_count, NULL = sem time
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS players_by_game ON players(game_id, position)`,
  `CREATE TABLE IF NOT EXISTS rate (key TEXT PRIMARY KEY, count INTEGER NOT NULL, reset INTEGER NOT NULL)`,
  `CREATE TRIGGER IF NOT EXISTS players_ai AFTER INSERT ON players BEGIN
     UPDATE games SET version = version + 1, updated_at = ${NOW_MS} WHERE id = NEW.game_id; END`,
  `CREATE TRIGGER IF NOT EXISTS players_au AFTER UPDATE ON players BEGIN
     UPDATE games SET version = version + 1, updated_at = ${NOW_MS} WHERE id = NEW.game_id; END`,
  `CREATE TRIGGER IF NOT EXISTS players_ad AFTER DELETE ON players BEGIN
     UPDATE games SET version = version + 1, updated_at = ${NOW_MS} WHERE id = OLD.game_id; END`,
];

// Colunas adicionadas depois da primeira versão (bancos já existentes recebem ALTER TABLE).
const MIGRATIONS = [
  { table: 'games', column: 'admin_salt', sql: 'ALTER TABLE games ADD COLUMN admin_salt TEXT' },
  { table: 'games', column: 'admin_hash', sql: 'ALTER TABLE games ADD COLUMN admin_hash TEXT' },
  { table: 'games', column: 'team_count', sql: 'ALTER TABLE games ADD COLUMN team_count INTEGER' },
  { table: 'players', column: 'team', sql: 'ALTER TABLE players ADD COLUMN team INTEGER' },
];

async function migrate(executeMany) {
  const tables = [...new Set(MIGRATIONS.map((m) => m.table))];
  const results = await executeMany(tables.map((t) => ({ sql: `SELECT '${t}' AS tbl, name FROM pragma_table_info('${t}')` })));
  const have = new Set(results.flatMap((r) => r.rows.map((row) => `${row.tbl}.${row.name}`)));
  const todo = MIGRATIONS.filter((m) => !have.has(`${m.table}.${m.column}`));
  if (!todo.length) return;
  for (const m of todo) {
    try {
      await executeMany([{ sql: m.sql }]);
    } catch (e) {
      if (!/duplicate column/i.test(e.message)) throw e; // outra instância já migrou
    }
  }
}

// ---------------------------------------------------------------- SQLite local

function localDriver(dataDir) {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'volei.db'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000; PRAGMA foreign_keys = ON;');
  const cache = new Map();
  const prep = (sql) => {
    let s = cache.get(sql);
    if (!s) cache.set(sql, (s = db.prepare(sql)));
    return s;
  };
  const run1 = ({ sql, args = [] }) => {
    const stmt = prep(sql);
    if (/^\s*(SELECT|WITH)\b|\bRETURNING\b/i.test(sql)) {
      return { rows: stmt.all(...args), rowsAffected: 0, lastInsertRowid: null };
    }
    const r = stmt.run(...args);
    return { rows: [], rowsAffected: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  };
  return {
    kind: 'sqlite',
    async executeMany(stmts) {
      return stmts.map(run1);
    },
    async init() {
      for (const sql of SCHEMA) db.exec(sql);
      await migrate(this.executeMany);
    },
    close() {
      db.close();
    },
  };
}

// ---------------------------------------------------------------- Turso (HTTP / Hrana)

function encodeArg(v) {
  if (v === null || v === undefined) return { type: 'null' };
  if (typeof v === 'boolean') return { type: 'integer', value: v ? '1' : '0' };
  if (typeof v === 'number') {
    if (Number.isInteger(v)) return { type: 'integer', value: String(v) };
    return { type: 'float', value: v };
  }
  if (typeof v === 'bigint') return { type: 'integer', value: v.toString() };
  return { type: 'text', value: String(v) };
}

function decodeValue(v) {
  switch (v && v.type) {
    case 'null': return null;
    case 'integer': return Number(v.value);
    case 'float': return Number(v.value);
    case 'text': return v.value;
    case 'blob': return Buffer.from(v.base64 || '', 'base64');
    default: return null;
  }
}

function tursoDriver(rawUrl, authToken) {
  const base = rawUrl.replace(/^(libsql|turso|wss?):\/\//, 'https://').replace(/\/+$/, '');
  const endpoint = `${base}/v2/pipeline`;
  return {
    kind: 'turso',
    async executeMany(stmts) {
      const requests = stmts.map(({ sql, args = [] }) => ({ type: 'execute', stmt: { sql, args: args.map(encodeArg) } }));
      requests.push({ type: 'close' });
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}) },
        body: JSON.stringify({ requests }),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Turso HTTP ${res.status}: ${body.slice(0, 300)}`);
      }
      const data = await res.json();
      return stmts.map((_, i) => {
        const r = data.results && data.results[i];
        if (!r || r.type !== 'ok') {
          throw new Error(`Turso: ${(r && r.error && r.error.message) || 'erro desconhecido'}`);
        }
        const result = r.response.result;
        const cols = result.cols.map((c) => c.name);
        return {
          rows: result.rows.map((row) => Object.fromEntries(row.map((v, j) => [cols[j], decodeValue(v)]))),
          rowsAffected: result.affected_row_count || 0,
          lastInsertRowid: result.last_insert_rowid == null ? null : Number(result.last_insert_rowid),
        };
      });
    },
    async init() {
      await this.executeMany(SCHEMA.map((sql) => ({ sql })));
      await migrate((stmts) => this.executeMany(stmts));
    },
    close() {},
  };
}

// ---------------------------------------------------------------- fábrica

function createDb(env = process.env) {
  const url = env.TURSO_DATABASE_URL || env.LIBSQL_URL;
  const driver = url
    ? tursoDriver(url, env.TURSO_AUTH_TOKEN || env.LIBSQL_AUTH_TOKEN)
    : localDriver(env.DATA_DIR || path.join(__dirname, '..', 'data'));

  let ready;
  const ensure = () => (ready ||= driver.init().catch((e) => { ready = null; throw e; }));

  return {
    kind: driver.kind,
    async execute(sql, args = []) {
      await ensure();
      return (await driver.executeMany([{ sql, args }]))[0];
    },
    async executeMany(stmts) {
      await ensure();
      return driver.executeMany(stmts);
    },
    async all(sql, args) {
      return (await this.execute(sql, args)).rows;
    },
    async get(sql, args) {
      return (await this.execute(sql, args)).rows[0];
    },
    close: () => driver.close(),
  };
}

module.exports = { createDb, encodeArg, decodeValue, SCHEMA };
