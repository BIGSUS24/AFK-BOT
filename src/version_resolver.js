'use strict';

/**
 * protocol/version_resolver.js — "join without typing a version" support.
 *
 * Why this exists
 * ---------------
 * The old auto-detect pinged the server ONCE with bedrock-protocol's default
 * 1s timeout, used pong.version verbatim, and silently fell back to a
 * hardcoded version when the ping failed. That broke in three common cases:
 *   1. Slow/lossy link (Render, phone hotspot) → single 1s ping times out →
 *      wrong fallback version → login fails.
 *   2. Server runs a build the installed bedrock-protocol has no entry for
 *      (e.g. 1.26.62 while the library lists 1.26.60) → "Unsupported version"
 *      thrown before any packet is sent.
 *   3. Server's pong lies/lags (proxies, multi-version servers) → no way to
 *      recover without typing `version:` by hand.
 *
 * What it does now
 * ----------------
 *   • pingServer()      — several attempts, longer timeout, never throws.
 *   • mapToSupported()  — pong (protocol number first, then version string) →
 *                         closest version bedrock-protocol can actually speak.
 *   • VersionCache      — remembers the version that really worked per
 *                         host:port (survives restarts via .auth_cache/), used
 *                         whenever the live ping fails.
 *   • buildCandidates() — ordered fallback list so the client can retry with a
 *                         neighbouring version if the server says "outdated".
 *
 * Pure functions take the supported-version table as an argument so they are
 * unit-testable without the network.
 */

const fs = require('fs');
const path = require('path');

// ── Supported-version table ──────────────────────────────────────────────────

/** { '1.26.60': 2225, ... } — exactly what bedrock-protocol will accept. */
function getSupportedMap() {
  try {
    return { ...require('bedrock-protocol/src/options').Versions };
  } catch { /* fall through */ }
  try {
    const mcData = require('minecraft-data');
    return Object.fromEntries(
      mcData.versions.bedrock
        .filter((e) => e.releaseType === 'release')
        .map((e) => [e.minecraftVersion, e.version]),
    );
  } catch {
    return {};
  }
}

// ── Version math ─────────────────────────────────────────────────────────────

function parseVersion(v) {
  const m = String(v ?? '').match(/\d+(?:\.\d+)+/);
  if (!m) return null;
  return m[0].split('.').map((p) => Number.parseInt(p, 10) || 0);
}

