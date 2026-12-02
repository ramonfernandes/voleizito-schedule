# 🏐 Lista do Vôlei

App web (funciona como app no celular) para organizar as listas dos grupos de vôlei do WhatsApp.

- **Cada lista tem sua própria URL fixa** (`/l/AbC12xYz9q`). Nova lista = nova URL.
- **Senha por lista.** Sem a senha, o servidor não devolve nada: nem local, nem nomes.
- **Sem dono.** Quem tem a senha pode adicionar, remover, renomear e marcar pagamento.
- **Senha de admin (opcional).** Marcando a caixa “Senha de admin”, a senha da lista passa a permitir só **ver e adicionar nomes**. Excluir, marcar/desmarcar pago, renomear, editar o jogo e criar a próxima semana ficam só para quem entra com a senha de admin. A tela de senha tem um campo só: a senha digitada decide o nível. Dá para ligar, trocar ou desligar depois em **Editar**.
- **Pago ✅** com um toque em cada nome.
- **Valor total dividido pelos confirmados**: R$ 300 de quadra com 8 confirmados dá R$ 37,50 por pessoa. Quem está na lista de espera não entra na conta. O valor é arredondado para cima no centavo.
- **Exportar para o WhatsApp**: “Copiar lista” (área de transferência) ou “WhatsApp” (abre o app com o texto pronto).
- Toda lista tem **local, data e horário** obrigatórios; título, valor total, vagas e observações (ex.: chave Pix) são opcionais.

- **Times**: escolha de 2 a 8 times (Azul, Vermelho, Verde…). Cada pessoa pode ser colocada num time tocando na bolinha ao lado do nome, e quem ficar sem time é sorteado mantendo os times equilibrados (diferença de no máximo 1 pessoa). Só os confirmados entram nos times; a lista de espera fica de fora. “Copiar times” gera o texto para o WhatsApp.

Extras:
- **Vagas + lista de espera**: com limite de vagas, quem passar dele vai para a espera automaticamente.
- **Colar a lista do WhatsApp**: cole no campo de nome um bloco como `1. João ✅ / 2. Maria`, e cada linha vira um nome (o ✅ já marca como pago).
- **Criar próxima semana**: duplica a lista (mesmo local, horário, valor e senha) para 7 dias depois, com URL nova e vazia.
- **Desfazer** ao remover alguém.
- **Atualização automática** a cada 5 s: mudanças de outras pessoas aparecem sozinhas.
- **Minhas listas** na tela inicial (fica salvo no próprio celular).
- Modo escuro.

## App no celular (PWA)

O site é um PWA: dá para instalar na tela inicial e ele abre em tela cheia, como um app.

- **Android (Chrome):** a tela inicial do app mostra o botão **Instalar**. Também dá pelo menu ⋮ → *Instalar app*.
- **iPhone (Safari):** a tela inicial mostra o passo a passo: *Compartilhar* → *Adicionar à Tela de Início*.
- **Sem internet:** o app abre e mostra a última versão de cada lista já aberta, com um aviso amarelo. Alterações precisam de internet.
- **No app instalado** aparece o campo *Abrir uma lista*: cole o link (ou a mensagem inteira do WhatsApp) para abrir a lista dentro do app.

Limitação do iPhone: o app instalado não compartilha dados com o Safari. As listas e senhas salvas no Safari não aparecem no app; abra a lista pelo link uma vez dentro do app e ela passa a ficar salva lá também.

Arquivos: `public/manifest.webmanifest` (nome, cores, ícones), `public/sw.js` (service worker, cache “rede primeiro”), ícones `icon-*.png`, `icon-maskable-*.png` (Android) e `apple-touch-icon.png` (iPhone, sem transparência).

## Rodar localmente

Requer **Node.js 22.5+**. Não tem `npm install`: localmente usa o SQLite que já vem no Node (arquivo em `./data`).

```bash
npm start            # http://localhost:3000
npm test             # testes: SQLite local, Turso (simulado) e roteamento da Vercel
```

## Colocar no ar: Vercel + Turso (gratuito)

A Vercel roda o app como funções serverless, sem disco permanente. Por isso o banco fica no **Turso**, que é SQLite na nuvem com plano gratuito. O app conversa com ele por HTTP, sem nenhuma biblioteca extra. As tabelas são criadas sozinhas no primeiro acesso.

### 1. Banco no Turso

1. Crie uma conta em <https://turso.tech> (dá para entrar com o GitHub).
2. Crie um banco chamado `lista-volei`, na região mais próxima do Brasil que aparecer.
3. Anote a **URL** do banco (`libsql://lista-volei-SEUUSUARIO.turso.io`).
4. Gere um **token** para esse banco (botão “Create Token” no painel, ou `turso db tokens create lista-volei` na CLI).

### 2. App na Vercel

1. Suba esta pasta para um repositório no GitHub.
2. Na Vercel: **Add New → Project** → importe o repositório. Framework: **Other**. Não precisa mexer em build: o `vercel.json` já configura tudo.
3. Em **Environment Variables**, adicione:

   | Nome | Valor |
   |---|---|
   | `TURSO_DATABASE_URL` | a URL do passo 1.3 |
   | `TURSO_AUTH_TOKEN` | o token do passo 1.4 |
   | `SECRET` | um texto aleatório longo (ex.: saída de `openssl rand -hex 32`). Opcional: sem ele, o app gera um e guarda no banco |

4. **Deploy.** Para conferir, abra `https://SEU-APP.vercel.app/api/health`. Ele deve responder `{"ok":true,"db":"turso"}`.

Dica: em **Settings → Functions → Function Region** da Vercel, escolha a região mais próxima do banco no Turso. Assim cada clique fica mais rápido.

