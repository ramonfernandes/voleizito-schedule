'use strict';

// ------------------------------------------------------------ utilidades

const $app = document.getElementById('app');
const $toast = document.getElementById('toast');

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v ? JSON.parse(v) : fallback;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch { /* modo privado etc. */ }
  },
};

const tokens = {
  get: (id) => store.get('volei:tokens', {})[id],
  set(id, t) {
    const all = store.get('volei:tokens', {});
    all[id] = t;
    store.set('volei:tokens', all);
  },
  clear(id) {
    const all = store.get('volei:tokens', {});
    delete all[id];
    store.set('volei:tokens', all);
  },
};

const recent = {
  all: () => store.get('volei:recent', []),
  save(list) {
    const items = recent.all().filter((r) => r.id !== list.id);
    items.unshift({ id: list.id, title: list.title, location: list.location, date: list.date, time: list.time });
    store.set('volei:recent', items.slice(0, 30));
  },
  remove(id) {
    store.set('volei:recent', recent.all().filter((r) => r.id !== id));
  },
};

async function api(method, url, body, token) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers['X-List-Token'] = token;
  let res;
  try {
    res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  } catch {
    setOffline(true);
    const e = new Error('Sem conexão. Tente de novo.');
    e.status = 0;
    throw e;
  }
  // O service worker marca com X-Offline quando devolve a última versão salva
  setOffline(res.headers.get('X-Offline') === '1');
  let data = null;
  try {
    data = await res.json();
  } catch { /* sem corpo */ }
  if (!res.ok) {
    const e = new Error((data && data.error) || 'Algo deu errado');
    e.status = res.status;
    throw e;
  }
  return data;
}

// Aviso de "sem conexão"
const $offline = document.getElementById('offline');
function setOffline(on) {
  if ($offline) $offline.hidden = !on;
}
window.addEventListener('offline', () => setOffline(true));
window.addEventListener('online', () => {
  setOffline(false);
  if (view.state) refresh(true);
});

let toastTimer;
function toast(message, action) {
  clearTimeout(toastTimer);
  $toast.replaceChildren(h('span', null, message));
  if (action) {
    $toast.append(h('button', {
      type: 'button',
      onclick: () => { hideToast(); action.run(); },
    }, action.label));
  }
  $toast.hidden = false;
  toastTimer = setTimeout(hideToast, action ? 6000 : 2500);
}
function hideToast() {
  $toast.hidden = true;
}

function parseDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}
function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function cap(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
function fmtDateLong(iso) {
  return cap(parseDate(iso).toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: '2-digit' }));
}
function fmtDateShort(iso) {
  const d = parseDate(iso);
  const wd = d.toLocaleDateString('pt-BR', { weekday: 'short' }).replace('.', '');
  return `${cap(wd)}, ${d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })}`;
}
const money = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const fmtMoney = (v) => money.format(v);

function listUrl(id) {
  return `${location.origin}/l/${id}`;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = h('textarea', { readonly: true, class: 'offscreen' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch { /* nada */ }
    ta.remove();
    return ok;
  }
}

// Aceita nomes colados de uma lista do WhatsApp: "1. João ✅", "- Maria", etc.
function parseNames(raw) {
  return raw
    .split(/\r?\n/)
    .map((line) => {
      let s = line.trim();
      const paid = /[✅✔☑]/u.test(s);
      s = s
        .replace(/[✅✔☑]️?/gu, '')
        .replace(/^\s*\d+\s*[.)\-–:]?\s*/, '')
        .replace(/^[-•*·]\s*/, '')
        .replace(/\s+/g, ' ')
        .trim();
      return { name: s.slice(0, 60), paid };
    })
    .filter((p) => p.name);
}

// ------------------------------------------------------------ formulário de detalhes

function detailsFields(values = {}) {
  const field = (label, input, hint) =>
    h('label', { class: 'field' }, h('span', { class: 'label' }, label), input, hint && h('span', { class: 'hint' }, hint));

  return [
    field('Título', h('input', { name: 'title', maxlength: 80, placeholder: 'Vôlei de quinta', value: values.title || '' })),
    field('Local *', h('input', { name: 'location', maxlength: 160, required: true, placeholder: 'Quadra do clube, Rua…', value: values.location || '' })),
    h('div', { class: 'row2' },
      field('Data *', h('input', { name: 'date', type: 'date', required: true, value: values.date || todayIso() })),
      field('Horário *', h('input', { name: 'time', type: 'time', required: true, value: values.time || '19:00' })),
    ),
    h('div', { class: 'row2' },
      field('Valor total', h('input', {
        name: 'total', inputmode: 'decimal', placeholder: 'R$ 0,00',
        value: values.total != null ? values.total.toFixed(2).replace('.', ',') : '',
      })),
      field('Vagas', h('input', {
        name: 'maxPlayers', type: 'number', inputmode: 'numeric', min: 1, max: 200, placeholder: 'sem limite',
        value: values.maxPlayers != null ? values.maxPlayers : '',
      })),
    ),
    h('p', { class: 'hint form-hint' }, 'O valor total (ex.: aluguel da quadra) é dividido entre os confirmados. Quem está na espera não paga.'),
    field('Observações', h('textarea', { name: 'notes', maxlength: 1000, rows: 2, placeholder: 'Pix: chave@email.com · levar bola', value: values.notes || '' })),
  ];
}

