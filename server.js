'use strict';
// Servidor local / Docker. Na Vercel quem atende é api/handler.js.
const http = require('node:http');
const { createApp } = require('./lib/app');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

const { handler, db } = createApp();
const server = http.createServer(handler);

if (require.main === module) {
  server.listen(PORT, HOST, () => console.log(`Lista do Vôlei em http://localhost:${PORT} (banco: ${db.kind})`));
  const shutdown = () => server.close(() => { db.close(); process.exit(0); });
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

module.exports = { server };