> O plano gratuito (Hobby) da Vercel é para uso pessoal e não comercial, o que serve para organizar o vôlei com os amigos.

## Alternativa: Docker (servidor próprio)

Sem `TURSO_DATABASE_URL`, o app usa um arquivo SQLite local. Funciona em qualquer lugar que rode Docker com disco persistente (VPS, Fly.io, Railway…):

```bash
docker build -t lista-volei .
docker run -d -p 3000:3000 -v volei-data:/data --name lista-volei lista-volei
```

Use HTTPS: o botão de copiar usa a área de transferência do navegador, que exige HTTPS.

### Variáveis de ambiente

| Variável | Padrão | Para quê |
|---|---|---|
| `TURSO_DATABASE_URL` | — | Se definida, usa o Turso em vez do arquivo local |
| `TURSO_AUTH_TOKEN` | — | Token do banco no Turso |
| `SECRET` | gerado e salvo no banco | Chave que assina os tokens de acesso. Se mudar, todo mundo precisa digitar a senha de novo |
| `PORT` | `3000` | Porta HTTP (modo local/Docker) |
| `DATA_DIR` | `./data` | Pasta do `volei.db` (modo local/Docker) |
| `TRUST_PROXY` | `0` (`1` no Docker; automático na Vercel) | Usa o IP real do visitante para o limite de tentativas de senha |

## Como funciona a segurança

- A senha é guardada com **scrypt** (hash + salt). Nem quem tem acesso ao banco vê a senha.
- Ao acertar a senha, o navegador recebe um **token** (HMAC da lista) e não precisa digitar de novo naquele aparelho.
- **10 tentativas erradas a cada 10 minutos** por IP e por lista (contadas no banco, então valem também na Vercel).
- O ID da URL é aleatório (10 caracteres, ~58 bits): não dá para adivinhar listas.
- As páginas saem com `noindex` (não aparecem no Google) e CSP restrita.

Isso protege contra quem só tem o link. Quem tem a senha pode tudo, como você pediu. Então, se alguém sair do grupo, crie a lista da semana seguinte com uma senha nova (pela tela inicial em vez de “Criar próxima semana”).

## Banco de dados

```
games                                  players
─────────────────────────────          ─────────────────────────────
id           TEXT PK  (vai na URL)     id         INTEGER PK
title        TEXT                      game_id    TEXT → games.id
location     TEXT     (endereço)       name       TEXT
date         TEXT     AAAA-MM-DD       paid       INTEGER 0/1
time         TEXT     HH:MM            position   INTEGER (ordem na lista)
                                       team       INTEGER 1..team_count ou NULL
total_cents  INTEGER  valor total      created_at INTEGER
max_players  INTEGER  vagas
notes        TEXT
pass_salt    TEXT  ┐ senha (scrypt,
pass_hash    TEXT  ┘ só o hash)
admin_salt   TEXT  ┐ senha de admin
admin_hash   TEXT  ┘ (opcional)
team_count   INTEGER  nº de times (NULL = desligado)
version      INTEGER  sobe a cada mudança (triggers)
created_at, updated_at
```

O valor por pessoa não é guardado: é `total / confirmados`, calculado a cada leitura, e os confirmados são `min(jogadores, vagas)`. Duas tabelas auxiliares: `rate` (tentativas de senha) e `meta` (chave dos tokens, quando `SECRET` não é definido).

## API

Todas as rotas de lista exigem o cabeçalho `X-List-Token` (exceto criar e `unlock`). Com senha de admin, o token de participante só pode `GET` e `POST /players` (sempre como não pago); o resto responde 403. Toda resposta de lista traz `access: {role, canEdit, hasAdmin}`.

| Método | Rota | Corpo |
|---|---|---|
| POST | `/api/lists` | `{title?, location, date: "AAAA-MM-DD", time: "HH:MM", total?, maxPlayers?, notes?, password, adminPassword?}` → `{id, token}` |
| POST | `/api/lists/:id/unlock` | `{password}` → `{token, role}` (`admin` ou `member`) |
| GET | `/api/lists/:id[?since=versão]` | → `{list, players}` ou `{unchanged: true}`. `list` traz `total`, `confirmed` e `perPerson` já calculado |
| PATCH | `/api/lists/:id` | mesmos campos da criação + `admin?: {enabled, password?}`. Se a senha de admin mudar, a resposta traz `token` novo |
| POST | `/api/lists/:id/players` | `{players: [{name, paid?}], position?}` |
| PATCH | `/api/lists/:id/players/:pid` | `{name?, paid?, team?}` (`team`: 1..`teamCount` ou `null`) |
| DELETE | `/api/lists/:id/players/:pid` | — |
| PUT | `/api/lists/:id/teams` | `{count: 2..8 \| null}`. `null` desliga os times. Diminuir devolve para “sem time” quem estava nos times removidos |
| POST | `/api/lists/:id/teams/shuffle` | `{all?}`: sorteia quem está sem time (ou todos, com `all: true`), equilibrando os times |
| POST | `/api/lists/:id/duplicate` | `{date?}` (padrão: +7 dias) → `{id, token}` |

## Estrutura

```
lib/app.js          API (compartilhada entre servidor local e Vercel)
lib/db.js           banco: SQLite local ou Turso via HTTP
api/handler.js      função da Vercel
vercel.json         rotas e cabeçalhos da Vercel
server.js           servidor local / Docker
public/index.html   casca da página
public/app.js       app (JS puro)
public/style.css    estilos (mobile primeiro, modo escuro)
public/sw.js        service worker (offline)
test/               testes (node --test) + simulador do Turso
Dockerfile
```
