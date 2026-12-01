'use strict';
// Simulador mínimo do endpoint HTTP do Turso (/v2/pipeline), usado só nos testes.
// Valida o formato das requisições de forma estrita e executa em um SQLite em memória.
const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');

function decodeArg(a) {
  if (!a || typeof a.type !== 'string') throw new Error('arg sem type');
  switch (a.type) {
    case 'null': return null;
    case 'integer':
      if (typeof a.value !== 'string' || !/^-?\d+$/.test(a.value)) throw new Error('integer deve ser string');
      return BigInt(a.value);
    case 'float':
      if (typeof a.value !== 'number') throw new Error('float deve ser number');
      return a.value;
    case 'text':
      if (typeof a.value !== 'string') throw new Error('text deve ser string');
      return a.value;
    default: throw new Error(`tipo desconhecido ${a.type}`);
  }
}

function encodeValue(v) {
  if (v === null || v === undefined) return { type: 'null' };
  if (typeof v === 'bigint') return { type: 'integer', value: v.toString() };
  if (typeof v === 'number') return Number.isInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: v };
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { type: 'blob', base64: Buffer.from(v).toString('base64') };
  return { type: 'text', value: String(v) };
}

function startFakeTurso(token) {
  const db = new DatabaseSync(':memory:');
  const stats = { requests: 0 };
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v2/pipeline') { res.writeHead(404); return res.end(); }
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401); return res.end('unauthorized'); }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      stats.requests++;
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const results = body.requests.map((r) => {
        if (r.type === 'close') return { type: 'ok', response: { type: 'close' } };
        if (r.type !== 'execute') return { type: 'error', error: { message: 'tipo de request não suportado' } };
        try {
          const args = (r.stmt.args || []).map(decodeArg);
          const stmt = db.prepare(r.stmt.sql);
          stmt.setReadBigInts(true);
          const cols = stmt.columns().map((c) => ({ name: c.name, decltype: c.type }));
          let rows = [];
          let affected = 0;
          let lastId = null;
          if (cols.length) {
            rows = stmt.all(...args).map((o) => cols.map((c) => encodeValue(o[c.name])));
          } else {
            const info = stmt.run(...args);
            affected = Number(info.changes);
            lastId = String(info.lastInsertRowid);
          }
          return { type: 'ok', response: { type: 'execute', result: { cols, rows, affected_row_count: affected, last_insert_rowid: lastId } } };
        } catch (e) {
          return { type: 'error', error: { message: e.message, code: 'SQLITE_ERROR' } };
        }
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ baton: null, base_url: null, results }));
    });
  });
  return { server, stats };
}

module.exports = { startFakeTurso };
