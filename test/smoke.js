'use strict';
// Offline checks for the parts that matter: cycle logic, transport swap, 26.70 protocol override, chat formatting.
// Run: node test/smoke.js   (no network, no Discord, no Microsoft account needed)
const assert = require('assert');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const bedrock = require('bedrock-protocol');
const resolver = require('../src/version_resolver');
const { Bot } = require('../src/bot');

const tmp = path.join(os.tmpdir(), `bsb-test-${process.pid}`);
const fresh = (n = 't') => { const b = new Bot(n, tmp); b.server = { address: '127.0.0.1', port: 19132 }; b.wantOnline = true; return b; };
const fail = (msg, extra = {}) => Object.assign(new Error(msg), extra);
let passed = 0;
const ok = (name) => { passed++; console.log(`  ✓ ${name}`); };

async function main() {
  const map = resolver.getSupportedMap();

  // 1) 26.70 = protocol 2259 > newest known table -> libraryOutdated, newest packets, server protocol advertised
  {
    const m = resolver.mapToSupported(map, { version: '26.70', protocol: 2259 });
    assert.strictEqual(m.libraryOutdated, true);
    assert.ok(map[m.version] < 2259);
    const b = fresh();
    const plan = b._planVersion({ address: 'x', port: 1, map, probe: { transportLayer: 2, protocol: 2259, version: '26.70' }, udp: null });
    assert.strictEqual(plan.primary, m.version);
    assert.strictEqual(b.versionInfo.protocol, 2259);
    assert.strictEqual(b.versionInfo.libraryOutdated, true);
    ok('26.70 server (protocol 2259) is recognised as newer than the packet tables');
  }

  // 2) the override really lands on client.options.protocolVersion (stubbed library client)
  {
    const created = [];
    const orig = bedrock.createClient;
    bedrock.createClient = (opts) => {
      const c = new EventEmitter();
      c.options = { ...opts, protocolVersion: map[opts.version] };
      c.queue = () => {}; c.write = () => {}; c.close = () => {};
      created.push(c);
      setImmediate(() => { c.emit('session', { name: 'T', xuid: '1', uuid: 'u' }); c.profile = { name: 'T', xuid: '1', uuid: 'u' }; c.emit('packet', {}); c.emit('spawn'); });
      return c;
    };
    const b = fresh();
    b.versionInfo = { active: '1.26.60', protocol: 2259, libraryOutdated: true };
    await b._connectOnce({ version: '1.26.60', resolvedHost: '127.0.0.1', address: 'x', port: 19132, transport: 'raknet', answerMs: 2000 });
    assert.strictEqual(created[0].options.protocolVersion, 2259);
    assert.strictEqual(b.connected, true);
    assert.strictEqual(b.transport, 'raknet');
    b._stopKeepAlive();
    bedrock.createClient = orig;
    ok('protocol override 2259 is applied to the client (26.70 joins)');
  }

  // 3) RakNet silent -> NO_ANSWER -> swap to NetherNet inside cycle 1
  {
    const b = fresh();
    const calls = [];
    b._runVersionAttempts = async ({ transport }) => {
      calls.push(transport);
      if (transport === 'raknet') throw fail('No answer: server never replied over UDP', { code: 'NO_ANSWER' });
    };
    const swaps = [];
    b.on('log', (l) => swaps.push(l.text));
    await b._smartConnect();
    assert.deepStrictEqual(calls, ['raknet', 'nethernet']);
    assert.ok(swaps.some((t) => /NetherNet pe swap/.test(t)));
    ok('RakNet no-answer -> swaps to NetherNet in cycle 1');
  }

  // 4) both fail -> exactly 3 cycles (6 attempts), then ALL_CYCLES_FAILED
  {
    const b = fresh();
    const calls = [];
    b._runVersionAttempts = async ({ transport }) => { calls.push(transport); throw fail('No answer', { code: 'NO_ANSWER' }); };
    const t0 = Date.now();
    await assert.rejects(b._smartConnect(), (e) => e.code === 'ALL_CYCLES_FAILED' && /All 3 cycles failed/.test(e.message));
    assert.strictEqual(calls.length, 6);
    assert.deepStrictEqual(calls, ['raknet', 'nethernet', 'raknet', 'nethernet', 'raknet', 'nethernet']);
    assert.ok(Date.now() - t0 >= 8500, 'cycle back-off (3s + 6s) was applied');
    ok('3 full cycles run, then it gives up with both errors');
  }

  // 5) kick = fatal, never swaps
  {
    const b = fresh();
    const calls = [];
    b._runVersionAttempts = async ({ transport }) => { calls.push(transport); throw fail('Kicked: You are banned', { code: 'KICKED' }); };
    await assert.rejects(b._smartConnect(), (e) => e.code === 'KICKED');
    assert.deepStrictEqual(calls, ['raknet']);
    ok('kick/ban stops immediately (no transport swap)');
  }

  // 6) NetherNet HTTP 404 -> dropped from later cycles
  {
    const b = fresh();
    const calls = [];
    b._runVersionAttempts = async ({ transport }) => {
      calls.push(transport);
      if (transport === 'nethernet') throw fail('NetherNet signalling rejected: HTTP 404');
      throw fail('No answer', { code: 'NO_ANSWER' });
    };
    await assert.rejects(b._smartConnect());
    assert.deepStrictEqual(calls, ['raknet', 'nethernet', 'raknet', 'raknet']);
    ok('plain RakNet server: NetherNet 404 -> only RakNet is retried');
  }

  // 7) server announces NetherNet -> NetherNet goes first; cached transport also goes first
  {
    const b = fresh();
    assert.deepStrictEqual(b._planOrder({ address: 'a', port: 1, probe: { transportLayer: 2 }, udp: null }), ['nethernet', 'raknet']);
    assert.deepStrictEqual(b._planOrder({ address: 'a', port: 1, probe: null, udp: { version: '1.26.60' } }), ['raknet', 'nethernet']);
    ok('transport order: NetherNet first only when the server announces it');
  }

  // 8) a real NO_ANSWER from _connectOnce (session ok, server silent)
  {
    const orig = bedrock.createClient;
    bedrock.createClient = (opts) => {
      const c = new EventEmitter(); c.options = { ...opts }; c.queue = () => {}; c.close = () => {};
      setImmediate(() => c.emit('session', { name: 'T' }));
      return c;
    };
    const b = fresh();
    b.versionInfo = { active: '1.26.60', protocol: null, libraryOutdated: false };
    await assert.rejects(
      b._connectOnce({ version: '1.26.60', resolvedHost: '127.0.0.1', address: 'x', port: 19132, transport: 'raknet', answerMs: 300 }),
      (e) => e.code === 'NO_ANSWER' && e.reached === false,
    );
    bedrock.createClient = orig;
    ok('silent server -> NO_ANSWER after the answer window');
  }

  // 9) leave() aborts a pending connect
  {
    const b = fresh();
    b._runVersionAttempts = () => new Promise((_, rej) => b.once('_abortConnect', () => rej(fail('x', { code: 'CONNECT_ABORTED' }))));
    const p = b._smartConnect();
    await new Promise((r) => setTimeout(r, 200));
    await b.leave();
    await assert.rejects(p, (e) => e.code === 'CONNECT_ABORTED');
    ok('/leave cancels a connect in progress');
  }

  // 10) Microsoft login env-var roundtrip (dump -> wipe -> restore)
  {
    const fs = require('fs');
    process.env.AUTH_DIR = path.join(tmp, 'auth');
    delete require.cache[require.resolve('../src/store')];
    delete require.cache[require.resolve('../src/auth_cache_sync')];
    const sync = require('../src/auth_cache_sync');
    const { ROOT } = require('../src/store');
    fs.mkdirSync(path.join(ROOT, 'bot-1', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(ROOT, 'bot-1', 'a_live-cache.json'), '{"t":1}');
    fs.writeFileSync(path.join(ROOT, 'bot-1', 'sub', 'b.json'), '{"t":2}');
    const d = sync.dumpToEnvValue('bot-1');
    assert.strictEqual(d.envVar, 'MC_AUTH_CACHE_B64_BOT_1');
    fs.rmSync(path.join(ROOT, 'bot-1'), { recursive: true });
    process.env[d.envVar] = d.value;
    assert.strictEqual(sync.restoreFromEnv('bot-1', () => {}), true);
    assert.strictEqual(fs.readFileSync(path.join(ROOT, 'bot-1', 'sub', 'b.json'), 'utf8'), '{"t":2}');
    assert.strictEqual(sync.restoreFromEnv('bot-1', () => {}), false);   // disk pe hai -> overwrite nahi
    ok('Microsoft login env var: dump -> restore roundtrip (disk wale newer token overwrite nahi hote)');
  }

  // 11) Bot.login(): library authenticate() reused with the SAME options as a join
  {
    const auth = require('bedrock-protocol/src/client/auth');
    const orig = auth.authenticate;
    let seen;
    auth.authenticate = (client, options) => {
      seen = options;
      options.onMsaCode({ message: 'Open https://microsoft.com/link code XYZ' });
      assert.ok(client.clientX509 && client.clientX509.length > 100);
      setImmediate(() => client.emit('session', { name: 'Gamer', uuid: 'u1', xuid: 2535 }));
    };
    const b = fresh('loginbot');
    const msa = []; b.on('msa', (t) => msa.push(t));
    const p = await b.login();
    assert.deepStrictEqual(p, { xuid: '2535', uuid: 'u1', name: 'Gamer' });
    assert.strictEqual(seen.username, 'loginbot');
    assert.strictEqual(seen.profilesFolder, b.authDir);
    assert.strictEqual(seen.offline, false);
    assert.ok(/XYZ/.test(msa[0]));
    // failure path
    auth.authenticate = (client) => setImmediate(() => client.onConnectionError(new Error('XSTS 2148916233')));
    await assert.rejects(fresh('x').login(), /2148916233/);
    auth.authenticate = orig;
    ok('/login: same authenticate()/cache folder as join, profile returned, errors propagate');
  }

  // 12) explain(): friendly cause + hint
  {
    const { explain } = require('../src/explain');
    assert.match(explain(fail('x', { code: 'NO_ANSWER' })).title, /UDP/);
    assert.match(explain(fail('NetherNet no packet', { code: 'NO_ANSWER' })).title, /NetherNet/);
    assert.match(explain(fail('XSTS 2148916238')).title, /under-18/);
    assert.match(explain(fail('Kicked: You are not whitelisted', { code: 'KICKED' })).title, /whitelisted/);
    assert.match(explain(fail('getaddrinfo ENOTFOUND foo')).title, /DNS/);
    assert.match(explain(fail('NetherNet signalling rejected: HTTP 401')).title, /identity/);
    ok('explain(): login/join errors -> emoji + title + fix hint');
  }

  // 13) Boar (BattlePie / DonutSMP) latency fix: replies are scaled to nanoseconds, for EVERY bot instance
  {
    const mk = (n) => {
      const b = fresh(n); const c = new EventEmitter(); const out = [];
      c.write = (name, params) => out.push({ name, params }); c.queue = () => {}; c.close = () => {};
      b.client = c; b._wireEvents();
      return { b, c, out };
    };
    const one = mk('boar1'); const two = mk('boar2'); const three = mk('boar3');
    for (const x of [one, two, three]) x.c.emit('network_stack_latency', { timestamp: 123456n, needs_response: 1 });
    for (const x of [one, two, three]) {
      assert.strictEqual(x.out[0].name, 'network_stack_latency');
      assert.strictEqual(x.out[0].params.timestamp, 123456n * 1_000_000n);
      assert.strictEqual(x.out[0].params.needs_response, 0);
    }
    one.c.emit('network_stack_latency', { timestamp: 99n, needs_response: 0, from_server: false });
    assert.strictEqual(one.out[1].params.timestamp, 99_000_000n, 'replies even without needs_response (reference behaviour)');
    const { createSerializer } = require('bedrock-protocol/src/transforms/serializer');
    createSerializer('1.26.60').createPacketBuffer({ name: 'network_stack_latency', params: one.out[0].params });   // valid on the wire
    ok('Boar fix: latency replies x1,000,000 on every bot (bot1/bot2/bot3), packet encodes');
  }

  console.log(`\n${passed} checks passed`);
  process.exit(0);
}

main().catch((e) => { console.error('\nFAILED:', e); process.exit(1); });
