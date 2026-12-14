'use strict';

/**
 * auth_cache_sync.js - Microsoft login ko env var me save/restore karta hai
 * (free hosts jaha persistent disk nahi hoti, jaise Render Free).
 *
 *  1. Season ka pehla login hone ke baad log channel me file aati hai (aur console me line):
 *       MC_AUTH_CACHE_B64_<SEASON>=<blob>
 *  2. Wo value host ke env var me wahi naam se daal do.
 *  3. Agli boot pe restoreFromEnv() blob wapas .auth_cache/<season>/ me likh deta hai, login nahi maangta.
 *
 * NOTE: blob = tera Microsoft login token. Password ki tarah treat karo, kisi ko share mat karo.
 */

const fs = require('fs');
const path = require('path');
const { ROOT } = require('./store');

const dirOf = (name) => path.join(ROOT, name);
const envVarName = (name) => `MC_AUTH_CACHE_B64_${String(name).toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;

function walk(dir, base = dir, out = {}) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, base, out);
    else out[path.relative(base, full)] = fs.readFileSync(full, 'utf8');
  }
  return out;
}

/** Boot pe, connect se PEHLE. Disk pe already tokens hon (persistent disk) to unhe overwrite nahi karta. */
function restoreFromEnv(name, log = console.log) {
  const envVar = envVarName(name);
  const b64 = process.env[envVar];
  if (!b64) return false;
  try {
    if (Object.keys(walk(dirOf(name))).length) { log(`[AuthCacheSync:${name}] disk pe login pehle se hai - ${envVar} skip`); return false; }
    const files = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dirOf(name), rel);
      if (!path.resolve(full).startsWith(path.resolve(dirOf(name)) + path.sep)) continue;   // path traversal guard
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    log(`[AuthCacheSync:${name}] ${Object.keys(files).length} file(s) ${envVar} se restore hui - login skip (token valid ho to)`);
    return true;
  } catch (e) {
    log(`[AuthCacheSync:${name}] ${envVar} restore fail: ${e.message}`);
    return false;
  }
}

/** Spawn ke baad: { envVar, value } ya null. */
function dumpToEnvValue(name) {
  const files = walk(dirOf(name));
  if (!Object.keys(files).length) return null;
  const envVar = envVarName(name);
  return { envVar, value: Buffer.from(JSON.stringify(files), 'utf8').toString('base64') };
}

module.exports = { restoreFromEnv, dumpToEnvValue, envVarName };
