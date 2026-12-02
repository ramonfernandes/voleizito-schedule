'use strict';
// Lógica HTTP compartilhada entre o servidor local (server.js) e a função da Vercel (api/handler.js).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { createDb } = require('./db');

const scrypt = promisify(crypto.scrypt);

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MAX_PLAYERS_PER_LIST = 200;
const MAX_TEAMS = 8;
const ID_ALPHABET = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ID_LEN = 10;

function createApp(env = process.env) {
  const db = createDb(env);
  const trustProxy = env.TRUST_PROXY === '1' || !!env.VERCEL;

  // ------------------------------------------------------------ segredo dos tokens

  let secretPromise;
  function getSecret() {
    if (env.SECRET) return Promise.resolve(env.SECRET);
    return (secretPromise ||= (async () => {
      const candidate = crypto.randomBytes(32).toString('hex');
      const [, sel] = await db.executeMany([
        { sql: 'INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)', args: ['secret', candidate] },
        { sql: 'SELECT value FROM meta WHERE key = ?', args: ['secret'] },
      ]);
      return sel.rows[0].value;
    })().catch((e) => { secretPromise = null; throw e; }));
  }

  // Dois tipos de token:
  //  - participante: HMAC(id:pass_hash)               (mesmo formato da primeira versão)
  //  - admin:        "a." + HMAC(admin:id:admin_hash)
  // Trocar a senha (ou a de admin) invalida os tokens antigos daquele tipo.
  async function tokenFor(list, role = 'member') {
    const secret = await getSecret();
    if (role === 'admin') {
      return 'a.' + crypto.createHmac('sha256', secret).update(`admin:${list.id}:${list.admin_hash}`).digest('base64url');
    }
    return crypto.createHmac('sha256', secret).update(`${list.id}:${list.pass_hash}`).digest('base64url');
  }

  const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

  // → null (sem acesso) | { role, canEdit, hasAdmin }
  async function accessFor(req, list) {
    const got = String(req.headers['x-list-token'] || '');
    if (!got) return null;
    const hasAdmin = !!list.admin_hash;
    if (hasAdmin && got.startsWith('a.') && same(got, await tokenFor(list, 'admin'))) {
      return { role: 'admin', canEdit: true, hasAdmin };
    }
    if (same(got, await tokenFor(list, 'member'))) {
      // Sem senha de admin, quem tem a senha da lista pode tudo (comportamento original).
      return { role: hasAdmin ? 'member' : 'admin', canEdit: !hasAdmin, hasAdmin };
    }
    return null;
  }

  // ------------------------------------------------------------ limite de tentativas (no banco: funciona em serverless)

  async function rateLimited(key, max, windowMs) {
    const now = Date.now();
    const row = await db.get(
      `INSERT INTO rate (key, count, reset) VALUES (?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN rate.reset < ? THEN 1 ELSE rate.count + 1 END,
         reset = CASE WHEN rate.reset < ? THEN excluded.reset ELSE rate.reset END
       RETURNING count`,
      [key, now + windowMs, now, now],
    );
    return row.count > max;
  }

  function clientIp(req) {
    if (trustProxy) {
      const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      if (fwd) return fwd;
      if (req.headers['x-real-ip']) return String(req.headers['x-real-ip']);
    }
    return (req.socket && req.socket.remoteAddress) || '?';
  }

  // ------------------------------------------------------------ dados

  async function loadList(id) {
    const list = await db.get('SELECT * FROM games WHERE id = ?', [id]);
    if (!list) throw new HttpError(404, 'Lista não encontrada');
    return list;
  }

  // needEdit: excluir, marcar pago, renomear, editar o jogo, duplicar
  async function requireAuth(req, id, needEdit = false) {
    const list = await loadList(id);
    const access = await accessFor(req, list);
    if (!access) throw new HttpError(401, 'Senha necessária');
    if (needEdit && !access.canEdit) throw new HttpError(403, 'Só quem tem a senha de admin pode fazer isso');
    return { list, access };
  }

  async function state(id, access) {
    const [l, p] = await db.executeMany([
      { sql: 'SELECT * FROM games WHERE id = ?', args: [id] },
      { sql: 'SELECT id, name, paid, position, team FROM players WHERE game_id = ? ORDER BY position, id', args: [id] },
    ]);
    const list = l.rows[0];
    if (!list) throw new HttpError(404, 'Lista não encontrada');
    // Valor total dividido pelos confirmados (quem está dentro das vagas; a espera não paga).
    const confirmed = list.max_players ? Math.min(p.rows.length, list.max_players) : p.rows.length;
    const perPersonCents = list.total_cents != null && confirmed ? Math.ceil(list.total_cents / confirmed) : null;
    return {
      list: {
        id: list.id,
        title: list.title,
        location: list.location,
        date: list.date,
        time: list.time,
        total: list.total_cents == null ? null : list.total_cents / 100,
        perPerson: perPersonCents == null ? null : perPersonCents / 100,
        confirmed,
        maxPlayers: list.max_players,
        teamCount: list.team_count || null,
        notes: list.notes,
        version: list.version,
        updatedAt: list.updated_at,
      },
      players: p.rows.map((r) => ({
        id: r.id, name: r.name, paid: !!r.paid, position: r.position, team: r.team == null ? null : r.team,
      })),
      access: { role: access.role, canEdit: access.canEdit, hasAdmin: !!list.admin_hash },
    };
  }

  async function newPassword(value, label) {
    const pw = typeof value === 'string' ? value : '';
    if (pw.length < 4) throw bad(`A ${label} precisa ter pelo menos 4 caracteres`);
    if (pw.length > 128) throw bad(`${label[0].toUpperCase()}${label.slice(1)} muito longa`);
    return pw;
  }

  async function createList(req, body, cloneFrom) {
    if (await rateLimited(`create|${clientIp(req)}`, 30, 60 * 60_000)) {
      throw new HttpError(429, 'Muitas listas criadas. Tente mais tarde.');
    }
    let d, salt, hash, adminSalt = null, adminHash = null;
    if (cloneFrom) {
      d = {
        title: cloneFrom.title,
        location: cloneFrom.location,
        date: body.date ? validDate(body.date) : addDays(cloneFrom.date, 7),
        time: cloneFrom.time,
        total_cents: cloneFrom.total_cents,
        max_players: cloneFrom.max_players,
        notes: cloneFrom.notes,
      };
      salt = cloneFrom.pass_salt;
      hash = cloneFrom.pass_hash;
      adminSalt = cloneFrom.admin_salt || null;
      adminHash = cloneFrom.admin_hash || null;
      d.team_count = cloneFrom.team_count || null;
    } else {
      d = details(body);
      const password = await newPassword(body.password, 'senha');
      ({ salt, hash } = await hashPassword(password));
      if (body.adminPassword) {
        const adminPw = await newPassword(body.adminPassword, 'senha de admin');
        if (adminPw === password) throw bad('A senha de admin precisa ser diferente da senha da lista');
        ({ salt: adminSalt, hash: adminHash } = await hashPassword(adminPw));
      }
    }
    const now = Date.now();
    for (let attempt = 0; attempt < 5; attempt++) {
      const id = newId();
      const r = await db.execute(
        `INSERT OR IGNORE INTO games
         (id, title, location, date, time, total_cents, max_players, notes, pass_salt, pass_hash,
          admin_salt, admin_hash, team_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, d.title, d.location, d.date, d.time, d.total_cents, d.max_players, d.notes, salt, hash,
          adminSalt, adminHash, d.team_count || null, now, now],
      );
      if (r.rowsAffected === 1) {
        if (Math.random() < 0.05) db.execute('DELETE FROM rate WHERE reset < ?', [now]).catch(() => {});
        // Quem cria (ou duplica, já sendo admin) entra como admin
        const created = { id, pass_hash: hash, admin_hash: adminHash };
        return { id, token: await tokenFor(created, adminHash ? 'admin' : 'member') };
      }
    }
    throw new HttpError(500, 'Não foi possível criar a lista');
  }

  // ------------------------------------------------------------ rotas da API

  async function handleApi(req, res, pathname, searchParams) {
    const parts = pathname.split('/').filter(Boolean); // ['api', 'lists', id, ...]
    const method = req.method;

    if (parts[1] === 'health' && parts.length === 2) {
      await db.get('SELECT 1 AS ok');
      return send(res, 200, { ok: true, db: db.kind });
    }
    if (parts[1] !== 'lists') throw new HttpError(404, 'Não encontrado');

    if (parts.length === 2) {
      if (method !== 'POST') throw new HttpError(405, 'Método não permitido');
      return send(res, 201, await createList(req, await readJson(req)));
    }

    const id = parts[2];
    if (!/^[A-Za-z0-9]{10}$/.test(id)) throw new HttpError(404, 'Lista não encontrada');

    if (parts.length === 3) {
      if (method === 'GET') {
        const { list, access } = await requireAuth(req, id);
        const since = Number(searchParams.get('since'));
        if (since && since === list.version) return send(res, 200, { unchanged: true, version: list.version });
        return send(res, 200, await state(id, access));
      }
      if (method === 'PATCH') {
        const { list, access } = await requireAuth(req, id, true);
        const body = await readJson(req);
        const d = details(body);

        // body.admin: { enabled, password? } — ligar, trocar ou desligar a senha de admin
        let adminSalt = list.admin_salt || null;
        let adminHash = list.admin_hash || null;
        let adminChanged = false;
        if (body.admin && typeof body.admin === 'object') {
          if (!body.admin.enabled) {
            adminChanged = !!adminHash;
            adminSalt = adminHash = null;
          } else if (body.admin.password) {
            const pw = await newPassword(body.admin.password, 'senha de admin');
            if (await checkPassword(list, pw)) throw bad('A senha de admin precisa ser diferente da senha da lista');
            ({ salt: adminSalt, hash: adminHash } = await hashPassword(pw));
            adminChanged = true;
          } else if (!adminHash) {
            throw bad('Informe a senha de admin');
          }
        }

        await db.execute(
          `UPDATE games SET title = ?, location = ?, date = ?, time = ?, total_cents = ?, max_players = ?, notes = ?,
           admin_salt = ?, admin_hash = ?, version = version + 1, updated_at = ? WHERE id = ?`,
          [d.title, d.location, d.date, d.time, d.total_cents, d.max_players, d.notes, adminSalt, adminHash, Date.now(), id],
        );
        if (!adminChanged) return send(res, 200, await state(id, access));
        // A senha de admin mudou: devolve um token novo para quem fez a mudança continuar com acesso total
        const updated = { ...list, admin_hash: adminHash };
        const role = adminHash ? 'admin' : 'member';
        return send(res, 200, {
          ...(await state(id, { role: 'admin', canEdit: true })),
          token: await tokenFor(updated, role),
        });
      }
      throw new HttpError(405, 'Método não permitido');
    }

    const action = parts[3];

    if (action === 'unlock' && parts.length === 4 && method === 'POST') {
      const list = await loadList(id);
      if (await rateLimited(`unlock|${clientIp(req)}|${id}`, 10, 10 * 60_000)) {
        throw new HttpError(429, 'Muitas tentativas. Espere alguns minutos.');
      }
      const body = await readJson(req);
      const password = typeof body.password === 'string' ? body.password : '';
      if (!password || password.length > 128) throw new HttpError(403, 'Senha incorreta');
      // Um campo só: a senha digitada decide o nível de acesso
      if (list.admin_hash && (await checkPassword(list, password, 'admin'))) {
        return send(res, 200, { token: await tokenFor(list, 'admin'), role: 'admin' });
      }
      if (await checkPassword(list, password)) {
        return send(res, 200, { token: await tokenFor(list, 'member'), role: list.admin_hash ? 'member' : 'admin' });
      }
      throw new HttpError(403, 'Senha incorreta');
    }

    if (action === 'duplicate' && parts.length === 4 && method === 'POST') {
      const { list } = await requireAuth(req, id, true);
      return send(res, 201, await createList(req, await readJson(req), list));
    }

    // ---------------- times
    // PUT /api/lists/:id/teams  { count: 2..8 | null }   (null desliga os times)
    if (action === 'teams' && parts.length === 4 && method === 'PUT') {
      const { access } = await requireAuth(req, id, true);
      const body = await readJson(req);
      const count = teamCount(body.count);
      if (count == null) {
        await db.executeMany([
          { sql: 'UPDATE games SET team_count = NULL, version = version + 1, updated_at = ? WHERE id = ?', args: [Date.now(), id] },
          { sql: 'UPDATE players SET team = NULL WHERE game_id = ? AND team IS NOT NULL', args: [id] },
        ]);
      } else {
        // diminuir a quantidade devolve para "sem time" quem estava nos times que sumiram
        await db.executeMany([
          { sql: 'UPDATE games SET team_count = ?, version = version + 1, updated_at = ? WHERE id = ?', args: [count, Date.now(), id] },
          { sql: 'UPDATE players SET team = NULL WHERE game_id = ? AND team > ?', args: [id, count] },
        ]);
      }
      return send(res, 200, await state(id, access));
    }

    // POST /api/lists/:id/teams/shuffle  { all?: boolean }
    // Sorteia quem está sem time (all: sorteia todo mundo de novo), mantendo os times equilibrados.
    if (action === 'teams' && parts[4] === 'shuffle' && parts.length === 5 && method === 'POST') {
      const { list, access } = await requireAuth(req, id, true);
      const body = await readJson(req);
      if (!list.team_count) throw bad('Escolha a quantidade de times primeiro');
      const all = !!body.all;
      const rows = await db.all('SELECT id, team FROM players WHERE game_id = ? ORDER BY position, id', [id]);
      const confirmed = list.max_players ? rows.slice(0, list.max_players) : rows; // a espera não joga
      const assignments = assignTeams(confirmed, list.team_count, all);
      if (assignments.length) {
        const cases = assignments.map(() => 'WHEN ? THEN ?').join(' ');
        const args = assignments.flatMap(([pid, team]) => [pid, team]);
        // um único UPDATE (atômico); sem "all", não sobrescreve quem alguém colocou num time no meio tempo
        await db.execute(
          `UPDATE players SET team = CASE id ${cases} END
           WHERE game_id = ? AND id IN (${assignments.map(() => '?').join(', ')})${all ? '' : ' AND team IS NULL'}`,
          [...args, id, ...assignments.map(([pid]) => pid)],
        );
      }
      return send(res, 200, await state(id, access));
    }

    if (action === 'players') {
      if (parts.length === 4 && method === 'POST') {
        // Adicionar nomes é liberado para todos com a senha; só o admin já adiciona como "pago"
        const { access } = await requireAuth(req, id);
        const body = await readJson(req);
        if (!access.canEdit) delete body.position;
        const incoming = Array.isArray(body.players) ? body.players : [];
        const toAdd = incoming
          .map((p) => ({ name: playerName(p && p.name), paid: access.canEdit && !!(p && p.paid) }))
          .slice(0, MAX_PLAYERS_PER_LIST);
        if (!toAdd.length) throw bad('Informe o nome');
        const { n, maxpos } = await db.get(
          'SELECT COUNT(*) AS n, COALESCE(MAX(position), 0) AS maxpos FROM players WHERE game_id = ?', [id]);
        if (n + toAdd.length > MAX_PLAYERS_PER_LIST) throw bad(`Limite de ${MAX_PLAYERS_PER_LIST} nomes por lista`);
        const explicit = toAdd.length === 1 && Number.isInteger(body.position) ? body.position : null;
        const now = Date.now();
        const args = [];
        toAdd.forEach((p, i) => args.push(id, p.name, p.paid ? 1 : 0, explicit ?? maxpos + i + 1, now));
        // um único INSERT com várias linhas = atômico
        await db.execute(
          `INSERT INTO players (game_id, name, paid, position, created_at) VALUES ${toAdd.map(() => '(?, ?, ?, ?, ?)').join(', ')}`,
          args,
        );
        return send(res, 201, await state(id, access));
      }

      const pid = Number(parts[4]);
      if (parts.length === 5 && Number.isInteger(pid)) {
        if (method === 'PATCH') {
          const { list, access } = await requireAuth(req, id, true);
          const body = await readJson(req);
          const sets = [];
          const args = [];
          if (body.name !== undefined) { sets.push('name = ?'); args.push(playerName(body.name)); }
          if (body.paid !== undefined) { sets.push('paid = ?'); args.push(body.paid ? 1 : 0); }
          if (body.team !== undefined) {
            const team = body.team === null || body.team === '' ? null : Number(body.team);
            if (team !== null && (!Number.isInteger(team) || team < 1 || team > (list.team_count || 0))) {
              throw bad('Time inválido');
            }
            sets.push('team = ?');
            args.push(team);
          }
          if (!sets.length) throw bad('Nada para alterar');
          const r = await db.execute(`UPDATE players SET ${sets.join(', ')} WHERE id = ? AND game_id = ?`, [...args, pid, id]);
          if (!r.rowsAffected) throw new HttpError(404, 'Nome não está mais na lista');
          return send(res, 200, await state(id, access));
        }
        if (method === 'DELETE') {
          const { access } = await requireAuth(req, id, true);
          await db.execute('DELETE FROM players WHERE id = ? AND game_id = ?', [pid, id]);
          return send(res, 200, await state(id, access));
        }
      }
    }

    throw new HttpError(404, 'Não encontrado');
  }

  // ------------------------------------------------------------ entrada

  async function handler(req, res) {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return send(res, 400, { error: 'URL inválida' });
    }
    // Na Vercel, /api/* é reescrito para /api/handler?__path=*
    let pathname = url.pathname;
    const rewritten = url.searchParams.get('__path');
    if (rewritten != null && /^\/api\/handler\/?$/.test(pathname)) pathname = `/api/${rewritten}`;

    try {
      if (pathname === '/healthz') return send(res, 200, { ok: true });
      if (pathname.startsWith('/api/')) return await handleApi(req, res, pathname, url.searchParams);
      if (serveStatic(req, res, pathname)) return;
      send(res, 404, 'Página não encontrada', { 'Content-Type': 'text/plain; charset=utf-8' });
    } catch (err) {
      if (err instanceof HttpError) return send(res, err.status, { error: err.message });
      console.error(err);
      send(res, 500, { error: 'Erro interno' });
    }
  }

  return { handler, db };
}

// ---------------------------------------------------------------- utilidades sem estado

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (msg) => new HttpError(400, msg);

function newId() {
  const bytes = crypto.randomBytes(ID_LEN);
  let s = '';
  for (let i = 0; i < ID_LEN; i++) s += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
  return s;
}

async function hashPassword(password, saltHex) {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const buf = await scrypt(password.normalize('NFC'), salt, 32);
  return { salt, hash: buf.toString('hex') };
}

async function checkPassword(list, password, which = 'member') {
  const salt = which === 'admin' ? list.admin_salt : list.pass_salt;
  const want = which === 'admin' ? list.admin_hash : list.pass_hash;
  if (!salt || !want) return false;
  const { hash } = await hashPassword(password, salt);
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(want, 'hex'));
}

function text(v, max, label, required = false) {
  if (v == null) v = '';
  if (typeof v !== 'string') throw bad(`${label} inválido`);
  v = v.replace(/\r\n/g, '\n').trim();
  if (required && !v) throw bad(`Informe ${label}`);
  if (v.length > max) throw bad(`${label} muito longo (máx. ${max})`);
  return v;
}

function validDate(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw bad('Informe a data');
  const [y, m, d] = v.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) throw bad('Data inválida');
  return v;
}

function validTime(v) {
  if (typeof v !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw bad('Informe o horário');
  return v;
}

function moneyCents(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(',', '.'));
  if (!Number.isFinite(n) || n < 0 || n > 100000) throw bad('Valor inválido');
  return Math.round(n * 100);
}

function teamCount(v) {
  if (v == null || v === '' || v === 0) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 2 || n > MAX_TEAMS) throw bad(`Escolha entre 2 e ${MAX_TEAMS} times`);
  return n;
}

// Distribui quem está sem time (ou todos, com all) sempre no time com menos gente; empate é sorteado.
// players: [{id, team}] — retorna [[playerId, team], ...]
function assignTeams(players, count, all = false) {
  const sizes = new Array(count + 1).fill(0); // índice 0 não é usado
  const pending = [];
  for (const p of players) {
    if (!all && p.team >= 1 && p.team <= count) sizes[p.team]++;
    else pending.push(p.id);
  }
  for (let i = pending.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [pending[i], pending[j]] = [pending[j], pending[i]];
  }
  return pending.map((pid) => {
    let min = Infinity;
    for (let t = 1; t <= count; t++) min = Math.min(min, sizes[t]);
    const options = [];
    for (let t = 1; t <= count; t++) if (sizes[t] === min) options.push(t);
    const team = options[crypto.randomInt(options.length)];
    sizes[team]++;
    return [pid, team];
  });
}

function maxPlayers(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > MAX_PLAYERS_PER_LIST) throw bad('Número de vagas inválido');
  return n;
}

function details(body) {
  return {
    title: text(body.title, 80, 'o título'),
    location: text(body.location, 160, 'o local', true),
    date: validDate(body.date),
    time: validTime(body.time),
    total_cents: moneyCents(body.total),
    max_players: maxPlayers(body.maxPlayers),
    notes: text(body.notes, 1000, 'as observações'),
  };
}

function playerName(v) {
  return text(v, 60, 'o nome', true).replace(/\s+/g, ' ');
}

function addDays(isoDate, days) {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; " +
    "manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

function send(res, status, body, headers = {}) {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function parseJsonObject(raw) {
  if (raw == null || raw === '') return {};
  let v;
  try {
    v = typeof raw === 'string' || Buffer.isBuffer(raw) ? JSON.parse(raw.toString('utf8')) : raw;
  } catch {
    throw bad('JSON inválido');
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

function readJson(req) {
  // Na Vercel o corpo já vem lido em req.body
  let preParsed;
  try {
    preParsed = req.body;
  } catch {
    return Promise.reject(bad('JSON inválido'));
  }
  if (preParsed !== undefined) return Promise.resolve(parseJsonObject(preParsed));

  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 64 * 1024) {
        reject(new HttpError(413, 'Requisição muito grande'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(parseJsonObject(chunks.length ? Buffer.concat(chunks) : ''));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

// Arquivos estáticos (usado no modo local/Docker; na Vercel a CDN serve a pasta public/)
const STATIC = {
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
  '/icon-maskable-192.png': ['icon-maskable-192.png', 'image/png'],
  '/icon-maskable-512.png': ['icon-maskable-512.png', 'image/png'],
  '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
};
const fileCache = new Map();
function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  let entry = STATIC[pathname];
  if (!entry && (pathname === '/' || /^\/l\/[A-Za-z0-9]{10}\/?$/.test(pathname))) {
    entry = ['index.html', 'text/html; charset=utf-8'];
  }
  if (!entry) return false;
  let body = fileCache.get(entry[0]);
  if (!body || process.env.NODE_ENV !== 'production') {
    try {
      body = fs.readFileSync(path.join(PUBLIC_DIR, entry[0]));
    } catch {
      return false;
    }
    fileCache.set(entry[0], body);
  }
  res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': entry[1], 'Cache-Control': 'no-cache' });
  res.end(req.method === 'HEAD' ? undefined : body);
  return true;
}

module.exports = { createApp, SECURITY_HEADERS, assignTeams };