function readDetails(form) {
  const f = new FormData(form);
  return {
    title: f.get('title'),
    location: f.get('location'),
    date: f.get('date'),
    time: f.get('time'),
    total: String(f.get('total') || '').replace(/[R$\s]/g, '').replace(/\.(?=\d{3})/g, '').replace(',', '.') || null,
    maxPlayers: f.get('maxPlayers') || null,
    notes: f.get('notes'),
  };
}

function passwordInput(attrs) {
  const input = h('input', { type: 'password', autocomplete: 'off', ...attrs });
  const toggle = h('button', {
    type: 'button', class: 'ghost small', 'aria-label': 'Mostrar senha',
    onclick: () => {
      input.type = input.type === 'password' ? 'text' : 'password';
      toggle.textContent = input.type === 'password' ? 'Mostrar' : 'Ocultar';
    },
  }, 'Mostrar');
  return { input, el: h('div', { class: 'pw' }, input, toggle) };
}

// Checkbox "Senha de admin" + campo que aparece quando marcado.
// hasAdmin: a lista já tem senha de admin (tela de edição).
function adminSection(hasAdmin = false) {
  const pw = passwordInput({
    maxlength: 128, autocomplete: 'new-password',
    placeholder: hasAdmin ? 'deixe em branco para manter a atual' : 'mín. 4 caracteres',
  });
  const box = h('input', { type: 'checkbox', checked: hasAdmin });
  const body = h('div', { class: 'admin-body', hidden: !hasAdmin },
    pw.el,
    h('span', { class: 'hint' },
      'Com a senha de admin, a senha da lista só permite ver e adicionar nomes. ',
      'Excluir, marcar pago e editar ficam só para quem tem a senha de admin.'));
  box.addEventListener('change', () => {
    body.hidden = !box.checked;
    if (box.checked) pw.input.focus();
  });
  const el = h('div', { class: 'field admin-field' },
    h('label', { class: 'check' }, box, h('span', { class: 'label' }, 'Senha de admin')),
    body);
  return {
    el,
    enabled: () => box.checked,
    password: () => pw.input.value,
  };
}

// ------------------------------------------------------------ tela inicial

function renderHome() {
  document.title = 'Lista do Vôlei';
  const pw = passwordInput({ name: 'password', required: true, minlength: 4, maxlength: 128, placeholder: 'mín. 4 caracteres' });
  const err = h('p', { class: 'error', hidden: true });
  const submit = h('button', { type: 'submit', class: 'primary block' }, 'Criar lista');
  const admin = adminSection(false);

  const form = h('form', {
    class: 'card',
    onsubmit: async (e) => {
      e.preventDefault();
      err.hidden = true;
      submit.disabled = true;
      try {
        const body = { ...readDetails(form), password: pw.input.value };
        if (admin.enabled()) {
          if (!admin.password()) throw new Error('Informe a senha de admin');
          body.adminPassword = admin.password();
        }
        const { id, token } = await api('POST', '/api/lists', body);
        tokens.set(id, token);
        location.href = `/l/${id}`;
      } catch (ex) {
        err.textContent = ex.message;
        err.hidden = false;
        submit.disabled = false;
      }
    },
  },
  h('h2', null, 'Nova lista'),
  ...detailsFields(),
  h('label', { class: 'field' },
    h('span', { class: 'label' }, 'Senha da lista *'),
    pw.el,
    h('span', { class: 'hint' }, 'Quem tiver a senha pode ver e editar. Mande junto com o link no grupo.')),
  admin.el,
  err,
  submit);

  const items = recent.all().slice().sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time));
  const today = todayIso();
  const recentCard = items.length
    ? h('section', { class: 'card' },
      h('h2', null, 'Minhas listas'),
      h('ul', { class: 'recent' }, items.map((r) => {
        const li = h('li', { class: r.date < today ? 'past' : '' },
          h('a', { href: `/l/${r.id}` },
            h('strong', null, r.title || 'Vôlei'),
            h('span', { class: 'muted' }, `${fmtDateShort(r.date)} · ${r.time} · ${r.location}`)),
          h('button', {
            type: 'button', class: 'ghost icon', title: 'Tirar desta lista (não apaga para os outros)',
            'aria-label': 'Tirar de Minhas listas',
            onclick: () => { recent.remove(r.id); li.remove(); },
          }, '×'));
        return li;
      })))
    : null;

  $app.replaceChildren(installCard(), openByLinkCard(), recentCard || '', form);
}

