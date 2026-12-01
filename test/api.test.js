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

    test('senha de admin: participante só lê e adiciona', async () => {
      assert.equal((await call('POST', '/api/lists', { ...sample, adminPassword: 'areia123' })).status, 400); // igual à da lista
      assert.equal((await call('POST', '/api/lists', { ...sample, adminPassword: '12' })).status, 400);

      const created = await call('POST', '/api/lists', { ...sample, adminPassword: 'chefe999' });
      assert.equal(created.status, 201, created.text);
      const { id, token: creatorToken } = created.json;
      assert.ok(creatorToken.startsWith('a.'), 'quem cria entra como admin');

      // participante
      const mem = (await call('POST', `/api/lists/${id}/unlock`, { password: 'areia123' })).json;
      assert.equal(mem.role, 'member');
      let r = await call('GET', `/api/lists/${id}`, null, mem.token);
      assert.deepEqual(r.json.access, { role: 'member', canEdit: false, hasAdmin: true });

      r = await call('POST', `/api/lists/${id}/players`, { players: [{ name: 'Ana', paid: true }, { name: 'Bia' }], position: -5 }, mem.token);
      assert.equal(r.status, 201);
      assert.deepEqual(r.json.players.map((p) => [p.name, p.paid]), [['Ana', false], ['Bia', false]], 'participante não marca pago');
      const ana = r.json.players[0];

      assert.equal((await call('PATCH', `/api/lists/${id}/players/${ana.id}`, { paid: true }, mem.token)).status, 403);
      assert.equal((await call('PATCH', `/api/lists/${id}/players/${ana.id}`, { name: 'X' }, mem.token)).status, 403);
      assert.equal((await call('DELETE', `/api/lists/${id}/players/${ana.id}`, null, mem.token)).status, 403);
      assert.equal((await call('PATCH', `/api/lists/${id}`, { ...sample, location: 'Outro' }, mem.token)).status, 403);
      assert.equal((await call('POST', `/api/lists/${id}/duplicate`, {}, mem.token)).status, 403);
      // não dá para forjar token de admin
      assert.equal((await call('GET', `/api/lists/${id}`, null, 'a.' + mem.token)).status, 401);

      // admin (entrando pela tela de senha)
      const adm = (await call('POST', `/api/lists/${id}/unlock`, { password: 'chefe999' })).json;
      assert.equal(adm.role, 'admin');
      assert.equal(adm.token, creatorToken);
      r = await call('PATCH', `/api/lists/${id}/players/${ana.id}`, { paid: true }, adm.token);
      assert.equal(r.status, 200);
      assert.equal(r.json.players[0].paid, true);
      assert.deepEqual(r.json.access, { role: 'admin', canEdit: true, hasAdmin: true });
      assert.equal((await call('DELETE', `/api/lists/${id}/players/${r.json.players[1].id}`, null, adm.token)).status, 200);

      // duplicar mantém as duas senhas
      const dup = (await call('POST', `/api/lists/${id}/duplicate`, {}, adm.token)).json;
      assert.ok(dup.token.startsWith('a.'));
      assert.equal((await call('POST', `/api/lists/${dup.id}/unlock`, { password: 'areia123' })).json.role, 'member');
      assert.equal((await call('POST', `/api/lists/${dup.id}/unlock`, { password: 'chefe999' })).json.role, 'admin');

      // trocar a senha de admin: token antigo de admin para de valer, o novo vem na resposta
      assert.equal((await call('PATCH', `/api/lists/${id}`, { ...sample, admin: { enabled: true, password: 'areia123' } }, adm.token)).status, 400);
      r = await call('PATCH', `/api/lists/${id}`, { ...sample, admin: { enabled: true, password: 'novaSenha' } }, adm.token);
      assert.equal(r.status, 200, r.text);
      assert.ok(r.json.token.startsWith('a.'));
      assert.equal((await call('GET', `/api/lists/${id}`, null, adm.token)).status, 401);
      assert.equal((await call('GET', `/api/lists/${id}`, null, r.json.token)).json.access.role, 'admin');
      assert.equal((await call('GET', `/api/lists/${id}`, null, mem.token)).json.access.role, 'member', 'participante não é afetado');

      // manter (enabled sem senha) não muda nada
      r = await call('PATCH', `/api/lists/${id}`, { ...sample, admin: { enabled: true } }, r.json.token);
      assert.equal(r.status, 200);
      assert.equal(r.json.token, undefined);
      const admToken = (await call('POST', `/api/lists/${id}/unlock`, { password: 'novaSenha' })).json.token;

      // desligar a senha de admin: todos com a senha da lista voltam a poder tudo
      r = await call('PATCH', `/api/lists/${id}`, { ...sample, admin: { enabled: false } }, admToken);
      assert.equal(r.status, 200);
      assert.ok(!r.json.token.startsWith('a.'));
      assert.deepEqual((await call('GET', `/api/lists/${id}`, null, mem.token)).json.access, { role: 'admin', canEdit: true, hasAdmin: false });
      assert.equal((await call('POST', `/api/lists/${id}/unlock`, { password: 'novaSenha' })).status, 403);

      // lista sem admin: quem tem a senha pode ligar a senha de admin
      r = await call('PATCH', `/api/lists/${id}`, { ...sample, admin: { enabled: true } }, mem.token);
      assert.equal(r.status, 400); // precisa informar a senha
      r = await call('PATCH', `/api/lists/${id}`, { ...sample, admin: { enabled: true, password: 'chefe999' } }, mem.token);
      assert.equal(r.status, 200);
      assert.ok(r.json.token.startsWith('a.'));
      assert.equal((await call('GET', `/api/lists/${id}`, null, mem.token)).json.access.canEdit, false);
    });

    test('times: alocação manual, sorteio equilibrado e quantidade', async () => {
      const { id, token } = (await call('POST', '/api/lists', { ...sample, maxPlayers: 9 })).json;
      const names = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'Espera1'];
      let r = await call('POST', `/api/lists/${id}/players`, { players: names.map((name) => ({ name })) }, token);
      const byName = (st, n) => st.players.find((p) => p.name === n);
      assert.equal(r.json.list.teamCount, null);

      // sem times ligados não dá para sortear nem alocar
      assert.equal((await call('POST', `/api/lists/${id}/teams/shuffle`, {}, token)).status, 400);
      assert.equal((await call('PATCH', `/api/lists/${id}/players/${byName(r.json, 'A1').id}`, { team: 1 }, token)).status, 400);
      assert.equal((await call('PUT', `/api/lists/${id}/teams`, { count: 1 }, token)).status, 400);
      assert.equal((await call('PUT', `/api/lists/${id}/teams`, { count: 9 }, token)).status, 400);

      r = await call('PUT', `/api/lists/${id}/teams`, { count: 3 }, token);
      assert.equal(r.json.list.teamCount, 3);

      // alocação manual: A1 e A2 no time 1, A3 no time 2
      for (const [n, t] of [['A1', 1], ['A2', 1], ['A3', 2]]) {
        r = await call('PATCH', `/api/lists/${id}/players/${byName(r.json, n).id}`, { team: t }, token);
        assert.equal(r.status, 200, r.text);
      }
      assert.equal((await call('PATCH', `/api/lists/${id}/players/${byName(r.json, 'A4').id}`, { team: 4 }, token)).status, 400);

      // sortear quem falta: mantém os manuais, equilibra 9 confirmados em 3/3/3, espera fica de fora
      r = await call('POST', `/api/lists/${id}/teams/shuffle`, {}, token);
      assert.equal(r.status, 200, r.text);
      assert.equal(byName(r.json, 'A1').team, 1);
      assert.equal(byName(r.json, 'A2').team, 1);
      assert.equal(byName(r.json, 'A3').team, 2);
      assert.equal(byName(r.json, 'Espera1').team, null, 'lista de espera não entra nos times');
      const sizes = (st) => [1, 2, 3].map((t) => st.players.filter((p) => p.team === t).length);
      assert.deepEqual(sizes(r.json), [3, 3, 3]);

      // tirar alguém do time e sortear de novo só essa pessoa
      r = await call('PATCH', `/api/lists/${id}/players/${byName(r.json, 'A9').id}`, { team: null }, token);
      assert.equal(byName(r.json, 'A9').team, null);
      const before = r.json.players.filter((p) => p.name !== 'A9').map((p) => [p.name, p.team]);
      r = await call('POST', `/api/lists/${id}/teams/shuffle`, {}, token);
      assert.deepEqual(r.json.players.filter((p) => p.name !== 'A9').map((p) => [p.name, p.team]), before);
      assert.deepEqual(sizes(r.json), [3, 3, 3]);

      // sortear todos de novo continua equilibrado
      r = await call('POST', `/api/lists/${id}/teams/shuffle`, { all: true }, token);
      assert.deepEqual(sizes(r.json), [3, 3, 3]);

      // reduzir para 2 times: quem estava no time 3 fica sem time
      r = await call('PUT', `/api/lists/${id}/teams`, { count: 2 }, token);
      assert.equal(r.json.players.filter((p) => p.team === 3).length, 0);
      assert.equal(r.json.players.filter((p) => p.team === null).length, 4); // 3 do time 3 + espera
      r = await call('POST', `/api/lists/${id}/teams/shuffle`, {}, token);
      const s2 = [1, 2].map((t) => r.json.players.filter((p) => p.team === t).length).sort();
      assert.deepEqual(s2, [4, 5]);

      // duplicar mantém a quantidade de times, mas sem jogadores
      const dup = (await call('POST', `/api/lists/${id}/duplicate`, {}, token)).json;
      assert.equal((await call('GET', `/api/lists/${dup.id}`, null, dup.token)).json.list.teamCount, 2);

      // desligar os times limpa tudo
      r = await call('PUT', `/api/lists/${id}/teams`, { count: null }, token);
      assert.equal(r.json.list.teamCount, null);
      assert.ok(r.json.players.every((p) => p.team === null));

      // com senha de admin, participante vê os times mas não mexe
      const adm = (await call('POST', '/api/lists', { ...sample, adminPassword: 'chefe999' })).json;
      await call('PUT', `/api/lists/${adm.id}/teams`, { count: 2 }, adm.token);
      const mem = (await call('POST', `/api/lists/${adm.id}/unlock`, { password: 'areia123' })).json.token;
      r = await call('POST', `/api/lists/${adm.id}/players`, { players: [{ name: 'Zé' }] }, mem);
      assert.equal(r.json.list.teamCount, 2);
      assert.equal((await call('PUT', `/api/lists/${adm.id}/teams`, { count: 3 }, mem)).status, 403);
      assert.equal((await call('POST', `/api/lists/${adm.id}/teams/shuffle`, {}, mem)).status, 403);
      assert.equal((await call('PATCH', `/api/lists/${adm.id}/players/${r.json.players[0].id}`, { team: 1 }, mem)).status, 403);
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

test('migração: banco criado na primeira versão ganha as colunas novas (admin e times)', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volei-mig-'));
  const old = new DatabaseSync(path.join(dir, 'volei.db'));
  old.exec(`CREATE TABLE games (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', location TEXT NOT NULL,
    date TEXT NOT NULL, time TEXT NOT NULL, total_cents INTEGER, max_players INTEGER, notes TEXT NOT NULL DEFAULT '',
    pass_salt TEXT NOT NULL, pass_hash TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
  old.exec(`CREATE TABLE players (id INTEGER PRIMARY KEY AUTOINCREMENT, game_id TEXT NOT NULL REFERENCES games(id),
    name TEXT NOT NULL, paid INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL, created_at INTEGER NOT NULL)`);
  old.close();
  const { handler, db } = createApp({ DATA_DIR: dir });
  const srv = http.createServer(handler);
  const base = await listen(srv);
  try {
    const res = await fetch(`${base}/api/lists`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...sample, adminPassword: 'chefe999' }),
    });
    assert.equal(res.status, 201);
    const cols = (await db.all("SELECT name FROM pragma_table_info('games')")).map((r) => r.name);
    assert.ok(cols.includes('admin_salt') && cols.includes('admin_hash') && cols.includes('team_count'));
    const pcols = (await db.all("SELECT name FROM pragma_table_info('players')")).map((r) => r.name);
    assert.ok(pcols.includes('team'));
  } finally {
    await close(srv);
  }
});
