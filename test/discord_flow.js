'use strict';
// Discord ko mock karke poora flow check: /login, same-account safety, join-fail logs, chat bridge.
// Run: node test/discord_flow.js   (no token / network needed)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

process.env.AUTH_DIR = path.join(os.tmpdir(), `bsb-flow-${process.pid}`);
process.env.DISCORD_TOKEN = 'x';
fs.mkdirSync(process.env.AUTH_DIR, { recursive: true });

// ---- fake discord.js (builders/enums stay real) ----
const real = require('discord.js');
const handlers = {};
const channels = new Map();
const sent = [];
const putBodies = [];
const mkChannel = (id) => { const c = { id, send: async (m) => { sent.push({ id, m }); return {}; } }; channels.set(id, c); return c; };
class FakeClient {
  constructor() { this.user = { tag: 'bot#1' }; this.application = { id: '1' }; this.channels = { cache: new Map(), fetch: async (id) => channels.get(id) }; }
  on(e, f) { (handlers[e] ||= []).push(f); return this; }
  once(e, f) { return this.on(e, f); }
  async login() {}
}
class FakeREST { setToken() { return this; } async put(_r, { body }) { putBodies.push(body); } }
const fake = { ...real, Client: FakeClient, REST: FakeREST };
const key = require.resolve('discord.js');
require.cache[key] = { id: key, filename: key, loaded: true, exports: fake };

const { Bot } = require('../src/bot');
const { startDiscord } = require('../src/discord');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const flat = (m) => (typeof m === 'string' ? m : [m.content, ...(m.embeds || []).map((e) => [e.title, e.description, ...(e.fields || []).map((f) => `${f.name}: ${f.value}`)].filter(Boolean).join('\n'))].filter(Boolean).join('\n'));
const text = (id) => sent.filter((s) => s.id === id).map((s) => flat(s.m)).join('\n');
const files = (id) => sent.filter((s) => s.id === id && s.m.files).flatMap((s) => s.m.files);
const replies = [];
const interaction = (commandName, channelId, opts = {}) => ({
  isAutocomplete: () => false, isChatInputCommand: () => true, commandName, channelId,
  channel: { id: channelId }, member: null, replied: false, deferred: false,
  options: { getString: (n) => opts[n] ?? null, getInteger: (n) => opts[n] ?? null, getChannel: () => null },
  reply: async (x) => { replies.push({ commandName, x }); },
});
const run = async (i) => { for (const f of handlers.interactionCreate) await f(i); await sleep(30); };
let passed = 0; const ok = (n) => { passed++; console.log(`  ✓ ${n}`); };