// ------------------------------------------------------------ tela da lista

const view = {
  id: null,
  token: null,
  state: null, // { list, players }
  editingName: false,
  busy: 0,
  pollTimer: null,
  els: {},
};

async function openList(id) {
  view.id = id;
  view.token = tokens.get(id);
  if (!view.token) return renderLock();
  try {
    const state = await api('GET', `/api/lists/${id}`, null, view.token);
    applyState(state, true);
  } catch (e) {
    if (e.status === 401) {
      tokens.clear(id);
      return renderLock();
    }
    if (e.status === 404) return renderNotFound();
    $app.replaceChildren(h('p', { class: 'error center pad' }, e.message));
  }
}

function renderNotFound() {
  recent.remove(view.id);
  $app.replaceChildren(h('section', { class: 'card center' },
    h('h2', null, 'Lista não encontrada'),
    h('p', { class: 'muted' }, 'Confira o link que foi mandado no grupo.'),
    h('a', { class: 'button primary', href: '/' }, 'Criar uma lista')));
}

function renderLock() {
  document.title = 'Lista protegida · Lista do Vôlei';
  const pw = passwordInput({ required: true, autofocus: true, placeholder: 'Senha', autocomplete: 'current-password' });
  const err = h('p', { class: 'error', hidden: true });
  const btn = h('button', { type: 'submit', class: 'primary block' }, 'Entrar');
  $app.replaceChildren(h('form', {
    class: 'card lock',
    onsubmit: async (e) => {
      e.preventDefault();
      err.hidden = true;
      btn.disabled = true;
      try {
        const { token } = await api('POST', `/api/lists/${view.id}/unlock`, { password: pw.input.value });
        tokens.set(view.id, token);
        await openList(view.id);
      } catch (ex) {
        if (ex.status === 404) return renderNotFound();
        err.textContent = ex.message;
        err.hidden = false;
        btn.disabled = false;
        pw.input.select();
      }
    },
  },
  h('div', { class: 'lock-icon', 'aria-hidden': 'true' }, '🔒'),
  h('h2', null, 'Lista protegida'),
  h('p', { class: 'muted' }, 'Digite a senha combinada no grupo.'),
  pw.el, err, btn));
  pw.input.focus();
}

function applyState(state, first) {
  view.state = state;
  recent.save(state.list);
  document.title = `${state.list.title || 'Vôlei'} · ${fmtDateShort(state.list.date)}`;
  if (first || !view.els.root) buildListView();
  renderDetails();
  if (!uiBusy()) {
    renderPlayers();
    renderTeams();
  }
  startPolling();
}

function buildListView() {
  const details = h('section', { class: 'card details' });
  const stats = h('p', { class: 'stats' });
  const players = h('div', { class: 'players-wrap' });
  const teams = h('section', { class: 'card teams', hidden: true });

  const addInput = h('textarea', {
    rows: 1, maxlength: 4000, enterkeyhint: 'done', autocomplete: 'off',
    placeholder: 'Nome (ou cole a lista do WhatsApp)', 'aria-label': 'Adicionar nome',
    oninput: () => autoGrow(addInput),
    onkeydown: (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        addForm.requestSubmit();
      }
    },
  });
  const addForm = h('form', {
    class: 'add',
    onsubmit: async (e) => {
      e.preventDefault();
      const items = parseNames(addInput.value);
      if (!items.length) return addInput.focus();
      addInput.value = '';
      autoGrow(addInput);
      await mutate('POST', `/players`, { players: items });
      if (items.length > 1) toast(`${items.length} nomes adicionados`);
      addInput.focus();
    },
  }, addInput, h('button', { type: 'submit', class: 'primary' }, 'Adicionar'));

  const bar = h('div', { class: 'actionbar' },
    h('button', { type: 'button', class: 'primary', onclick: copyList }, 'Copiar lista'),
    h('button', { type: 'button', class: 'whatsapp', onclick: sendWhatsApp }, 'WhatsApp'));

  const root = h('div', { class: 'listview' },
    details,
    h('section', { class: 'card' }, stats, addForm, players),
    teams,
    bar);
  view.els = { root, details, stats, players, addInput, teams };
  $app.replaceChildren(root);
}

function autoGrow(el) {
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
}

// Sem "access" (servidor antigo) assume acesso total
const canEdit = () => !view.state.access || view.state.access.canEdit;