function compareVersions(a, b) {
  const pa = parseVersion(a) || [];
  const pb = parseVersion(b) || [];
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** Supported versions, newest first. */
function sortedSupported(map) {
  return Object.keys(map).sort((a, b) => compareVersions(b, a));
}

// ── Mapping a server's advertised version onto what we can speak ─────────────

/**
 * @param {Record<string, number>} map  supported version → protocol id
 * @param {{version?: string, protocol?: number|string}} adv  from the pong
 * @returns {{version: string|null, how: string, libraryOutdated: boolean}}
 *   how: 'protocol' | 'exact' | 'nearest-protocol' | 'nearest-version' |
 *        'oldest-supported' | 'newest-supported' | 'none'
 */
function mapToSupported(map, adv = {}) {
  const versions = sortedSupported(map);
  if (!versions.length) return { version: null, how: 'none', libraryOutdated: false };

  const newest = versions[0];
  const oldest = versions[versions.length - 1];
  const protocol = Number.parseInt(adv.protocol, 10);
  const advVersion = parseVersion(adv.version) ? String(adv.version).match(/\d+(?:\.\d+)+/)[0] : null;

  // 1) Protocol number is the authoritative signal — it's what the server
  //    actually checks during login. Several versions can share one protocol
  //    (1.20.10 / 1.20.15 → 594); prefer the one the pong named.
  if (Number.isFinite(protocol) && protocol > 0) {
    const same = versions.filter((v) => map[v] === protocol);
    if (same.length) {
      const named = advVersion && same.includes(advVersion) ? advVersion : same[0];
      return { version: named, how: 'protocol', libraryOutdated: false };
    }
    const maxProto = Math.max(...Object.values(map));
    const minProto = Math.min(...Object.values(map));
    if (protocol > maxProto) {
      return { version: newest, how: 'newest-supported', libraryOutdated: true };
    }
    if (protocol < minProto) {
      return { version: oldest, how: 'oldest-supported', libraryOutdated: false };
    }
    const lower = versions.filter((v) => map[v] <= protocol);
    return { version: lower[0], how: 'nearest-protocol', libraryOutdated: false };
  }

  // 2) No usable protocol number — fall back to the version string.
  if (advVersion) {
    if (map[advVersion]) return { version: advVersion, how: 'exact', libraryOutdated: false };
    if (compareVersions(advVersion, newest) > 0) {
      return { version: newest, how: 'newest-supported', libraryOutdated: true };
    }
    const lower = versions.find((v) => compareVersions(v, advVersion) <= 0);
    if (lower) return { version: lower, how: 'nearest-version', libraryOutdated: false };
    return { version: oldest, how: 'oldest-supported', libraryOutdated: false };
  }

  return { version: null, how: 'none', libraryOutdated: false };
}

/**
 * Clamp ANY requested version string (typed by a human, from env, from cache)
 * onto something bedrock-protocol accepts, instead of throwing "Unsupported
 * version" at connect time.
 */
function clampToSupported(map, requested) {
  if (!requested) return null;
  if (map[requested]) return { version: requested, how: 'exact', libraryOutdated: false };
  return mapToSupported(map, { version: requested });
}

// ── Fallback ordering ────────────────────────────────────────────────────────

/** First version per distinct protocol id, newest → oldest (de-dupes 1.20.10/1.20.15). */
function distinctByProtocol(map) {
  const seen = new Set();
  const out = [];
  for (const v of sortedSupported(map)) {
    if (seen.has(map[v])) continue;
    seen.add(map[v]);
    out.push(v);
  }
  return out;
}

/**
 * Ordered list of versions to try. `primary` is always first. After it, the
 * neighbours in the direction the failure pointed at, then the other
 * direction, so a lying pong or a multi-version proxy still gets a chance.
 *
 * @param {'newer'|'older'|'unknown'} direction  what the failed attempt implied
 */
function buildCandidates(map, primary, { direction = 'unknown', max = 4 } = {}) {
  const ladder = distinctByProtocol(map);                 // newest → oldest
  let idx = ladder.findIndex((v) => map[v] === map[primary]);
  if (idx < 0) idx = ladder.findIndex((v) => compareVersions(v, primary) <= 0);
  if (idx < 0) idx = 0;

  const newer = ladder.slice(0, idx).reverse();           // closest-newer first
  const older = ladder.slice(idx + 1);                    // closest-older first

  let order;
  if (direction === 'newer') order = [...newer, ...older];
  else if (direction === 'older') order = [...older, ...newer];
  else {
    order = [];
    for (let i = 0; i < Math.max(newer.length, older.length); i++) {
      if (older[i]) order.push(older[i]);
      if (newer[i]) order.push(newer[i]);
    }
  }
  return [primary, ...order].slice(0, Math.max(1, max));
}

// ── Failure classification ───────────────────────────────────────────────────

/**
 * Decide whether a connect failure is about the game version, and which way.
 * Timeouts / DNS / auth errors deliberately return null — retrying a different
 * version cannot fix those and would just waste the attempt.
 *
 * @returns {null | {direction: 'newer'|'older'|'unknown', reason: string}}
 */
function classifyVersionFailure(err) {
  if (!err) return null;
  if (err.code === 'VERSION_MISMATCH') {
    return { direction: err.direction || 'unknown', reason: err.message };
  }
  const msg = String(err.message || err);

  if (/timed? ?out|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|auth|xbox|msa|token/i.test(msg)
      && !/outdated|version|protocol/i.test(msg)) {
    return null;
  }
  if (/outdated\s+client|client\s+(is\s+)?(too\s+)?(old|outdated)|update\s+(your\s+)?(game|client|minecraft)|please\s+update|need\s+to\s+update|older\s+than/i.test(msg)) {
    return { direction: 'newer', reason: msg };
  }
  if (/outdated\s+server|client\s+(is\s+)?too\s+new|server\s+(is\s+)?(too\s+)?(old|outdated)|newer\s+than\s+(the\s+)?server|use\s+an?\s+older/i.test(msg)) {
    return { direction: 'older', reason: msg };
  }
  if (/unsupported\s+(version|server\s+protocol)|incompatible|wrong\s+version|version\s+mismatch|protocol\s+version/i.test(msg)) {
    return { direction: 'unknown', reason: msg };
  }
  return null;
}

// ── Ping ─────────────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Ping with retries. Never throws; returns null if every attempt failed.
 * Tunables (env): VERSION_PING_ATTEMPTS (default 3), VERSION_PING_TIMEOUT_MS
 * (default 2500 per attempt).
 */
async function pingServer(bedrock, host, port, opts = {}) {
  const attempts = opts.attempts ?? (Number.parseInt(process.env.VERSION_PING_ATTEMPTS, 10) || 3);
  const timeout = opts.timeout ?? (Number.parseInt(process.env.VERSION_PING_TIMEOUT_MS, 10) || 2500);
  const log = opts.log || (() => {});
  let lastErr = null;

  for (let i = 1; i <= attempts; i++) {
    try {
      // Outer guard on top of the library's own timeout so a stuck native
      // socket can never hang the connect flow.
      const pong = await Promise.race([
        bedrock.ping({ host, port, timeout, transport: 'raknet' }),   // raknet only: errors are real, not "All promises were rejected"
        sleep(timeout + 1500).then(() => { throw new Error('ping timed out'); }),
      ]);
      if (pong && (pong.version || pong.protocol)) return pong;
      lastErr = new Error('empty pong');
    } catch (e) {
      lastErr = e;
    }
    log(`ping attempt ${i}/${attempts} failed (${lastErr?.message || lastErr})`);
    if (i < attempts) await sleep(400 * i);
  }
  return null;
}

/**
 * Plain-UDP RakNet "unconnected ping" using Node's own dgram socket — a
 * completely different network path from raknet-native's C++ socket. Used to
 * tell "the server/network doesn't answer at all" apart from "only the native
 * RakNet stack can't reach it" (in which case the pure-JS RakNet backend is
 * used for that server). Never throws; resolves to an advertisement or null.
 */
function udpPing(host, port, timeout = 2500) {
  return new Promise((resolve) => {
    const dgram = require('dgram');
    let advertisement;
    try { advertisement = require('bedrock-protocol/src/server/advertisement'); } catch { return resolve(null); }
    const MAGIC = Buffer.from('00ffff00fefefefefdfdfdfd12345678', 'hex');
    const sock = dgram.createSocket('udp4');
    const t0 = Date.now();
    let timer = null;
    const done = (v) => { clearTimeout(timer); try { sock.close(); } catch { /* already closed */ } resolve(v); };
    timer = setTimeout(() => done(null), timeout);
    sock.on('error', () => done(null));
    sock.on('message', (msg) => {
      if (msg[0] !== 0x1c || msg.length < 35) return;          // ID_UNCONNECTED_PONG
      try {
        const len = msg.readUInt16BE(33);
        const text = msg.toString('utf8', 35, 35 + len);
        if (!/^(MCPE|MCEE);/.test(text)) return;
        const ad = advertisement.fromServerName(text);
        ad.latencyMs = Date.now() - t0;
        done(ad);
      } catch { done(null); }
    });
    const buf = Buffer.alloc(33);
    buf[0] = 0x01;                                              // ID_UNCONNECTED_PING
    buf.writeBigInt64BE(BigInt(Date.now()), 1);
    MAGIC.copy(buf, 9);
    buf.writeBigInt64BE(BigInt(Math.floor(Math.random() * 1e15)), 25);
    sock.send(buf, port, host, (err) => { if (err) done(null); });
  });
}

/** udpPing with a few attempts. */
async function udpPingRetry(host, port, { attempts = 2, timeout = 2500 } = {}) {
  for (let i = 0; i < attempts; i++) {
    const r = await udpPing(host, port, timeout);
    if (r) return r;
  }
  return null;
}

// ── Persistent per-server memory ─────────────────────────────────────────────

class VersionCache {
  constructor(file = path.join(process.cwd(), '.auth_cache', 'version_cache.json')) {
    this.file = file;
    this._data = null;
  }

  static key(host, port) {
    return `${String(host).toLowerCase()}:${port || 19132}`;
  }

  _load() {
    if (this._data) return this._data;
    try {
      this._data = JSON.parse(fs.readFileSync(this.file, 'utf8')) || {};
    } catch {
      this._data = {};
    }
    return this._data;
  }

  get(host, port) {
    return this._load()[VersionCache.key(host, port)]?.version || null;
  }

  /** RakNet backend that worked for this server ('jsp-raknet'), or null for the default. */
  getBackend(host, port) {
    return this._load()[VersionCache.key(host, port)]?.backend || null;
  }

  /** 'nethernet' when NetherNet is what worked for this server last time, else null (RakNet). */
  getTransport(host, port) {
    return this._load()[VersionCache.key(host, port)]?.transport || null;
  }

  /** `transport` = 'nethernet' when that is what worked; omit/null when RakNet worked (clears a stale one). */
  set(host, port, version, backend = null, transport = null) {
    if (!version) return;
    const data = this._load();
    const k = VersionCache.key(host, port);
    if (data[k]?.version === version && (data[k]?.backend || null) === backend && (data[k]?.transport || null) === transport) return;
    data[k] = { version, ...(backend ? { backend } : {}), ...(transport ? { transport } : {}), at: new Date().toISOString() };
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(data, null, 2));
    } catch { /* cache is best-effort */ }
  }

  forget(host, port) {
    const data = this._load();
    if (delete data[VersionCache.key(host, port)]) {
      try { fs.writeFileSync(this.file, JSON.stringify(data, null, 2)); } catch { /* best-effort */ }
    }
  }
}

module.exports = {
  getSupportedMap,
  parseVersion,
  compareVersions,
  sortedSupported,
  mapToSupported,
  clampToSupported,
  distinctByProtocol,
  buildCandidates,
  classifyVersionFailure,
  pingServer,
  udpPing,
  udpPingRetry,
  VersionCache,
};