(async () => {
  mkChannel('LOG'); mkChannel('C1'); mkChannel('C2');
  // Microsoft login stub: bot1 + bot2 sign in with the SAME account
  const inst = {};
  Bot.prototype.login = async function () {
    inst[this.name] = this;
    this.emit('msa', 'Open https://microsoft.com/link and enter code ABCD1234');
    fs.mkdirSync(this.authDir, { recursive: true });
    fs.writeFileSync(path.join(this.authDir, 'tok_live-cache.json'), '{"t":"secret"}');
    this.profile = { xuid: '2535400000000001', uuid: 'u', name: 'AliceGamer' };
    return this.profile;
  };

  await startDiscord();
  await sleep(20);
  for (const f of handlers.clientReady) await f();
  assert.ok(putBodies[0].some((c) => c.name === 'login') && putBodies[0].some((c) => c.name === 'setlogchannel'));
  ok('slash commands registered (incl. /login)');

  await run(interaction('setlogchannel', 'LOG'));
  assert.ok(/LOG/.test(replies.at(-1).x));
  ok('/setlogchannel');

  // /login in an UNLINKED channel creates + links the season to that channel
  await run(interaction('login', 'C1'));                       // no name -> refused
  assert.ok(/linked nahi/.test(replies.at(-1).x.content));
  await run(interaction('login', 'C1', { name: 'bot1' }));
  await sleep(1800);
  assert.ok(/login shuru/.test(replies.at(-1).x));
  assert.ok(/ABCD1234/.test(text('C1')) && /ABCD1234/.test(text('LOG')), 'login code goes to season channel AND log channel');
  assert.ok(/login ho gaya\nAccount: \*\*AliceGamer\*\*/.test(text('C1')), text('C1'));
  const f = files('LOG');
  assert.ok(f.length === 1 && /MC_AUTH_CACHE_B64_BOT1/.test(f[0].name), 'env string file sent to log channel right after login');
  const st = JSON.parse(fs.readFileSync(path.join(process.env.AUTH_DIR, 'sessions.json'), 'utf8'));
  assert.strictEqual(st.sessions.bot1.channelId, 'C1');
  assert.strictEqual(st.sessions.bot1.account.name, 'AliceGamer');
  ok('/login: channel linked to season, code in channel+logs, env string file in log channel, account saved');

  // same account on a second season -> blocked + its login wiped
  await run(interaction('login', 'C2', { name: 'bot2' }));
  await sleep(1800);
  assert.ok(/season \*\*bot1\*\* se already linked/.test(text('C2')), text('C2'));
  assert.ok(!fs.existsSync(path.join(process.env.AUTH_DIR, 'bot2')), 'bot2 auth wiped');
  assert.ok(fs.existsSync(path.join(process.env.AUTH_DIR, 'bot1')), 'bot1 auth untouched');
  const st2 = JSON.parse(fs.readFileSync(path.join(process.env.AUTH_DIR, 'sessions.json'), 'utf8'));
  assert.strictEqual(st2.sessions.bot2.account, null);
  ok('same Microsoft account on 2 seasons is blocked (2nd login wiped, 1st untouched)');

  // re-login of the SAME season with the same account is fine
  sent.length = 0;
  await run(interaction('login', 'C1'));
  await sleep(1800);
  assert.ok(/login ho gaya/.test(text('C1')));
  ok('re-login of the same season is allowed');

  // join-time safety: bot2 joins a server and turns out to be the same account (e.g. same env blob pasted twice)
  sent.length = 0;
  let left = false;
  inst.bot2.leave = async () => { left = true; };
  inst.bot2.emit('profile', { xuid: '2535400000000001', name: 'AliceGamer', uuid: 'u' });
  await sleep(1800);
  assert.ok(left && /season \*\*bot1\*\* se already linked/.test(text('C2')) && /already linked/.test(text('LOG')));
  ok('join-time same-account check disconnects the duplicate season');

  // join failure -> clean per-transport explanation in channel AND log channel
  sent.length = 0;
  Bot.prototype.join = async function () {
    throw Object.assign(new Error('All 3 cycles failed'), {
      code: 'ALL_CYCLES_FAILED',
      errors: {
        raknet: Object.assign(new Error('No answer from x:19132 - the server never replied over UDP'), { code: 'NO_ANSWER' }),
        nethernet: new Error('NetherNet signalling rejected: HTTP 404'),
      },
    });
  };
  await run(interaction('join', 'C1', { address: 'play.example.com', port: 19132 }));
  await sleep(1800);
  for (const id of ['C1', 'LOG']) {
    const t = text(id);
    assert.ok(/join fail \(saare cycles khatam\)/.test(t) && /\*\*RakNet\*\* - Server ne UDP pe answer nahi diya/.test(t) && /\*\*NetherNet\*\* - Server pe NetherNet endpoint nahi/.test(t) && /💡/.test(t), `${id}: ${t}`);
  }
  const failBox = sent.filter((x) => x.id === 'C1').flatMap((x) => x.m.embeds || []).find((e) => /join fail/.test(e.title));
  assert.ok(failBox && failBox.color === 0xED4245, 'join failure is a red highlighted box');
  ok('join failure -> clean emoji explanation per transport in channel + log channel, red box');

  // same error on every retry -> printed once; success prints one summary; new/other errors still print
  sent.length = 0;
  const bot1 = inst.bot1;
  const fail = (n) => bot1.emit('log', { emoji: '📡', text: `RakNet fail (cycle ${n}/3) - Server ne UDP pe answer nahi diya\n💡 hint\n🧾 No answer from x:19132`, dedupe: true });
  fail(1); fail(2); fail(3); fail(1);
  bot1.emit('log', { emoji: '🔄', text: 'Reconnect 5s me (try 1/8) - Connection closed', dedupe: true });
  bot1.emit('log', { emoji: '🔄', text: 'Reconnect 10s me (try 2/8) - Connection closed', dedupe: true });
  bot1.emit('log', { emoji: '🚫', text: 'Kicked: whitelist', dedupe: true });
  await sleep(1800);
  const lg = text('LOG');
  assert.strictEqual((lg.match(/RakNet fail/g) || []).length, 1, lg);
  assert.strictEqual((lg.match(/Reconnect/g) || []).length, 1, lg);
  assert.ok(/Kicked: whitelist/.test(lg), 'a different error still prints');
  sent.length = 0;
  bot1.emit('spawn');
  await sleep(1800);
  assert.ok(/retries ke dauran 4 repeat error messages hide kiye/.test(text('LOG')), text('LOG'));
  sent.length = 0; fail(1);
  await sleep(1800);
  assert.strictEqual((text('LOG').match(/RakNet fail/g) || []).length, 1, 'after a success the same error prints again');
  // progress lines are silent during AUTOMATIC reconnects, errors are not
  const seen = []; bot1.on('log', (l) => seen.push(l.text));
  bot1._auto = true; bot1._info('Plan: RakNet'); bot1._info('RakNet fail x', '📡', true); bot1._auto = false; bot1._info('Plan: manual');
  assert.deepStrictEqual(seen, ['RakNet fail x', 'Plan: manual']);
  ok('repeat errors print once per retry storm (+ one summary on success); auto-reconnect hides progress lines');

  // chat bridge both ways
  const live = [];
  Bot.prototype.isOnline = function () { return this.name === 'bot1'; };
  Bot.prototype.send = function (t) { live.push([this.name, t]); };
  const reacts = [];
  const msg = (content, channelId) => ({ author: { bot: false }, content, channelId, member: null, react: async (e) => reacts.push(e), reply: async (x) => replies.push({ x }) });
  for (const f2 of handlers.messageCreate) await f2(msg('/gamemode creative\nhello world', 'C1'));
  assert.deepStrictEqual(live, [['bot1', '/gamemode creative'], ['bot1', 'hello world']]);
  assert.ok(reacts.includes('✅'));
  for (const f2 of handlers.messageCreate) await f2(msg('hi', 'C2'));         // bot2 offline
  assert.ok(reacts.includes('❌'));
  ok('Discord -> game bridge (commands/chat raw, offline bot rejected)');

  // bot log lines -> log channel (clean, emoji, season name)
  sent.length = 0;
  inst.bot1.emit('log', { emoji: '🧭', text: 'Plan: RakNet → NetherNet · version 1.26.60 (udp-ping)' });
  inst.bot1._info('Spawned (+812ms) via NetherNet');
  await sleep(1800);
  assert.ok(/🧭 bot1\nPlan: RakNet → NetherNet/.test(text('LOG')), text('LOG'));
  assert.ok(/✅ bot1\nSpawned/.test(text('LOG')));
  const boxes = sent.filter((x) => x.id === 'LOG').flatMap((x) => x.m.embeds || []);
  assert.ok(boxes.every((e) => e.timestamp && typeof e.color === 'number'), 'bot log lines are coloured boxes');
  assert.strictEqual(boxes.find((e) => e.title === '🧭 bot1').color, 0x5865F2);
  assert.strictEqual(boxes.find((e) => e.title === '✅ bot1').color, 0x57F287);
  ok('bot log lines reach the log channel with emoji + season name');

  // game -> Discord chat (formatting, action-bar spam skipped, @everyone cannot ping via allowedMentions)
  sent.length = 0;
  inst.bot1.emit('chat', { type: 'chat', sender: 'Steve', message: 'hi all', parameters: [] });
  inst.bot1.emit('chat', { type: 'tip', sender: '', message: 'actionbar spam', parameters: [] });
  inst.bot1.emit('chat', { type: 'translation', sender: '', message: '%chat.type.text', parameters: ['Alex', 'yo'] });
  await sleep(1800);
  assert.strictEqual(text('C1'), '**Steve**: hi all\n**Alex**: yo');
  ok('game -> Discord chat bridge (tip/actionbar skipped, translation chat decoded)');

  console.log(`\n${passed} checks passed`);
  process.exit(0);
})().catch((e) => { console.error('\nFAILED:', e); process.exit(1); });
