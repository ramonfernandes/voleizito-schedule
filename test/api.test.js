'use strict';
// Roda os mesmos testes em três modos:
//  1. SQLite local (como no Docker)
//  2. Turso via HTTP (contra um simulador do protocolo)
//  3. Turso + forma como a Vercel entrega a requisição (rewrite /api/handler?__path=… e req.body já lido)
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createApp } = require('../lib/app');
const { startFakeTurso } = require('./fake-turso');

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${srv.address().port}`)));
const close = (srv) => new Promise((r) => srv.close(r));

function vercelLike(handler) {
  // Simula o roteamento da Vercel: rewrite + helpers que já fazem parse do corpo
  return http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/api/')) {
      const qs = new URLSearchParams(u.search);
      qs.set('__path', u.pathname.slice(5));
      req.url = `/api/handler?${qs}`;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      Object.defineProperty(req, 'body', { value: raw ? JSON.parse(raw) : undefined, configurable: true });
      handler(req, res);
    });
  });
}

const modes = [
  { name: 'SQLite local', setup: async () => ({ env: { DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'volei-')) } }) },
  {
    name: 'Turso (HTTP)',
    setup: async () => {
      const fake = startFakeTurso('tok123');
      const url = await listen(fake.server);
      return { env: { TURSO_DATABASE_URL: url.replace('http://', 'libsql://'), TURSO_AUTH_TOKEN: 'tok123', _http: true }, cleanup: () => close(fake.server), fake };
    },
  },
  {
    name: 'Turso + Vercel',
    vercel: true,
    setup: async () => {
      const fake = startFakeTurso('tok456');
      const url = await listen(fake.server);
      return { env: { TURSO_DATABASE_URL: url.replace('http://', 'libsql://'), TURSO_AUTH_TOKEN: 'tok456', VERCEL: '1' }, cleanup: () => close(fake.server), fake };
    },
  },
];

const sample = { title: 'Vôlei de quinta', location: 'Clube X', date: '2026-12-03', time: '19:00', total: '100,00', maxPlayers: 2, notes: 'Pix: a@b.com', password: 'areia123' };

for (const mode of modes) {
  describe(mode.name, () => {
    let base, srv, ctx;

    before(async () => {
      ctx = await mode.setup();
      const env = { ...ctx.env };
      // o simulador fala http, não https
      if (env.TURSO_DATABASE_URL) {
        const realFetch = globalThis.fetch;
        const target = env.TURSO_DATABASE_URL.replace('libsql://', 'https://');
        const local = env.TURSO_DATABASE_URL.replace('libsql://', 'http://');
        if (!globalThis.__patched) {
          globalThis.__patched = new Map();
          globalThis.fetch = (u, o) => {
            for (const [from, to] of globalThis.__patched) if (String(u).startsWith(from)) u = String(u).replace(from, to);
            return realFetch(u, o);
          };
        }
        globalThis.__patched.set(target, local);
      }
      const { handler } = createApp(env);
      srv = mode.vercel ? vercelLike(handler) : http.createServer(handler);
      base = await listen(srv);
    });
    after(async () => {
      await close(srv);
      if (ctx.cleanup) await ctx.cleanup();
    });

    async function call(method, url, body, token) {
      const headers = {};
      if (body) headers['Content-Type'] = 'application/json';
      if (token) headers['X-List-Token'] = token;
      const res = await fetch(base + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* html */ }
      return { status: res.status, json, text, headers: res.headers };
    }

    test('fluxo completo', async () => {
      assert.equal((await call('GET', '/api/health')).status, 200);

      assert.equal((await call('POST', '/api/lists', { ...sample, location: '' })).status, 400);
      assert.equal((await call('POST', '/api/lists', { ...sample, password: '12' })).status, 400);
      assert.equal((await call('POST', '/api/lists', { ...sample, date: '2026-02-30' })).status, 400);
      assert.equal((await call('POST', '/api/lists', { ...sample, time: '25:00' })).status, 400);

      const created = await call('POST', '/api/lists', sample);
      assert.equal(created.status, 201, created.text);
      const { id, token } = created.json;
      assert.match(id, /^[A-Za-z0-9]{10}$/);

      const anon = await call('GET', `/api/lists/${id}`);
      assert.equal(anon.status, 401);
      assert.ok(!anon.text.includes('Clube X'));
      assert.equal((await call('GET', `/api/lists/${id}`, null, 'x'.repeat(43))).status, 401);
      assert.equal((await call('GET', '/api/lists/AAAAAAAAAA')).status, 404);

      assert.equal((await call('POST', `/api/lists/${id}/unlock`, { password: 'nope' })).status, 403);
      const unlocked = await call('POST', `/api/lists/${id}/unlock`, { password: 'areia123' });
      assert.equal(unlocked.status, 200);
      assert.equal(unlocked.json.token, token);

      const got = await call('GET', `/api/lists/${id}`, null, token);
      assert.equal(got.json.list.total, 100);
      assert.equal(got.json.list.perPerson, null); // ninguém confirmado ainda
      assert.equal(got.json.list.maxPlayers, 2);
      const v1 = got.json.list.version;
      assert.deepEqual((await call('GET', `/api/lists/${id}?since=${v1}`, null, token)).json, { unchanged: true, version: v1 });

      let r = await call('POST', `/api/lists/${id}/players`, { players: [{ name: '  João  ' }, { name: 'Maria', paid: true }, { name: 'Zé' }] }, token);
      assert.equal(r.status, 201, r.text);
      assert.deepEqual(r.json.players.map((p) => [p.name, p.paid]), [['João', false], ['Maria', true], ['Zé', false]]);
      assert.ok(r.json.list.version > v1, 'versão deve subir (trigger)');
      // 3 nomes, 2 vagas: R$ 100 dividido pelos 2 confirmados; o Zé está na espera e não entra na conta
      assert.equal(r.json.list.confirmed, 2);
      assert.equal(r.json.list.perPerson, 50);
      assert.equal((await call('GET', `/api/lists/${id}?since=${v1}`, null, token)).json.players.length, 3);

      const joao = r.json.players[0];
      let v = r.json.list.version;
      r = await call('PATCH', `/api/lists/${id}/players/${joao.id}`, { paid: true }, token);
      assert.equal(r.json.players[0].paid, true);
      assert.ok(r.json.list.version > v);
      r = await call('PATCH', `/api/lists/${id}/players/${joao.id}`, { name: 'João Pedro' }, token);
      assert.equal(r.json.players[0].name, 'João Pedro');
      assert.equal(r.json.players[0].paid, true);
      assert.equal((await call('PATCH', `/api/lists/${id}/players/999999`, { paid: true }, token)).status, 404);

      v = r.json.list.version;
      r = await call('DELETE', `/api/lists/${id}/players/${joao.id}`, null, token);
      assert.deepEqual(r.json.players.map((p) => p.name), ['Maria', 'Zé']);
      assert.ok(r.json.list.version > v);
      r = await call('POST', `/api/lists/${id}/players`, { players: [{ name: 'João Pedro', paid: true }], position: joao.position }, token);
      assert.deepEqual(r.json.players.map((p) => [p.name, p.paid]), [['João Pedro', true], ['Maria', true], ['Zé', false]]);

      assert.equal((await call('POST', `/api/lists/${id}/players`, { players: [{ name: 'Intruso' }] })).status, 401);
      assert.equal((await call('DELETE', `/api/lists/${id}/players/${joao.id}`)).status, 401);

      // sem limite de vagas: 3 confirmados, R$ 100 / 3 arredonda para cima → R$ 33,34
      r = await call('PATCH', `/api/lists/${id}`, { ...sample, location: 'Praia', maxPlayers: '' }, token);
      assert.equal(r.json.list.confirmed, 3);
      assert.equal(r.json.list.perPerson, 33.34);
      r = await call('PATCH', `/api/lists/${id}`, { ...sample, location: 'Praia', total: '', maxPlayers: '' }, token);
      assert.equal(r.json.list.location, 'Praia');
      assert.equal(r.json.list.total, null);
      assert.equal(r.json.list.perPerson, null);
      assert.equal(r.json.list.maxPlayers, null);

      r = await call('POST', `/api/lists/${id}/duplicate`, {}, token);
      assert.equal(r.status, 201);
      assert.notEqual(r.json.id, id);
      const dup = await call('GET', `/api/lists/${r.json.id}`, null, r.json.token);
      assert.equal(dup.json.list.date, '2026-12-10');
      assert.equal(dup.json.players.length, 0);
      assert.equal((await call('GET', `/api/lists/${r.json.id}`, null, token)).status, 401);
      assert.equal((await call('POST', `/api/lists/${r.json.id}/unlock`, { password: 'areia123' })).status, 200);
    });

    test('limite de tentativas de senha (persistido no banco)', async () => {
      const { id } = (await call('POST', '/api/lists', sample)).json;
      let last;
      for (let i = 0; i < 11; i++) last = await call('POST', `/api/lists/${id}/unlock`, { password: 'errada' });
      assert.equal(last.status, 429);
    });

    if (!mode.vercel) {
      test('páginas e cabeçalhos', async () => {
        const home = await call('GET', '/');
        assert.equal(home.status, 200);
        assert.match(home.headers.get('content-security-policy'), /script-src 'self'/);
        assert.equal((await call('GET', '/l/abcdefghij')).status, 200);
        assert.equal((await call('GET', '/app.js')).status, 200);
        assert.equal((await call('GET', '/../server.js')).status, 404);
        assert.equal((await call('GET', '/l/../../etc/passwd')).status, 404);
      });
    }
  });
}