function renderDetails(editing) {
  const L = view.state.list;
  const el = view.els.details;
  if (editing === 'admin-login') return renderAdminLogin();
  if (editing) {
    const err = h('p', { class: 'error', hidden: true });
    const admin = adminSection(!!(view.state.access && view.state.access.hasAdmin));
    const form = h('form', {
      onsubmit: async (e) => {
        e.preventDefault();
        err.hidden = true;
        try {
          if (admin.enabled() && !view.state.access.hasAdmin && !admin.password()) {
            throw new Error('Informe a senha de admin');
          }
          const body = { ...readDetails(form), admin: { enabled: admin.enabled(), password: admin.password() || undefined } };
          const state = await api('PATCH', `/api/lists/${view.id}`, body, view.token);
          if (state.token) {
            view.token = state.token;
            tokens.set(view.id, state.token);
          }
          delete el.dataset.editing;
          applyState(state);
          toast('Detalhes salvos');
        } catch (ex) {
          if (ex.status === 401) return handleAuthLost();
          err.textContent = ex.message;
          err.hidden = false;
        }
      },
    },
    h('h2', null, 'Editar detalhes'),
    ...detailsFields(L),
    admin.el,
    err,
    h('div', { class: 'row-buttons' },
      h('button', { type: 'button', class: 'ghost', onclick: () => renderDetails(false) }, 'Cancelar'),
      h('button', { type: 'submit', class: 'primary' }, 'Salvar')));
    el.dataset.editing = '1';
    el.replaceChildren(form);
    return;
  }
  if (el.dataset.editing === '1' && editing === undefined) return; // não atrapalhar quem está editando
  delete el.dataset.editing;

  const past = L.date < todayIso();
  const mapUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(L.location)}`;
  const access = view.state.access || {};
  el.replaceChildren(
    h('div', { class: 'title-row' },
      h('h1', null, L.title || 'Vôlei'),
      past && h('span', { class: 'badge' }, 'Já aconteceu'),
      access.hasAdmin && access.role === 'admin' && h('span', { class: 'badge admin' }, 'Admin')),
    h('ul', { class: 'facts' },
      h('li', null, h('span', { class: 'ico', 'aria-hidden': 'true' }, '📍'),
        h('a', { href: mapUrl, target: '_blank', rel: 'noopener noreferrer' }, L.location)),
      h('li', null, h('span', { class: 'ico', 'aria-hidden': 'true' }, '📅'), `${fmtDateLong(L.date)} · ${L.time}`),
      L.total != null && h('li', null, h('span', { class: 'ico', 'aria-hidden': 'true' }, '💰'), moneyLine(L)),
      L.maxPlayers != null && h('li', null, h('span', { class: 'ico', 'aria-hidden': 'true' }, '👥'), `${L.maxPlayers} vagas`)),
    L.notes && h('p', { class: 'notes' }, L.notes),
    canEdit()
      ? h('div', { class: 'row-buttons wrap' },
        h('button', { type: 'button', class: 'ghost small', onclick: () => renderDetails(true) }, 'Editar'),
        h('button', { type: 'button', class: 'ghost small', onclick: copyLink }, 'Copiar link'),
        h('button', { type: 'button', class: 'ghost small', onclick: duplicateNextWeek }, 'Criar próxima semana'))
      : h('div', null,
        h('p', { class: 'member-note' }, 'Você pode ver e adicionar nomes. Excluir e marcar pago é com o admin.'),
        h('div', { class: 'row-buttons wrap' },
          h('button', { type: 'button', class: 'ghost small', onclick: copyLink }, 'Copiar link'),
          h('button', { type: 'button', class: 'ghost small', onclick: () => renderDetails('admin-login') }, 'Entrar como admin'))),
  );
}

function renderAdminLogin() {
  const el = view.els.details;
  const pw = passwordInput({ required: true, placeholder: 'Senha de admin', autocomplete: 'current-password' });
  const err = h('p', { class: 'error', hidden: true });
  const btn = h('button', { type: 'submit', class: 'primary' }, 'Entrar');
  const close = () => {
    delete el.dataset.editing;
    renderDetails(false);
  };
  el.dataset.editing = '1';
  el.replaceChildren(h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      err.hidden = true;
      btn.disabled = true;
      try {
        const r = await api('POST', `/api/lists/${view.id}/unlock`, { password: pw.input.value });
        if (r.role !== 'admin') throw new Error('Essa é a senha da lista, não a de admin');
        view.token = r.token;
        tokens.set(view.id, r.token);
        delete el.dataset.editing;
        await refresh(true);
        toast('Modo admin ativado');
      } catch (ex) {
        err.textContent = ex.message;
        err.hidden = false;
        btn.disabled = false;
        pw.input.select();
      }
    },
  },
  h('h2', null, 'Entrar como admin'),
  pw.el, err,
  h('div', { class: 'row-buttons' },
    h('button', { type: 'button', class: 'ghost', onclick: close }, 'Cancelar'),
    btn)));
  pw.input.focus();
}

// "R$ 300,00 no total · R$ 37,50 por pessoa (8 confirmados)"
function moneyLine(L) {
  const total = `${fmtMoney(L.total)} no total`;
  if (L.perPerson == null) return total;
  return `${total} · ${fmtMoney(L.perPerson)} por pessoa (${L.confirmed} confirmado${L.confirmed === 1 ? '' : 's'})`;
}

function split() {
  const { list, players } = view.state;
  const max = list.maxPlayers;
  return max ? { main: players.slice(0, max), wait: players.slice(max) } : { main: players, wait: [] };
}

function renderPlayers() {
  const { list, players } = view.state;
  const { main, wait } = split();
  const paid = players.filter((p) => p.paid).length;

  const parts = [];
  parts.push(h('strong', null, list.maxPlayers ? `${main.length}/${list.maxPlayers} confirmados` : `${main.length} confirmados`));
  if (wait.length) parts.push(` · ${wait.length} na espera`);
  if (players.length) parts.push(` · ${paid} pago${paid === 1 ? '' : 's'}`);
  if (list.total != null && list.perPerson != null) {
    const received = Math.min(list.total, list.perPerson * main.filter((p) => p.paid).length);
    parts.push(h('br'), h('span', { class: 'muted' }, `${fmtMoney(received)} recebidos de ${fmtMoney(list.total)}`));
  }
  view.els.stats.replaceChildren(...parts);

  const editable = canEdit();
  const teamsOn = !!list.teamCount;
  const row = (p, n, inWait) => {
    const li = h('li', { class: `player${p.paid ? ' paid' : ''}` });
    const showTeam = teamsOn && !inWait;
    if (!editable) {
      // participante: só vê; o "pago" aparece mas não dá para mudar
      li.append(
        h('span', { class: 'num' }, `${n}.`),
        h('span', { class: 'name readonly' }, p.name),
        showTeam && p.team ? teamDot(p.team) : '',
        p.paid ? h('span', { class: 'pay readonly' }, h('span', { class: 'paycheck static', 'aria-hidden': 'true' }), h('span', { class: 'paylabel' }, 'Pago')) : '',
      );
      return li;
    }
    const nameBtn = h('button', {
      type: 'button', class: 'name', title: 'Tocar para editar',
      onclick: () => editName(li, p),
    }, p.name);
    const check = h('input', {
      type: 'checkbox', class: 'paycheck', checked: p.paid, 'aria-label': `${p.name} pagou`,
      onchange: () => togglePaid(p, check.checked),
    });
    li.append(
      h('span', { class: 'num' }, `${n}.`),
      nameBtn,
      showTeam ? teamSelect(p, list.teamCount) : '',
      h('label', { class: 'pay', title: 'Pago' }, check, h('span', { class: 'paylabel' }, p.paid ? 'Pago' : 'Pagar')),
      h('button', { type: 'button', class: 'ghost icon del', 'aria-label': `Remover ${p.name}`, onclick: () => removePlayer(p) }, '×'),
    );
    return li;
  };

  const blocks = [];
  if (!players.length) {
    blocks.push(h('p', { class: 'muted center empty' }, 'Ninguém na lista ainda. Adicione o primeiro nome acima.'));
  } else {
    blocks.push(h('ol', { class: 'players' }, main.map((p, i) => row(p, i + 1, false))));
    if (wait.length) {
      blocks.push(h('h3', { class: 'wait-title' }, 'Lista de espera'));
      blocks.push(h('ol', { class: 'players' }, wait.map((p, i) => row(p, i + 1, true))));
    }
  }
  view.els.players.replaceChildren(...blocks);
}

// ------------------------------------------------------------ times

const TEAMS = [
  { name: 'Azul', emoji: '🔵' },
  { name: 'Vermelho', emoji: '🔴' },
  { name: 'Verde', emoji: '🟢' },
  { name: 'Amarelo', emoji: '🟡' },
  { name: 'Roxo', emoji: '🟣' },
  { name: 'Laranja', emoji: '🟠' },
  { name: 'Preto', emoji: '⚫' },
  { name: 'Branco', emoji: '⚪' },
];
const teamName = (t) => TEAMS[t - 1].name;

// Não redesenhar a lista enquanto alguém edita um nome ou está com o seletor de time aberto
function uiBusy() {
  const a = document.activeElement;
  return view.editingName || !!(a && a.classList && a.classList.contains('team-select'));
}

function teamDot(team) {
  return h('span', { class: `team-dot t${team}`, title: `Time ${teamName(team)}`, 'aria-label': `Time ${teamName(team)}` });
}

// Bolinha colorida ao lado do nome; tocar abre a escolha do time
function teamSelect(p, count) {
  const sel = h('select', {
    class: `team-select t${p.team || 0}`,
    'aria-label': `Time de ${p.name}`,
    title: p.team ? `Time ${teamName(p.team)}` : 'Sem time',
  },
  h('option', { value: '' }, 'Sem time'),
  ...Array.from({ length: count }, (_, i) => h('option', { value: String(i + 1) }, `${TEAMS[i].emoji} ${TEAMS[i].name}`)));
  sel.value = p.team ? String(p.team) : '';
  sel.addEventListener('change', async () => {
    sel.blur();
    const team = sel.value ? Number(sel.value) : null;
    p.team = team; // otimista
    renderPlayers();
    renderTeams();
    await mutate('PATCH', `/players/${p.id}`, { team });
  });
  return sel;
}

function countSelect(value, onChange) {
  const sel = h('select', { class: 'count-select', 'aria-label': 'Quantidade de times' },
    ...Array.from({ length: TEAMS.length - 1 }, (_, i) => h('option', { value: String(i + 2) }, `${i + 2} times`)));
  sel.value = String(value);
  sel.addEventListener('change', () => {
    sel.blur();
    onChange(Number(sel.value));
  });
  return sel;
}

function renderTeams() {
  const el = view.els.teams;
  const { list } = view.state;
  const { main, wait } = split();
  const editable = canEdit();

  if (!list.teamCount) {
    // times desligados: só o admin vê o card, para ligar
    el.hidden = !editable || !main.length;
    if (el.hidden) return;
    const count = countSelect(2, () => {});
    el.replaceChildren(
      h('h2', null, 'Times'),
      h('p', { class: 'muted' }, 'Divida os confirmados em times. Você escolhe quem vai em cada um, e quem sobrar é sorteado.'),
      h('div', { class: 'teams-start' },
        count,
        h('button', { type: 'button', class: 'primary', onclick: () => mutate('PUT', '/teams', { count: Number(count.value) }) }, 'Montar times')),
    );
    return;
  }

  el.hidden = false;
  const n = list.teamCount;
  const groups = Array.from({ length: n }, () => []);
  const free = [];
  for (const p of main) {
    if (p.team >= 1 && p.team <= n) groups[p.team - 1].push(p);
    else free.push(p);
  }

  const box = (title, members, cls) => h('div', { class: `team-box ${cls}` },
    h('div', { class: 'team-head' }, title, h('span', { class: 'team-count' }, String(members.length))),
    members.length
      ? h('ul', null, members.map((p) => h('li', null, p.name)))
      : h('p', { class: 'muted team-empty' }, 'ninguém'));

  const header = h('div', { class: 'teams-header' },
    h('h2', null, 'Times'),
    editable && countSelect(n, (c) => mutate('PUT', '/teams', { count: c })));

  const actions = [];
  if (editable) {
    actions.push(h('button', {
      type: 'button', class: 'primary', disabled: !free.length,
      onclick: () => mutate('POST', '/teams/shuffle', {}),
    }, free.length ? `Sortear quem está sem time (${free.length})` : 'Todos já estão em um time'));
    actions.push(confirmButton('Sortear todos de novo', 'Toque de novo para sortear todos', () => mutate('POST', '/teams/shuffle', { all: true })));
  }
  actions.push(h('button', { type: 'button', class: 'ghost', onclick: copyTeams }, 'Copiar times'));
  if (editable) {
    actions.push(confirmButton('Desfazer times', 'Toque de novo para desfazer', () => mutate('PUT', '/teams', { count: null }), 'ghost small'));
  }

  el.replaceChildren(
    header,
    h('div', { class: 'team-grid' },
      groups.map((members, i) => box(h('span', null, teamDot(i + 1), teamName(i + 1)), members, `t${i + 1}`)),
      free.length ? box(h('span', null, 'Sem time'), free, 'free') : ''),
    editable ? h('p', { class: 'hint' }, 'Para escolher o time de alguém, toque na bolinha ao lado do nome na lista.') : '',
    wait.length ? h('p', { class: 'hint' }, 'A lista de espera não entra nos times.') : '',
    h('div', { class: 'team-actions' }, actions),
  );
}

// Botão que pede um segundo toque para ações que não têm desfazer
function confirmButton(label, confirmLabel, run, cls = 'ghost') {
  let armed = false;
  let timer;
  const btn = h('button', {
    type: 'button', class: cls,
    onclick: () => {
      if (!armed) {
        armed = true;
        btn.textContent = confirmLabel;
        btn.classList.add('armed');
        timer = setTimeout(() => { armed = false; btn.textContent = label; btn.classList.remove('armed'); }, 3000);
        return;
      }
      clearTimeout(timer);
      run();
    },
  }, label);
  return btn;
}

function teamsText() {
  const { list } = view.state;
  const { main } = split();
  const lines = [`🏐 *Times · ${list.title || 'Vôlei'}*`, `📅 ${fmtDateLong(list.date)} · ⏰ ${list.time}`];
  for (let t = 1; t <= list.teamCount; t++) {
    const members = main.filter((p) => p.team === t);
    lines.push('', `${TEAMS[t - 1].emoji} *${TEAMS[t - 1].name}* (${members.length})`);
    members.forEach((p) => lines.push(p.name));
  }
  const free = main.filter((p) => !(p.team >= 1 && p.team <= list.teamCount));
  if (free.length) {
    lines.push('', `➖ *Sem time* (${free.length})`);
    free.forEach((p) => lines.push(p.name));
  }
  return lines.join('\n');
}

async function copyTeams() {
  toast((await copyText(teamsText())) ? 'Times copiados! É só colar no grupo.' : 'Não deu para copiar');
}

function editName(li, p) {
  view.editingName = true;
  const input = h('input', { class: 'name-input', value: p.name, maxlength: 60, 'aria-label': 'Nome' });
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    view.editingName = false;
    const name = input.value.trim().replace(/\s+/g, ' ');
    if (save && name && name !== p.name) {
      await mutate('PATCH', `/players/${p.id}`, { name });
    } else {
      renderPlayers();
    }
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
  li.querySelector('.name').replaceWith(input);
  input.focus();
  input.select();
}

async function togglePaid(p, paid) {
  p.paid = paid; // otimista
  renderPlayers();
  await mutate('PATCH', `/players/${p.id}`, { paid });
}

async function removePlayer(p) {
  const ok = await mutate('DELETE', `/players/${p.id}`);
  if (ok) {
    toast(`${p.name} saiu da lista`, {
      label: 'Desfazer',
      run: () => mutate('POST', '/players', { players: [{ name: p.name, paid: p.paid }], position: p.position }),
    });
  }
}

async function mutate(method, suffix, body) {
  view.busy++;
  try {
    const state = await api(method, `/api/lists/${view.id}${suffix}`, body, view.token);
    applyState(state);
    return true;
  } catch (e) {
    if (e.status === 401) {
      handleAuthLost();
      return false;
    }
    toast(e.message);
    refresh(true);
    return false;
  } finally {
    view.busy--;
  }
}

function handleAuthLost() {
  tokens.clear(view.id);
  stopPolling();
  view.els = {};
  renderLock();
}

// Atualização automática: busca mudanças de outras pessoas a cada 5s com a aba visível.
async function refresh(force) {
  if (!view.state || view.busy) return;
  const since = force ? '' : `?since=${view.state.list.version}`;
  try {
    const state = await api('GET', `/api/lists/${view.id}${since}`, null, view.token);
    if (!state.unchanged && !view.busy) applyState(state);
  } catch (e) {
    if (e.status === 401) handleAuthLost();
    if (e.status === 404) { stopPolling(); renderNotFound(); }
  }
}
function startPolling() {
  if (view.pollTimer) return;
  view.pollTimer = setInterval(() => {
    if (document.visibilityState === 'visible') refresh();
  }, 5000);
}
function stopPolling() {
  clearInterval(view.pollTimer);
  view.pollTimer = null;
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refresh();
});

// ------------------------------------------------------------ exportar

function exportText() {
  const { list } = view.state;
  const { main, wait } = split();
  const lines = [];
  lines.push(`🏐 *${list.title || 'Vôlei'}*`);
  lines.push(`📍 ${list.location}`);
  lines.push(`📅 ${fmtDateLong(list.date)} · ⏰ ${list.time}`);
  if (list.total != null) lines.push(`💰 ${moneyLine(list)}`);
  if (list.notes) lines.push('', list.notes);
  lines.push('');
  lines.push(list.maxPlayers ? `*Confirmados (${main.length}/${list.maxPlayers})*` : `*Confirmados (${main.length})*`);
  main.forEach((p, i) => lines.push(`${i + 1}. ${p.name}${p.paid ? ' ✅' : ''}`));
  if (list.maxPlayers) {
    for (let i = main.length; i < Math.min(list.maxPlayers, 40); i++) lines.push(`${i + 1}. `);
  } else if (!main.length) {
    lines.push('_ninguém ainda_');
  }
  if (wait.length) {
    lines.push('', '*Lista de espera*');
    wait.forEach((p, i) => lines.push(`${i + 1}. ${p.name}${p.paid ? ' ✅' : ''}`));
  }
  if (view.state.players.some((p) => p.paid)) lines.push('', '✅ = pago');
  lines.push('', `📝 ${listUrl(list.id)}`);
  return lines.join('\n');
}

async function copyList() {
  toast((await copyText(exportText())) ? 'Lista copiada! É só colar no grupo.' : 'Não deu para copiar');
}

// Não usar wa.me: o redirecionamento dele corrompe emojis (viram �).
// Celular: abre o app direto. Computador: api.whatsapp.com (sem o redirecionamento do wa.me).
function sendWhatsApp() {
  const text = encodeURIComponent(exportText());
  const mobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); // iPad em modo desktop
  if (!mobile) {
    window.open(`https://api.whatsapp.com/send?text=${text}`, '_blank', 'noopener');
    return;
  }
  const t = setTimeout(() => {
    if (document.visibilityState === 'visible') toast('Não abriu o WhatsApp? Use “Copiar lista” e cole no grupo.');
  }, 2000);
  document.addEventListener('visibilitychange', () => clearTimeout(t), { once: true });
  location.href = `whatsapp://send?text=${text}`;
}

