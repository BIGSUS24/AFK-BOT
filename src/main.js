'use strict';

require('dotenv').config();
const { startDiscord } = require('./discord');
const keepalive = require('./keepalive');

if (!process.env.DISCORD_TOKEN) {
  console.error('DISCORD_TOKEN is missing - copy .env.example to .env and fill it in.');
  process.exit(1);
}

// One bad packet / socket must never take every session down.
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e && e.stack || e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e && e.stack || e));

keepalive.start();
startDiscord().catch((e) => { console.error('Discord failed to start:', e.message); process.exit(1); });
