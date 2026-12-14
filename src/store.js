'use strict';

/**
 * store.js - sessions ("seasons") survive restarts.
 * { logChannelId, guiLog: { channelId, enabled, seasons: {name: bool} },
 *   sessions: { [name]: { channelId, server: {address,port}|null, online: bool, account, guiMemory } } }
 * Lives in .auth_cache/ next to the Microsoft tokens (put that folder on a persistent disk).
 */

const fs = require('fs');
const path = require('path');

const ROOT = process.env.AUTH_DIR || path.join(process.cwd(), '.auth_cache');
const FILE = path.join(ROOT, 'sessions.json');

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return { logChannelId: raw.logChannelId || null, guiLog: raw.guiLog || { channelId: null, enabled: true, seasons: {} }, sessions: raw.sessions || {} };
  } catch {
    return { logChannelId: null, guiLog: { channelId: null, enabled: true, seasons: {} }, sessions: {} };
  }
}

function save(data) {
  try {
    fs.mkdirSync(ROOT, { recursive: true });
    const tmp = `${FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, FILE);            // atomic: a crash mid-write can't corrupt the file
  } catch (e) {
    console.warn(`[Store] could not save ${FILE}: ${e.message}`);
  }
}

const sessionForChannel = (data, channelId) =>
  Object.keys(data.sessions).find((n) => data.sessions[n].channelId === channelId) || null;

module.exports = { ROOT, load, save, sessionForChannel };