async function copyLink() {
  toast((await copyText(listUrl(view.id))) ? 'Link copiado' : 'Não deu para copiar');
}

async function duplicateNextWeek() {
  try {
    const { id, token } = await api('POST', `/api/lists/${view.id}/duplicate`, {}, view.token);
    tokens.set(id, token);
    location.href = `/l/${id}`;
  } catch (e) {
    if (e.status === 401) return handleAuthLost();
    toast(e.message);
  }
}

// ------------------------------------------------------------ início

// ------------------------------------------------------------ PWA: instalar e funcionar offline

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}

let installPrompt = null; // Android / Chrome / Edge: o navegador oferece instalar
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  if (!view.id) renderHome();
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  store.set('volei:install-dismissed', true);
  if (!view.id) renderHome();
});

const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iPhone|iPad|iPod/i.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

// No app instalado, links do WhatsApp abrem no navegador (e no iPhone o app não vê o que o Safari salvou).
// Este campo deixa abrir uma lista colando o link.
function openByLinkCard() {
  if (!isStandalone()) return '';
  const input = h('input', { type: 'text', inputmode: 'url', autocomplete: 'off', placeholder: 'Cole o link (ou a mensagem) da lista', 'aria-label': 'Link da lista' });
  const err = h('p', { class: 'error', hidden: true });
  return h('form', {
    class: 'card open-link',
    onsubmit: (e) => {
      e.preventDefault();
      const match = input.value.match(/\/l\/([A-Za-z0-9]{10})\b/) || input.value.trim().match(/^([A-Za-z0-9]{10})$/);
      if (!match) {
        err.textContent = 'Não parece um link de lista. Ele termina com /l/ e 10 letras e números.';
        err.hidden = false;
        return;
      }
      location.href = `/l/${match[1]}`;
    },
  },
  h('h2', null, 'Abrir uma lista'),
  h('div', { class: 'add' }, input, h('button', { type: 'submit', class: 'primary' }, 'Abrir')),
  err);
}

