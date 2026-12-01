'use strict';
// Função da Vercel: recebe todas as rotas /api/* (ver rewrites em vercel.json).
const { createApp } = require('../lib/app');

const { handler } = createApp();

module.exports = (req, res) => handler(req, res);
