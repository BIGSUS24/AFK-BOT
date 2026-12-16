'use strict';

/**
 * bot.js - ONE Bedrock connection (one Microsoft account, one server).
 *
 * Smart transport switch ("cycles"):
 *   RakNet (UDP) and NetherNet (WebRTC over HTTPS signalling) are tried one
 *   after the other. One full pass over both = 1 cycle. Up to SWITCH_CYCLES
 *   (default 3) cycles are run before the join is declared failed.
 *
 *   Logic on top of the plain loop:
 *   - Before anything: HTTPS probe (/v1/join) + plain UDP RakNet ping run in
 *     parallel. Server announces NetherNet  -> NetherNet goes first.
 *     UDP ping unanswered                    -> RakNet only gets a short window
 *                                               before we swap to NetherNet.
 *   - The transport that worked last time for this host:port is tried first.
 *   - A transport that got packets from the server (it was reached, then died)
 *     is tried first in the next cycle.
 *   - NetherNet answered HTTP 400/404/405 = not a NetherNet server -> dropped
 *     from the remaining cycles (no point retrying it).
 *   - Kick / ban / whitelist / Microsoft-auth errors never switch transport.
 *   - Native RakNet silent but plain UDP alive -> one retry on pure-JS RakNet.
 *   - Wrong game version -> neighbouring versions are tried automatically.
 *   - Server newer than minecraft-data (e.g. 26.70 = protocol 2259): the
 *     server's protocol number is advertised on top of the newest packet set.
 */

const { EventEmitter } = require('events');
const dns = require('dns').promises;
const path = require('path');
const { randomUUID } = require('crypto');
const bedrock = require('bedrock-protocol');
const resolver = require('./version_resolver');
const { attachHttpSignalling, probeServer } = require('./nethernet_http');
const { isCloudflareIp } = require('./cloudflare');
const { explain } = require('./explain');

const MAX_CYCLES        = Math.max(1, Number.parseInt(process.env.SWITCH_CYCLES, 10) || 3);
const CYCLE_DELAYS_MS   = [3000, 6000, 10000];
const MAX_RECONNECTS    = Number.parseInt(process.env.MAX_RECONNECTS, 10) || 8;
const FALLBACK_VERSION  = '1.26.60';
const LOGIN_SPAWN_MS    = Number.parseInt(process.env.LOGIN_SPAWN_TIMEOUT_MS, 10) || 120_000;
const AUTH_WAIT_MS      = 300_000;                 // device-code login window
const INPUT_TICK_MS     = 50;
const LATENCY_SCALE     = BigInt(Number.parseInt(process.env.MC_LATENCY_SCALE, 10) || 1_000_000);
const TICK_SYNC_MS      = 1000;
const NO_RETRY_KICK     = /ban|whitelist|white-list|not allowed to join|permanently/i;

const EMOJI_BY_LINE = [
  [/^Plan:/, '🧭'], [/^Cycle \d+\/\d+: trying/, '🔄'], [/^Cycle .* finished/, '⏳'], [/^Connecting/, '🔌'],
  [/^Spawned/, '✅'], [/Microsoft auth done/, '🔑'], [/^Version .* rejected/, '🔢'], [/^Server has no NetherNet/, '🚫'],
  [/^Native RakNet/, '🛠️'], [/^DNS/, '🌐'],
];
const pickEmoji = (t) => (EMOJI_BY_LINE.find(([re]) => re.test(t)) || [0, '🔹'])[1];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = (e, n = 240) => { const m = String(e?.message || e || ''); return m.length > n ? `${m.slice(0, n - 1)}…` : m; };
const tName = (t) => (t === 'nethernet' ? 'NetherNet' : 'RakNet');

/** A failure that switching transport / retrying cannot fix. */
function isFatal(err) {
  if (!err) return false;
  if (['CONNECT_ABORTED', 'AUTH_TIMEOUT', 'VERSION_MISMATCH', 'KICKED'].includes(err.code)) return true;
  const msg = String(err.message || err);
  if (/^kicked/i.test(msg)) return true;
  if (/NetherNet signalling rejected/i.test(msg)) return false;
  return /xbox|xsts|\bmsa\b|microsoft|authenticat|device code|unauthori[sz]ed|token/i.test(msg);
}

/** NetherNet endpoint does not exist on this server (plain RakNet server). */
const notNetherNetServer = (err) => /NetherNet signalling rejected: HTTP (400|404|405|501)/i.test(String(err?.message || err));