function installCard() {
  if (isStandalone() || store.get('volei:install-dismissed', false)) return '';
  let body;
  if (installPrompt) {
    body = h('button', {
      type: 'button', class: 'primary',
      onclick: async () => {
        const p = installPrompt;
        installPrompt = null;
        p.prompt();
        await p.userChoice.catch(() => null);
        renderHome();
      },
    }, 'Instalar');
  } else if (isIOS()) {
    body = h('p', { class: 'install-steps' },
      'No Safari, toque em ', h('strong', null, 'Compartilhar'), ' (o quadrado com a seta) e depois em ',
      h('strong', null, 'Adicionar à Tela de Início'), '.');
  } else {
    return ''; // navegador sem instalação disponível agora
  }
  const card = h('section', { class: 'card install' },
    h('img', { src: '/icon-192.png', alt: '', width: 44, height: 44 }),
    h('div', { class: 'install-text' },
      h('strong', null, 'Instale o app no celular'),
      h('span', { class: 'muted' }, 'Abre direto da tela inicial, em tela cheia, e mostra a última lista mesmo sem internet.'),
      body),
    h('button', {
      type: 'button', class: 'ghost icon', 'aria-label': 'Fechar',
      onclick: () => { store.set('volei:install-dismissed', true); card.remove(); },
    }, '×'));
  return card;
}

const m = location.pathname.match(/^\/l\/([A-Za-z0-9]{10})\/?$/);
if (m) openList(m[1]);
else renderHome();