class Bot extends EventEmitter {
  /**
   * @param {string} name      session name (also the Microsoft token-cache key)
   * @param {string} authRoot  folder that holds one sub-folder per session
   */
  constructor(name, authRoot) {
    super();
    this.name = name;
    this.authDir = path.join(authRoot, name);
    this.server = null;               // { address, port }
    this.client = null;
    this.profile = null;              // { xuid, uuid, name } once Microsoft auth is done
    this.transport = null;            // transport of the live connection
    this.connected = false;           // spawned and playing
    this.connecting = false;
    this.wantOnline = false;          // true from /join until /leave
    this.gen = 0;
    this.reconnectTries = 0;
    this.reconnectTimer = null;
    this.backendOverride = null;      // 'jsp-raknet' when native RakNet can't reach a server plain UDP can
    this.versionInfo = null;
    this.versionCache = new resolver.VersionCache(path.join(authRoot, 'version_cache.json'));
    this.activeVersion = null;
    this._loginDecodeErrors = 0;
    this._reportAt = {};
    this._auto = false;              // true while an AUTOMATIC reconnect runs (progress lines stay out of Discord)
    this._resetPlayState();
    this.on('error', () => {});       // an EventEmitter 'error' with no listener would crash the process
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  isOnline() { return this.connected; }

  /** Join (or switch to) a server. Resolves when spawned, rejects after all cycles failed. */
  // proxy: optional ss:// link. All traffic to the server (signalling + game)
  // then leaves from the proxy's IP; RakNet is skipped since it can't be proxied.
  async join(address, port = 19132, proxy = null) {
    this.server = { address: String(address).trim(), port: Number(port) || 19132, proxy: proxy || null };
    this.wantOnline = true;
    this.reconnectTries = 0;
    clearTimeout(this.reconnectTimer);
    await this._smartConnect();
    this.reconnectTries = 0;
  }

  async leave() {
    this.wantOnline = false;
    clearTimeout(this.reconnectTimer);
    this.gen++;                                  // invalidates any in-flight connect
    this.emit('_abortConnect', 'leave');
    this._destroyClient();
    this.connected = false;
    this.connecting = false;
  }

  /** "/cmd" -> command_request, anything else -> chat. Exactly as typed. */
  send(text) {
    const t = String(text).trim();
    if (!t) return;
    if (t.startsWith('/')) return this.sendCommand(t);
    return this.sendChat(t);
  }

  sendChat(message) {
    if (!this.connected || !this.client) throw new Error('Bot is not connected');
    const payload = {
      type: 'chat',
      needs_translation: false,
      source_name: this.client.username || this.name,
      message: String(message),
      xuid: '',
      platform_chat_id: '',
    };
    if (this._isAtLeast('1.21.130')) {
      payload.category = 'authored';
      payload.chat = payload.message;
      payload.whisper = '';
      payload.announcement = '';
      payload.has_filtered_message = false;
    } else {
      payload.filtered_message = '';
    }
    this.client.queue('text', payload);
  }

  sendCommand(command) {
    if (!this.connected || !this.client) throw new Error('Bot is not connected');
    const bare = String(command).replace(/^\//, '');
    const origin = { type: 'player', uuid: this._originUuid, request_id: randomUUID() };
    if (this._isAtLeast('1.21.130')) origin.player_entity_id = this.runtimeId || 0n;
    this.client.queue('command_request', {
      command: '/' + bare,
      origin,
      internal: false,
      version: this._isAtLeast('1.21.130') ? '52' : 52,
    });
  }

  // ── /refresh: respawn if dead, close any open GUI ─────────────────────────────

  /** Close the open container the way ESC does. Prints "GUI closed" once (containerClose is emitted here too). */
  async closeContainer() {
    if (!this.connected || !this.client) throw new Error('Not connected');
    const oc = this.openContainer;
    if (!oc) return false;
    this.client.queue('container_close', { window_id: oc.windowId, window_type: oc.windowType ?? 'container', server: false });
    this.openContainer = null;                  // cleared eagerly so a fast next action never sees the closing GUI as open
    this.emit('containerClose', { windowId: oc.windowId, server: false, container: oc });
    return true;
  }

  /**
   * Dead -> respawn: ask like the death-screen button (player_action respawn); if the server doesn't start its own
   * respawn handshake within 1.5s, send client-ready (respawn state 2) ourselves.
   */
  async forceRespawn() {
    if (!this.connected || !this.client) throw new Error('Not connected');
    const pos = { x: Math.floor(this.pos.x), y: Math.floor(this.pos.y), z: Math.floor(this.pos.z) };
    this.client.queue('player_action', { runtime_entity_id: this.runtimeId || 0n, action: 'respawn', position: pos, result_position: pos, face: 0 });
    const answered = await new Promise((resolve) => {
      const done = (v) => { clearTimeout(timer); this.removeListener('respawned', onR); resolve(v); };
      const onR = () => done(true);
      const timer = setTimeout(() => done(false), 1500);
      this.once('respawned', onR);
    });
    if (!answered && this.connected && this.client) {
      const info = this._respawnInfo || {};
      this.client.queue('respawn', { position: info.position || this.pos, state: 2, runtime_entity_id: info.runtimeId ?? this.runtimeId ?? 0n });
    }
    this.dead = false;
    return { handshake: answered ? 'server' : 'client-ready' };
  }

  /** @returns {{wasDead:boolean, respawned:boolean, closedGui:boolean}} */
  async refresh() {
    if (!this.connected || !this.client) throw new Error('Not connected');
    const out = { wasDead: this.dead, respawned: false, closedGui: false };
    if (this.openContainer) out.closedGui = await this.closeContainer();
    if (out.wasDead) { await this.forceRespawn(); out.respawned = true; }
    return out;
  }

  // ── Inventory / GUI primitives (used by gui.js - reference protocol/client.js) ──

  getActiveVersion() { return this.activeVersion || FALLBACK_VERSION; }
  getOpenContainer() { return this.openContainer; }
  queueAuthInputFrame(frame = {}) { this._pendingFrames.push(frame); }

  /** One GUI/inventory action at a time (a second /guiclick waits for the first). */
  runExclusive(fn) {
    const run = this._lock.then(fn, fn);
    this._lock = run.catch(() => {});
    return run;
  }

  async selectHotbarSlot(slot) {
    if (!this.connected || !this.client) throw new Error('Not connected');
    const selected = Number(slot);
    if (!Number.isInteger(selected) || selected < 0 || selected > 8) throw new Error(`Invalid hotbar slot: ${slot}`);
    const slots = this.inventory.slots || [];
    // mob_equipment carries the item WITHOUT a stack network id (Geyser kicks "Invalid packet received!" with one).
    const { stack_id, ...item } = slots[selected]?.raw || slots[selected] || { network_id: 0 };
    if (item.network_id) item.has_stack_id = false;
    this.client.queue('player_hotbar', { selected_slot: selected, window_id: 'inventory', select_slot: true });
    this.client.queue('mob_equipment', { runtime_entity_id: this.runtimeId || 0n, item, slot: selected, selected_slot: selected, window_id: 'inventory' });
    this.inventory.heldSlot = selected;
  }

  /**
   * ItemStackRequest -> request id (odd, negative). viaAuthInput: embed it in player_auth_input - bare inventory
   * moves on Geyser only get an answer that way. Older than 1.21.80 -> standalone packet.
   */
  async sendItemStackRequest(actions, opts = {}) {
    if (!this.connected || !this.client) throw new Error('Not connected');
    const requestId = this._nextRequestId;
    this._nextRequestId -= 2;
    // custom_names + cause are required by the schema - omitting them throws a SizeOf error at encode time.
    const request = { request_id: requestId, actions, custom_names: [], cause: 'chat_public' };
    if (opts.viaAuthInput === true && this._isAtLeast('1.21.80')) {
      this.queueAuthInputFrame({ inputData: { item_stack_request: true }, itemStackRequest: request });
      this._sendAuthInput();
    } else {
      this.client.queue('item_stack_request', { requests: [request] });
    }
    return requestId;
  }

  _sendInventoryTransactionUse(data) {
    this.client.queue('inventory_transaction', {
      transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'item_use', actions: [], transaction_data: data },
    });
  }

  _buildUseItemData({ actionType, position, face, clickPos, blockRuntimeId, clientPrediction }) {
    const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
    return {
      action_type: actionType,
      trigger_type: 'player_input',
      block_position: { x: Math.floor(Number(position?.x) || 0), y: Math.floor(Number(position?.y) || 0), z: Math.floor(Number(position?.z) || 0) },
      face,
      hotbar_slot: Number(this.inventory.heldSlot || 0),
      held_item: this._getHeldItem(),
      // Item-use transactions carry the EYE position (feet position makes Geyser ignore the click).
      player_pos: { x: this.pos.x, y: this.pos.y + 1.62, z: this.pos.z },
      click_pos: { x: num(clickPos?.x, 0.5), y: num(clickPos?.y, 0.5), z: num(clickPos?.z, 0.5) },
      block_runtime_id: Number(blockRuntimeId || 0),
      client_prediction: clientPrediction,
      client_cooldown_state: 'off',
    };
  }

  _getHeldItem() {
    const item = (this.inventory.slots || [])[Number(this.inventory.heldSlot || 0)] || null;
    if (!item || Number(item.network_id ?? item.networkId ?? 0) === 0) return { network_id: 0 };
    return item.raw || item;
  }

  status() {
    return {
      name: this.name,
      server: this.server ? `${this.server.address}:${this.server.port}${this.server.proxy ? ` via ${this.server.proxy.split('@')[1]}` : ''}` : null,
      state: this.connected ? 'online' : this.connecting ? 'connecting' : this.wantOnline ? 'reconnecting' : 'offline',
      transport: this.connected ? tName(this.transport) : null,
      version: this.activeVersion,
      account: this.profile?.name || null,
    };
  }

  // ── Smart connect: cycles over RakNet / NetherNet ─────────────────────────

  async _smartConnect() {
    const gen = ++this.gen;
    this.emit('_abortConnect', 'superseded');
    const stale = () => gen !== this.gen;
    const aborted = () => Object.assign(new Error('Connection attempt cancelled (newer /join or /leave)'), { code: 'CONNECT_ABORTED' });

    this._destroyClient();
    this._resetPlayState();
    this.connected = false;
    this.connecting = true;

    try {
      const { address } = this.server;
      let { port } = this.server;

      // DNS: jsp-raknet needs a real IPv4; TLS (NetherNet) needs the hostname.
      let resolvedHost = address;
      try {
        resolvedHost = (await dns.lookup(address, { family: 4 })).address;
        if (isCloudflareIp(resolvedHost) && port !== 443) {
          this._report('cloudflare', '☁️', `\`${address}\` resolves to ${resolvedHost}, a **Cloudflare proxy**. Cloudflare does not forward Minecraft UDP / port ${port}, so neither RakNet nor NetherNet can work through it. Use the server's real (origin) IP.`);
        }
      } catch (e) {
        this._info(`DNS lookup failed for ${address} (${e.message}) - using the name as-is`, '🌐', true);
      }
      if (stale()) throw aborted();

      // Probe both worlds at once: HTTPS /v1/join (NetherNet?) and plain UDP RakNet ping.
      // With a proxy the RakNet ping is skipped: it would go out from this IP.
      const { proxy } = this.server;
      const [probe, udp] = await Promise.all([
        probeServer(address, port, proxy ? 8000 : 2500, proxy),
        proxy ? null : resolver.udpPingRetry(resolvedHost, port, { attempts: 2, timeout: 2000 }),
      ]);
      if (stale()) throw aborted();

      const map = resolver.getSupportedMap();
      const plan = this._planVersion({ address, port, map, probe, udp });
      let order = this._planOrder({ address, port, probe, udp });
      this._info(`Plan: ${order.map(tName).join(' → ')} · version ${plan.primary} (${plan.source}) · UDP ping ${udp ? 'answered' : 'NO answer'} · NetherNet probe ${probe?.transportLayer === 2 ? 'yes' : 'no'}`);

      const rakAnswerMs = Number.parseInt(process.env.RAKNET_ANSWER_TIMEOUT_MS, 10) || (udp ? 25_000 : 12_000);
      const nnAnswerMs  = Number.parseInt(process.env.NETHERNET_ANSWER_TIMEOUT_MS, 10) || 30_000;
      const disabled = new Set();
      const errors = {};
      const reached = new Set();

      for (let cycle = 1; cycle <= MAX_CYCLES; cycle++) {
        // transports that reached the server before go first
        order = [...order].sort((a, b) => (reached.has(b) ? 1 : 0) - (reached.has(a) ? 1 : 0));
        const active = order.filter((t) => !disabled.has(t));
        if (!active.length) break;

        for (let i = 0; i < active.length; i++) {
          const transport = active[i];
          if (stale()) throw aborted();
          this._info(`Cycle ${cycle}/${MAX_CYCLES}: trying ${tName(transport)}…`);
          try {
            await this._runVersionAttempts({
              transport, plan, map, address, resolvedHost, port, stale, aborted,
              answerMs: transport === 'nethernet' ? nnAnswerMs : rakAnswerMs,
              udpAlive: !!udp,
            });
            if (Object.keys(errors).length) {
              const failed = Object.keys(errors).map(tName).join(' + ');
              this._report(`ok-${transport}`, '✅', `**${this.name}** joined \`${address}:${port}\` over **${tName(transport)}** (cycle ${cycle}) - ${failed} had failed: ${clip(Object.values(errors)[0])}`, true);
            }
            this.transport = transport;
            this.connecting = false;
            return;
          } catch (err) {
            if (stale() || err.code === 'CONNECT_ABORTED') throw err.code === 'CONNECT_ABORTED' ? err : aborted();
            errors[transport] = err;
            if (err.reached) reached.add(transport);
            if (isFatal(err)) throw err;
            if (transport === 'nethernet' && notNetherNetServer(err)) {
              disabled.add('nethernet');
              this._info('Server has no NetherNet endpoint - NetherNet dropped from the remaining cycles', '🚫', true);
            }
            const next = active[i + 1] || null;
            const ex = explain(err);
            this._info(`${tName(transport)} fail (cycle ${cycle}/${MAX_CYCLES}) - ${ex.title}${next ? ` → ${tName(next)} pe swap` : ' → agla cycle'}\n💡 ${ex.hint}\n🧾 ${clip(err, 160)}`, ex.emoji, true);
            this._destroyClient();
            await sleep(300);
          }
        }
        if (cycle < MAX_CYCLES) {
          const wait = CYCLE_DELAYS_MS[Math.min(cycle - 1, CYCLE_DELAYS_MS.length - 1)];
          this._info(`Cycle ${cycle}/${MAX_CYCLES} finished without a join - next cycle in ${wait / 1000}s`);
          await sleep(wait);
          if (stale()) throw aborted();
        }
      }

      const parts = Object.entries(errors).map(([t, e]) => `${tName(t)}: ${clip(e, 160)}`);
      const final = new Error(`All ${MAX_CYCLES} cycles failed - ${parts.join(' · ')}`);
      final.code = 'ALL_CYCLES_FAILED';
      final.errors = errors;
      throw final;
    } catch (e) {
      if (gen === this.gen) { this.connecting = false; this._destroyClient(); }
      throw e;
    }
  }

  _planOrder({ address, port, probe, udp }) {
    if (this.server?.proxy) return ['nethernet'];   // only NetherNet goes through the proxy
    const forced = String(process.env.MC_SERVER_TRANSPORT || 'auto').toLowerCase();
    if (forced === 'raknet') return ['raknet'];
    if (forced === 'nethernet') return ['nethernet'];
    if (probe?.transportLayer === 2) return ['nethernet', 'raknet'];
    if (this.versionCache.getTransport(address, port) === 'nethernet') return ['nethernet', 'raknet'];
    return ['raknet', 'nethernet'];
  }

  /** Which version to try first: HTTPS probe (NetherNet) > RakNet pong > cache > newest supported. */
  _planVersion({ address, port, map, probe, udp }) {
    const forced = process.env.MC_VERSION && !/^(auto|latest)$/i.test(process.env.MC_VERSION) ? process.env.MC_VERSION : null;
    if (forced) {
      const c = resolver.clampToSupported(map, forced);
      if (!c?.version) throw new Error(`Unsupported version "${forced}"`);
      this.versionInfo = { active: c.version, protocol: null, libraryOutdated: false };
      return { primary: c.version, source: 'forced' };
    }
    const adv = probe?.transportLayer === 2 && (probe.protocol || probe.version) ? probe : (udp || (probe && (probe.protocol || probe.version) ? probe : null));
    if (adv) {
      const m = resolver.mapToSupported(map, { version: adv.version, protocol: adv.protocol });
      if (m.version) {
        this.versionInfo = { active: m.version, protocol: Number(adv.protocol) || null, libraryOutdated: !!m.libraryOutdated };
        if (m.libraryOutdated) {
          this._report('outdated', '🆕', `Server runs **${adv.version || '?'}** (protocol ${adv.protocol}) - newer than the installed packet tables (${m.version}). Joining with the server's protocol number on top of ${m.version}.`);
        }
        return { primary: m.version, source: probe?.transportLayer === 2 ? 'https-probe' : 'udp-ping' };
      }
    }
    const cached = resolver.clampToSupported(map, this.versionCache.get(address, port));
    const newest = resolver.sortedSupported(map)[0] || FALLBACK_VERSION;
    const primary = cached?.version || newest;
    this.versionInfo = { active: primary, protocol: null, libraryOutdated: false };
    return { primary, source: cached?.version ? 'cache' : 'default' };
  }

  /** Try the planned version; if the server objects, try its neighbours (same transport). */
  async _runVersionAttempts({ transport, plan, map, address, resolvedHost, port, stale, aborted, answerMs, udpAlive }) {
    const maxAttempts = Number.parseInt(process.env.VERSION_MAX_ATTEMPTS, 10) || 6;
    const tried = new Set();
    const anchor = plan.primary;
    let current = anchor;
    let direction = 'unknown';
    let triedJs = false;

    for (let attempt = 1; ; attempt++) {
      tried.add(current);
      if (stale()) throw aborted();
      try {
        await this._connectOnce({ version: current, resolvedHost, address, port, transport, answerMs });
        this.versionCache.set(address, port, current, transport === 'raknet' ? this.backendOverride : null, transport === 'nethernet' ? 'nethernet' : null);
        this.versionInfo = { ...this.versionInfo, active: current };
        return;
      } catch (err) {
        if (stale() || err.code === 'CONNECT_ABORTED') throw err.code === 'CONNECT_ABORTED' ? err : aborted();

        // Native RakNet silent, but plain UDP answered: one retry on the pure-JS backend.
        if (transport === 'raknet' && err.code === 'NO_ANSWER' && udpAlive && !triedJs && this.backendOverride !== 'jsp-raknet') {
          triedJs = true;
          this.backendOverride = 'jsp-raknet';
          this._info('Native RakNet got no answer but plain UDP works - retrying once with the pure-JS RakNet backend', '🛠️', true);
          this._destroyClient();
          await sleep(300);
          attempt--; tried.delete(current);
          continue;
        }
        const cls = resolver.classifyVersionFailure(err);
        if (!cls || attempt >= maxAttempts) throw err;
        if (cls.direction !== 'unknown') direction = cls.direction;
        const next = resolver.buildCandidates(map, anchor, { direction, max: 99 }).find((v) => !tried.has(v));
        if (!next) throw err;
        this._info(`Version ${current} rejected (${String(cls.reason).slice(0, 120)}) - trying ${next}`, '🔢', true);
        this._destroyClient();
        await sleep(500);
        if (stale()) throw aborted();
        current = next;
      }
    }
  }

  /** One real connection attempt: one transport, one version. Resolves on spawn. */
  _connectOnce({ version, resolvedHost, address, port, transport, answerMs }) {
    const nethernet = transport === 'nethernet';
    const opts = {
      host: resolvedHost,
      port,
      transport: nethernet ? 'nethernet' : 'raknet',                 // explicit: no probing of both inside the library
      ...(nethernet && { nethernet: { networkId: 1n } }),            // placeholder - HTTP signalling addresses the server by URL
      version,
      offline: false,                                                // Microsoft login only
      username: this.name,                                           // token-cache key inside profilesFolder
      profilesFolder: this.authDir,
      raknetBackend: this.backendOverride || 'raknet-native',
      skipPing: true,
      followPort: false,                                             // never follow a pong's (internal) port
      connectTimeout: 30_000,
      viewDistance: 4,
      onMsaCode: this._msaCallback(),
    };

    this._info(`Connecting ${address}:${port} v${version} via ${tName(transport)}${nethernet ? ' (HTTPS signalling)' : ` (${opts.raknetBackend})`}`);
    this.activeVersion = version;
    this._loginDecodeErrors = 0;

    try {
      this.client = bedrock.createClient(opts);
      // Server newer than minecraft-data (26.70 = protocol 2259): advertise the
      // server's protocol on top of the newest packet definitions.
      const v = this.versionInfo;
      const proto = Number.parseInt(process.env.MC_PROTOCOL, 10) || (v?.libraryOutdated && version === v.active && v.protocol);
      if (proto) this.client.options.protocolVersion = proto;
      if (nethernet) attachHttpSignalling(this.client, { host: address, port: opts.port, proxy: this.server?.proxy });   // hostname, not IP: TLS SNI
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
    this._wireEvents();

    const t0 = Date.now();
    return new Promise((resolve, reject) => {
      let settled = false;
      let outerTimer; let spawnTimer; let answerTimer;
      let gotPacket = false;
      let sessionReady = false;
      const c = this.client;

      const settle = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(outerTimer); clearTimeout(spawnTimer); clearTimeout(answerTimer);
        this.removeListener('_spawn', onSpawn);
        this.removeListener('_error', onError);
        this.removeListener('_kicked', onKick);
        this.removeListener('_abortConnect', onAbort);
        try { c.removeListener('session', onSession); c.removeListener('packet', onFirstPacket); } catch { /* client gone */ }
        fn(val);
      };
      const fail = (err) => { err.reached = gotPacket; settle(reject, err); };

      const onAbort = (why) => settle(reject, Object.assign(new Error(`Connection attempt cancelled (${why})`), { code: 'CONNECT_ABORTED' }));
      const onSpawn = () => { this.transport = transport; this._info(`Spawned (+${Date.now() - t0}ms) via ${tName(transport)}`); settle(resolve); };
      const onError = (e) => fail(e instanceof Error ? e : new Error(String(e)));
      const onKick = (r) => fail(Object.assign(new Error(`Kicked: ${r}`), { code: 'KICKED' }));
      const onFirstPacket = () => { gotPacket = true; clearTimeout(answerTimer); };
      const onSession = () => {
        sessionReady = true;
        clearTimeout(outerTimer);
        this._info(`Microsoft auth done (+${Date.now() - t0}ms) - waiting for the server (${Math.round(answerMs / 1000)}s)`);
        answerTimer = setTimeout(() => {
          if (gotPacket) return;
          fail(Object.assign(new Error(nethernet
            ? `No answer from ${address}:${port} - the NetherNet (WebRTC) connection never delivered a packet`
            : `No answer from ${address}:${port} - the server never replied over UDP`), { code: 'NO_ANSWER' }));
        }, answerMs);
        spawnTimer = setTimeout(() => {
          if (!gotPacket) return fail(Object.assign(new Error(`No answer from ${address}:${port}`), { code: 'NO_ANSWER' }));
          if (this._loginDecodeErrors >= 3) {
            return fail(Object.assign(new Error(`Login stalled with ${this._loginDecodeErrors} packet-decode errors - version mismatch suspected (using ${version})`), { code: 'VERSION_MISMATCH', direction: 'unknown' }));
          }
          fail(new Error(`Login did not complete within ${Math.round(LOGIN_SPAWN_MS / 1000)}s after connecting`));
        }, LOGIN_SPAWN_MS);
      };

      this.once('_abortConnect', onAbort);
      this.once('_spawn', onSpawn);
      this.once('_error', onError);
      this.once('_kicked', onKick);
      c.once('session', onSession);
      c.once('packet', onFirstPacket);

      // Waiting for the person to type the Microsoft device code is NOT a transport failure.
      outerTimer = setTimeout(() => {
        if (sessionReady) return;
        fail(Object.assign(new Error('Microsoft login was not completed in time - run /join again after signing in'), { code: 'AUTH_TIMEOUT' }));
      }, AUTH_WAIT_MS);
    });
  }

  /** Device-code callback shared by /join and /login. Throttled: retries must not spam the same code. */
  _msaCallback() {
    return (res) => {
      const text = res?.message
        || (res?.verification_uri && res?.user_code ? `To sign in, open ${res.verification_uri} and enter the code ${res.user_code}` : JSON.stringify(res));
      console.log(`\n[${this.name}] ${text}\n`);
      const now = Date.now();
      if (!this._lastMsaAt || now - this._lastMsaAt > 120_000) {
        this._lastMsaAt = now;
        this.emit('msa', text);
      }
    };
  }

  /**
   * Microsoft login WITHOUT joining a server (the /login command).
   * Uses bedrock-protocol's own authenticate() with the same options as a join, so the token cache
   * (.auth_cache/<season>) written here is exactly what /join reads later - no second login.
   */
  async login() {
    if (this.connecting) throw Object.assign(new Error('Bot abhi join kar raha hai - pehle /leave chalao, phir /login'), { code: 'BUSY' });
    if (this._loggingIn) throw Object.assign(new Error('Login pehle se chal raha hai - link/code wale message me login poora karo'), { code: 'BUSY' });
    this._loggingIn = true;
    try {
      const { authenticate } = require('bedrock-protocol/src/client/auth');
      const { generateKeyPairSync } = require('crypto');
      const keys = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
      const fake = new EventEmitter();
      fake.clientX509 = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
      fake._closed = false;
      this._info('Microsoft login shuru (server join nahi hoga)', '🔑');

      const profile = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          fake._closed = true;
          reject(Object.assign(new Error('Microsoft login was not completed in time'), { code: 'AUTH_TIMEOUT' }));
        }, AUTH_WAIT_MS);
        fake.once('session', (p) => { clearTimeout(timer); resolve(p); });
        fake.onConnectionError = (e) => { clearTimeout(timer); reject(e instanceof Error ? e : new Error(String(e))); };
        authenticate(fake, { username: this.name, profilesFolder: this.authDir, onMsaCode: this._msaCallback(), offline: false });
      });
      this.profile = { xuid: String(profile.xuid), uuid: profile.uuid, name: profile.name };
      this._info(`Login ho gaya: **${profile.name}** (xuid ${profile.xuid}) - token cache me save`, '✅');
      return this.profile;
    } finally {
      this._loggingIn = false;
    }
  }

  // ── Events from the live client ───────────────────────────────────────────

  _wireEvents() {
    const c = this.client;

    c.on('error', (err) => {
      const e = err instanceof Error ? err : new Error(String(err));
      // harmless chunk/entity NBT decode noise - but a burst BEFORE spawn means a version mismatch
      if (/Invalid tag:\s*\d+\s*>\s*\d+|Missing characters in string|Read error for undefined/.test(e.message)) {
        if (this.connecting) this._loginDecodeErrors++;
        return;
      }
      this.emit('_error', e);
    });

    c.on('session', () => {
      if (c.profile) {
        this.profile = { xuid: String(c.profile.xuid), uuid: c.profile.uuid, name: c.profile.name };
        this.emit('profile', this.profile);
      }
    });

    // The library ignores failure statuses in play_status: surface a version mismatch instead of a silent hang.
    c.on('play_status', (pkt) => {
      const status = pkt?.status;
      if (status !== 'failed_client' && status !== 'failed_spawn') return;
      const tooOld = status === 'failed_client';
      this.emit('_error', Object.assign(new Error(tooOld
        ? `Server rejected client version ${this.activeVersion}: client is OUTDATED (${status})`
        : `Server rejected client version ${this.activeVersion}: client is TOO NEW (${status})`), { code: 'VERSION_MISMATCH', direction: tooOld ? 'newer' : 'older' }));
    });

    c.on('start_game', (p) => {
      this.runtimeId = p.runtime_entity_id;
      if (p.player_position) this.pos = this._vec3(p.player_position, this.pos);
      if (p.rotation) this.rot = { pitch: Number(p.rotation.x ?? 0), yaw: Number(p.rotation.z ?? 0) };
      this._hasCorrection = false;
      this._lastCorrection = null;
    });

    c.on('spawn', () => {
      this.connected = true;
      this.reconnectTries = 0;
      this._startKeepAlive();
      this.emit('_spawn');
      this.emit('spawn');
    });

    c.on('text', (p) => this.emit('chat', { type: p.type, sender: p.source_name, message: p.message, parameters: p.parameters }));

    c.on('respawn', (p) => {
      if (p.state !== 0 && p.state !== 1) return;             // 2 is what WE send
      this._respawnInfo = { position: p.position, runtimeId: p.runtime_entity_id };
      try { c.queue('respawn', { position: p.position, state: 2, runtime_entity_id: p.runtime_entity_id }); } catch { /* connection going away */ }
      this.dead = false;
      this.emit('respawned');
    });

    c.on('move_player', (p) => {
      if (!this._same(p.runtime_id, this.runtimeId)) return;
      const teleport = p.mode === 'teleport' || p.mode === 'reset';
      if (!this._isBogusOrigin(p.position) && !this._isStaleMove(p) && (!this._hasCorrection || teleport)) {
        this.pos = this._vec3(p.position, this.pos);
        this.rot = { pitch: Number(p.pitch ?? this.rot.pitch), yaw: Number(p.yaw ?? this.rot.yaw) };
      }
      if (teleport) this._teleportAck = true;
    });

    c.on('correct_player_move_prediction', (p) => {
      if (p.prediction_type === 'player' && this._isPlausibleCorrection(p.position)) {
        this._hasCorrection = true;
        this._lastCorrection = { at: Date.now(), tick: this._tick(p.tick), pos: this._vec3(p.position, this.pos) };
        this.pos = this._lastCorrection.pos;
        if (p.rotation) this.rot = { pitch: Number(p.rotation.x ?? this.rot.pitch), yaw: Number(p.rotation.z ?? this.rot.yaw) };
      }
    });

    // Geyser anti-cheats (Boar on BattlePie / DonutSMP) read the reply in NANOSECONDS: timestamp / 1_000_000 must
    // match the id they sent, otherwise "Boar > Timed out!" kicks ~15s after spawn. Real clients scale too.
    // MC_LATENCY_SCALE=1 turns the scaling off. Applies to every bot (every season runs this same class).
    c.on('network_stack_latency', (p) => {
      try { c.write('network_stack_latency', { timestamp: BigInt.asUintN(64, this._i64(p.timestamp) * LATENCY_SCALE), needs_response: 0 }); } catch { /* best effort */ }
    });

    c.on('update_attributes', (p) => {
      if (!this._same(p.runtime_entity_id, this.runtimeId)) return;
      const hp = (p.attributes || []).find((a) => a.name === 'minecraft:health');
      if (!hp) return;
      this.health = Number(hp.current);
      const wasDead = this.dead;
      this.dead = this.health <= 0;
      if (this.dead && !wasDead) this.emit('died');
      else if (!this.dead && wasDead) this.emit('alive');
    });

    // ── Containers / inventory (GUI tracking - reference client.js) ──
    c.on('container_open', (p) => {
      this.openContainer = { windowId: p.window_id, windowType: p.window_type, runtimeId: p.runtime_entity_id, coordinates: p.coordinates, slots: [], openedAt: Date.now() };
      this.emit('containerOpen', this.openContainer);
    });

    c.on('container_close', (p) => {
      const closed = this.openContainer;
      this.openContainer = null;
      // The server's close must be echoed back, otherwise Geyser keeps the container half-open and refuses the next GUI.
      if (p.server) {
        try { c.queue('container_close', { window_id: p.window_id, window_type: closed?.windowType ?? p.window_type ?? 'container', server: false }); } catch { /* connection going away */ }
      }
      if (closed) this.emit('containerClose', { windowId: p.window_id, server: p.server, container: closed });
    });

    c.on('inventory_content', (p) => {
      const slots = (p.input || []).map((item) => ({ ...item, raw: item }));
      if (p.window_id === 'inventory' || p.window_id === 0) {
        this.inventory.slots = slots;
      } else if (this.openContainer && this._same(p.window_id, this.openContainer.windowId)) {
        this.openContainer.slots = slots;
        this.openContainer.container = p.container;
        this.emit('containerContent', { windowId: p.window_id, slots, container: p.container });
      }
    });

    c.on('inventory_slot', (p) => {
      if (p.window_id === 'inventory' || p.window_id === 0) {
        const slots = [...this.inventory.slots];
        slots[Number(p.slot)] = { ...(p.item || {}), raw: p.item };
        this.inventory.slots = slots;
      } else if (this.openContainer && this._same(p.window_id, this.openContainer.windowId)) {
        const idx = Number(p.slot);
        this.openContainer.slots[idx] = { ...(p.item || {}), raw: p.item };
        this.emit('containerSlot', { windowId: p.window_id, slot: idx, item: p.item });
      }
    });

    c.on('player_hotbar', (p) => {
      if (Number.isFinite(Number(p.selected_slot))) this.inventory.heldSlot = Number(p.selected_slot);
    });

    c.on('item_stack_response', (p) => this.emit('itemStackResponse', p));

    c.on('kick', (reason) => {
      const msg = this._reason(reason, 'Kicked');
      if (this.connected) this._dropped(`Kicked: ${msg}`, NO_RETRY_KICK.test(msg));
      else this.emit('_kicked', msg);
    });

    c.on('disconnect', (info) => {
      const msg = this._reason(info, 'Disconnected');
      if (this.connected) this._dropped(`Disconnected: ${msg}`, false);
      else this.emit('_error', new Error(`Disconnected during login: ${msg}`));
    });

    // bedrock-protocol closes without an 'error' when a NetherNet negotiation fails before spawn
    c.on('close', () => {
      if (c !== this.client) return;
      if (this.connected) this._dropped('Connection closed', false);
      else this.emit('_error', new Error('Connection closed before spawn'));
    });
  }

  /** The live connection ended - tell the bridge, then reconnect unless it was a manual /leave or a ban. */
  _dropped(reason, noRetry) {
    this.connected = false;
    this._stopKeepAlive();
    if (this.openContainer) { const closed = this.openContainer; this.openContainer = null; this.emit('containerClose', { container: closed, server: true }); }
    this.emit('down', reason);
    if (!this.wantOnline) return;
    if (noRetry) {
      this.wantOnline = false;
      this.emit('gaveup', `${reason} - not retrying (ban / whitelist)`);
      return;
    }
    this._scheduleReconnect(reason);
  }

  _scheduleReconnect(reason) {
    if (!this.wantOnline) return;
    const n = ++this.reconnectTries;
    if (n > MAX_RECONNECTS) {
      this.wantOnline = false;
      this.emit('gaveup', `Gave up after ${MAX_RECONNECTS} reconnect attempts (last: ${clip(reason, 160)})`);
      return;
    }
    const delay = Math.min(60_000, 5000 * n);
    this._info(`Reconnect ${delay / 1000}s me (try ${n}/${MAX_RECONNECTS}) - ${clip(reason, 160)}`, '🔁', true);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(async () => {
      if (!this.wantOnline) return;
      this._auto = true;
      try {
        await this._smartConnect();
        this.reconnectTries = 0;
      } catch (e) {
        if (e.code === 'CONNECT_ABORTED' || !this.wantOnline) return;
        const banned = e.code === 'KICKED' && NO_RETRY_KICK.test(String(e.message));
        const hard = banned || e.code === 'AUTH_TIMEOUT' || (isFatal(e) && !['KICKED', 'VERSION_MISMATCH'].includes(e.code));
        if (hard) {
          this.wantOnline = false;
          this.emit('gaveup', `Reconnect stopped: ${clip(e)}`);
          return;
        }
        this._scheduleReconnect(clip(e));
      } finally {
        this._auto = false;
      }
    }, delay);
  }

  // ── Keep-alive: the server expects player_auth_input every tick ───────────

  _startKeepAlive() {
    this._stopKeepAlive();
    this._clientTick = 0n;
    this._inputTimer = setInterval(() => this._sendAuthInput(), INPUT_TICK_MS);
    if (!this._isAtLeast('1.20.81')) {
      this._tickTimer = setInterval(() => {
        try { this.client?.queue('tick_sync', { request_time: BigInt(Date.now()), response_time: 0n }); } catch { /* best effort */ }
      }, TICK_SYNC_MS);
    }
    this._sendAuthInput();
  }

  _stopKeepAlive() {
    clearInterval(this._inputTimer); this._inputTimer = null;
    clearInterval(this._tickTimer); this._tickTimer = null;
  }

  _sendAuthInput() {
    if (!this.connected || !this.client || !this._isAtLeast('1.21.80')) return;
    const { pitch, yaw } = this.rot;
    const pending = this._pendingFrames.shift() || {};
    const inputData = { ...(pending.inputData || {}) };
    if (this._teleportAck) { inputData.handled_teleport = true; this._teleportAck = false; }
    const zero2 = { x: 0, z: 0 };
    try {
      const payload = {
        pitch, yaw,
        position: this.pos,
        move_vector: zero2,
        head_yaw: yaw,
        input_data: inputData,
        input_mode: 'mouse',
        play_mode: 'normal',
        interaction_model: 'crosshair',
        interact_rotation: { x: pitch, z: yaw },
        tick: this._clientTick++,
        delta: { x: 0, y: 0, z: 0 },
        analogue_move_vector: zero2,
        camera_orientation: this._camera(pitch, yaw),
        raw_move_vector: zero2,
      };
      if (pending.transaction) payload.transaction = pending.transaction;
      if (pending.itemStackRequest) payload.item_stack_request = pending.itemStackRequest;
      if (pending.blockAction) payload.block_action = pending.blockAction;
      this.client.queue('player_auth_input', payload);
    } catch { /* connection closing - the close handler deals with it */ }
  }

  _camera(pitch, yaw) {
    const p = pitch * Math.PI / 180; const y = yaw * Math.PI / 180; const cp = Math.cos(p);
    return { x: -Math.sin(y) * cp, y: -Math.sin(p), z: Math.cos(y) * cp };
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  _resetPlayState() {
    this.pos = { x: 0, y: 80, z: 0 };
    this.rot = { pitch: 0, yaw: 0 };
    this.runtimeId = null;
    this._originUuid = randomUUID();
    this._clientTick = 0n;
    this._teleportAck = false;
    this._hasCorrection = false;
    this._lastCorrection = null;
    this.inventory = { slots: [], heldSlot: 0 };
    this.health = null;               // minecraft:health (null = server hasn't told us yet)
    this.dead = false;
    this._respawnInfo = null;
    this.openContainer = null;
    this._pendingFrames = [];
    this._nextRequestId = -1;
    this._lock = Promise.resolve();
  }

  _destroyClient() {
    this._stopKeepAlive();
    if (this.client) {
      try { this.client.removeAllListeners(); } catch { /* ignore */ }
      try { this.client.on('error', () => {}); } catch { /* ignore */ }   // late errors from a closed client must not crash us
      try { this.client.close(); } catch { /* ignore */ }
      this.client = null;
    }
  }

  /**
   * Console always; Discord only when it's worth it:
   *  - dedupe=true  : error-type line (the Discord layer shows an identical line once, not on every retry)
   *  - progress line: hidden during automatic reconnects (only errors + the final result matter there)
   */
  _info(text, emoji, dedupe = false) {
    console.log(`[${this.name}] ${text}`);
    if (this._auto && !dedupe) return;
    this.emit('log', { emoji: emoji || pickEmoji(text), text, dedupe });
  }

  /** Discord note - throttled per kind (60s); repeats across retries are collapsed by the Discord layer. */
  _report(kind, emoji, text, force = false) {
    const now = Date.now();
    if (!force && now - (this._reportAt[kind] || 0) < 60_000) return;
    this._reportAt[kind] = now;
    console.log(`[${this.name}] ${text}`);
    this.emit('log', { emoji, text, dedupe: !force });
  }

  _isAtLeast(min) {
    const parse = (v) => String(v).split('.').map((p) => Number.parseInt(p, 10) || 0);
    const a = parse(this.activeVersion || FALLBACK_VERSION); const b = parse(min);
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
    }
    return true;
  }

  _reason(v, fallback) {
    if (typeof v === 'string' && v.trim()) return v;
    if (!v || typeof v !== 'object') return fallback;
    for (const k of [v.message, v.filtered_message, v.reason, v.error]) {
      if (typeof k === 'string' && k.trim() && k !== 'unknown') return k;
    }
    return fallback;
  }

  _same(a, b) { return a != null && b != null && String(a) === String(b); }
  _tick(v) { try { return v == null ? null : (typeof v === 'bigint' ? v : BigInt(v)); } catch { return null; } }
  _i64(v) {
    if (Array.isArray(v)) return BigInt.asIntN(64, (BigInt(v[0]) << 32n) | BigInt.asUintN(32, BigInt(v[1])));
    return BigInt.asIntN(64, typeof v === 'bigint' ? v : BigInt(v));
  }
  _fin(v) { return Number.isFinite(Number(v?.x)) && Number.isFinite(Number(v?.y)) && Number.isFinite(Number(v?.z)); }
  _vec3(v, fb) {
    const n = (x, d) => (Number.isFinite(Number(x)) ? Number(x) : d);
    return { x: n(v?.x, fb.x), y: n(v?.y, fb.y), z: n(v?.z, fb.z) };
  }
  _dist2(a, b) {
    if (!this._fin(a) || !this._fin(b)) return Infinity;
    return (a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2;
  }
  _isBogusOrigin(p) {
    if (!this._fin(p) || !this._fin(this.pos)) return false;
    return Math.abs(p.x) < 8 && Math.abs(p.z) < 8 && (Math.abs(this.pos.x) > 1000 || Math.abs(this.pos.z) > 1000);
  }
  _isPlausibleCorrection(p) {
    if (!this._fin(p) || this._isBogusOrigin(p)) return false;
    return this._dist2(p, this.pos) < 128 * 128;
  }
  _isStaleMove(p) {
    const c = this._lastCorrection;
    if (!this._hasCorrection || !c) return false;
    const tick = this._tick(p.tick);
    if (tick !== null && c.tick !== null && tick <= c.tick) return true;
    const age = Date.now() - c.at;
    const d = this._dist2(p.position, c.pos);
    return age < 3000 && d > 0.25 && d < 64;
  }
}

module.exports = { Bot, isFatal };
