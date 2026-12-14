'use strict';
// /guiclick, /setguilog, /guilog, GUI filter + suggestions. Fake client; every packet the bot queues is
// encoded with the REAL bedrock-protocol 1.26.60 serializer, so a wrong packet shape fails here.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

process.env.AUTH_DIR = path.join(os.tmpdir(), `bsb-gui-${process.pid}`);
process.env.DISCORD_TOKEN = 'x';
fs.mkdirSync(process.env.AUTH_DIR, { recursive: true });

const real = require('discord.js');
const handlers = {}; const channels = new Map(); const sent = [];
const mkChannel = (id) => { const c = { id, send: async (m) => { sent.push({ id, m }); return {}; } }; channels.set(id, c); return c; };
class FakeClient {
  constructor() { this.user = { tag: 't' }; this.application = { id: '1' }; this.guilds = { cache: new Map() }; this.channels = { cache: new Map(), fetch: async (id) => channels.get(id) }; }
  on(e, f) { (handlers[e] ||= []).push(f); return this; }
  once(e, f) { return this.on(e, f); }
  async login() {}
}
class FakeREST { setToken() { return this; } async put() {} }
const key = require.resolve('discord.js');
require.cache[key] = { id: key, filename: key, loaded: true, exports: { ...real, Client: FakeClient, REST: FakeREST } };

const { Bot } = require('../src/bot');
const inst = {};
const origReset = Bot.prototype._resetPlayState;
Bot.prototype._resetPlayState = function () { inst[this.name] = this; return origReset.call(this); };
const { startDiscord } = require('../src/discord');
const { createSerializer } = require('bedrock-protocol/src/transforms/serializer');
const ser = createSerializer('1.26.60');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const flat = (m) => (typeof m === 'string' ? m : [m.content, ...(m.embeds || []).map((e) => [e.title, e.description, ...(e.fields || []).map((f) => `${f.name}: ${f.value}`)].filter(Boolean).join('\n'))].filter(Boolean).join('\n'));
const text = (id) => sent.filter((s) => s.id === id).map((s) => flat(s.m)).join('\n');
let passed = 0; const ok = (n) => { passed++; console.log(`  ✓ ${n}`); };

// ── items (schema-valid, decoded shape) ──
const item = (nid, name, count = 1, stack = 7) => ({
  network_id: nid, count, metadata: 0, has_stack_id: 1, stack_id: stack, block_runtime_id: 0,
  extra: { has_nbt: name ? 1 : 0, nbt: name ? { version: 1, nbt: { type: 'compound', name: '', value: { display: { type: 'compound', value: { Name: { type: 'string', value: name } } } } } } : undefined, can_place_on: [], can_destroy: [] },
});
const EMPTY = { network_id: 0 };

// ── discord fakes ──
const replies = []; const followUps = [];
const interaction = (commandName, channelId, opts = {}) => {
  const i = {
    isAutocomplete: () => false, isChatInputCommand: () => true, commandName, channelId, channel: { id: channelId }, member: null,
    replied: false, deferred: false,
    options: { getString: (n) => opts[n] ?? null, getInteger: (n) => opts[n] ?? null, getBoolean: (n) => opts[n] ?? null, getChannel: () => null },
    reply: async (x) => { i.replied = true; replies.push(x); },
    deferReply: async () => { i.deferred = true; },
    editReply: async (x) => { replies.push(x); },
    followUp: async (x) => { followUps.push(x); },
  };
  return i;
};
const auto = (commandName, channelId, focusedValue, opts = {}) => {
  let out = null;
  return {
    isAutocomplete: () => true, commandName, channelId, options: { getFocused: () => ({ name: 'slot', value: focusedValue }), getString: (n) => opts[n] ?? null },
    respond: async (c) => { out = c; }, get out() { return out; },
  };
};
const run = async (i) => { for (const f of handlers.interactionCreate) await f(i); await sleep(30); };

(async () => {
  mkChannel('C1'); mkChannel('GL');
  await startDiscord(); await sleep(20);
  for (const f of handlers.clientReady) await f();
  await run(interaction('newseason', 'C1', { name: 'bot1' }));
  await run(interaction('setguilog', 'GL'));
  assert.ok(/GL/.test(replies.at(-1)));
  ok('/setguilog sets the shared GUI log channel');

  // fake connected client wired through the REAL event handlers
  const bot = inst.bot1;
  const fake = new EventEmitter();
  const queued = []; const encErrors = []; let onQueue = () => {};
  fake.username = 'bot1';
  fake.queue = (name, params) => {
    queued.push({ name, params });
    try { ser.createPacketBuffer({ name, params }); } catch (e) { encErrors.push(`${name}: ${e.message.slice(0, 160)}`); }
    onQueue(name, params);
  };
  fake.close = () => {}; fake.write = () => {};
  bot.client = fake; bot.connected = true; bot.activeVersion = '1.26.60'; bot.runtimeId = 1n;
  bot._wireEvents();

  const inv = Array.from({ length: 36 }, () => EMPTY);
  inv[4] = item(7, '§6Server Selector', 1, 11); inv[12] = item(9, '§a✨ Menu Book', 2, 12);
  fake.emit('inventory_content', { window_id: 'inventory', input: inv, container: { container_id: 'hotbar_and_inventory' } });

  const guiItems = () => {
    const gui = Array.from({ length: 54 }, () => EMPTY);
    gui[13] = item(21, '§a✨ Sell All', 1, 31); gui[22] = item(22, '§c❌ Close', 1, 32);
    gui[0] = item(30, null, 1, 33);               // unnamed filler
    gui[4] = item(31, '§r ', 1, 34);              // colour code only -> blank
    gui[30] = item(32, '✨', 1, 35);               // emoji only -> blank
    return gui;
  };
  const openGui = (typeId = 'container', contentDelayMs = 0) => {
    fake.emit('container_open', { window_id: 3, window_type: typeId, runtime_entity_id: 0n, coordinates: { x: 0, y: 0, z: 0 } });
    const send = () => fake.emit('inventory_content', { window_id: 3, input: guiItems(), container: { container_id: 'container' } });
    if (contentDelayMs) setTimeout(send, contentDelayMs); else send();
  };

  // 1) GUI log = coloured box (like the screenshot): named slots only, real slot numbers, colours/emoji stripped, window info
  openGui();
  await sleep(1800);
  const gl = text('GL');
  const card = sent.filter((x) => x.id === 'GL').flatMap((x) => x.m.embeds || []).find((e) => /GUI opened/.test(e.title));
  assert.ok(card, gl);
  assert.strictEqual(card.title, 'GUI opened — bot1');
  assert.strictEqual(card.description, 'Slot **13**: Sell All\nSlot **22**: Close');
  assert.strictEqual(card.color, 0x5865F2);
  assert.strictEqual(card.fields[0].name, 'Window info');
  assert.strictEqual(card.fields[0].value, 'Type: `container` • Window ID: `3` • Total slots: 54');
  assert.ok(card.timestamp);
  assert.ok(!/Slot \*\*(0|4|30)\*\*|✨|❌|§/.test(gl), 'unnamed/emoji-only/colour codes must not show:\n' + gl);
  assert.ok(/🪟 GUI opened — slots <#GL> me dekho/.test(text('C1')));
  ok('GUI log is a box: title, named slots with real numbers, colour codes + emoji stripped, Window info field, timestamp');

  sent.length = 0;
  fake.emit('container_close', { window_id: 3, window_type: 'container', server: true });
  fake.emit('container_close', { window_id: 3, window_type: 'container', server: true });
  await sleep(1800);
  assert.strictEqual((text('GL').match(/GUI closed — bot1/g) || []).length, 1, text('GL'));
  assert.ok(queued.some((q) => q.name === 'container_close' && q.params.server === false), 'server close is ACKed');
  ok('"GUI closed" printed once, server close ACKed');

  // 2) slot suggestions: open GUI, filter by typing, inventory, last seen
  openGui(); await sleep(50);
  let a = auto('guiclick', 'C1', '', { action: 'gui' }); for (const f of handlers.interactionCreate) await f(a);
  assert.deepStrictEqual(a.out, [{ name: '13 · Sell All', value: 13 }, { name: '22 · Close', value: 22 }]);
  a = auto('guiclick', 'C1', 'sell', { action: 'gui' }); for (const f of handlers.interactionCreate) await f(a);
  assert.deepStrictEqual(a.out, [{ name: '13 · Sell All', value: 13 }]);
  a = auto('guiclick', 'C1', '', { action: 'inv' }); for (const f of handlers.interactionCreate) await f(a);
  assert.deepStrictEqual(a.out.map((c) => c.name), ['4 · Server Selector (hotbar)', '12 · Menu Book (inventory)']);
  ok('slot suggestions: GUI (named only, searchable) and inventory (real item names + hotbar/inventory)');
  fake.emit('container_close', { window_id: 3, window_type: 'container', server: true });
  a = auto('guiclick', 'C1', '', { action: 'gui' }); for (const f of handlers.interactionCreate) await f(a);
  assert.ok(a.out.length === 2 && /\(last seen\)/.test(a.out[0].name));
  ok('no GUI open -> suggestions from the last-seen GUI');

  // 3) /guiclick on a GUI whose content arrives late (slow network): waits, then clicks the right slot
  queued.length = 0;
  onQueue = (name, params) => {
    if (name === 'item_stack_request') setTimeout(() => fake.emit('item_stack_response', { responses: [{ status: 'ok', request_id: params.requests[0].request_id }] }), 30);
  };
  fake.emit('container_close', { window_id: 3, window_type: 'container', server: true });
  openGui('container', 900);
  const t0 = Date.now();
  await run(interaction('guiclick', 'C1', { action: 'gui', slot: 13 }));
  const dt = Date.now() - t0;
  assert.ok(/✅ \*\*bot1\*\*: clicked slot \*\*13\*\* \("Sell All"\)/.test(replies.at(-1)), replies.at(-1));
  assert.ok(dt >= 850 && dt < 3500, `took ${dt}ms`);
  const req = queued.find((q) => q.name === 'item_stack_request').params.requests[0];
  assert.strictEqual(req.actions[0].type_id, 'take');
  assert.strictEqual(req.actions[0].source.slot, 13);
  assert.strictEqual(req.actions[0].source.stack_id, 31);
  assert.strictEqual(req.actions[0].destination.slot_type.container_id, 'cursor');
  ok('/guiclick gui: waits for slow GUI content, then clicks the right slot (take -> cursor)');

  // 4) /guiclick has only action + slot + session now
  const { buildCommands } = require('../src/discord');
  const gc = buildCommands().find((c) => c.name === 'guiclick');
  assert.deepStrictEqual(gc.options.map((o) => o.name), ['action', 'slot', 'session']);
  ok('/guiclick options: action, slot, session (command / dryrun / delayms removed)');

  // 5) empty slot gives a clear error
  await run(interaction('guiclick', 'C1', { action: 'gui', slot: 40 }));
  assert.ok(/click failed — Slot 40 is empty/.test(replies.at(-1)));
  ok('empty slot gives a clear error');

  // 6) /guilog off / on (global and per season)
  sent.length = 0;
  await run(interaction('guilog', 'GL', { mode: 'off' }));
  fake.emit('container_close', { window_id: 3, window_type: 'container', server: true });
  openGui(); await sleep(1800);
  assert.strictEqual(text('GL'), '', 'nothing printed while off: ' + text('GL'));
  await run(interaction('guilog', 'GL', { mode: 'on', session: 'bot1' }));
  fake.emit('container_close', { window_id: 3, window_type: 'container', server: true });
  openGui(); await sleep(1800);
  assert.ok(/GUI opened — bot1/.test(text('GL')));
  await run(interaction('guilog', 'GL', { mode: 'on' }));
  assert.ok(/ON/.test(replies.at(-1)));
  ok('/guilog off stops printing, /guilog on session:bot1 / on brings it back');

  // 7) action:inv - hotbar item and a main-inventory item (moved to hotbar first)
  fake.emit('container_close', { window_id: 3, window_type: 'container', server: true });
  queued.length = 0;
  await run(interaction('guiclick', 'C1', { action: 'inv', slot: 4 }));
  assert.ok(/used inventory slot \*\*4\*\* "Server Selector"/.test(replies.at(-1)), replies.at(-1));
  assert.ok(['player_hotbar', 'mob_equipment', 'inventory_transaction'].every((n) => queued.some((q) => q.name === n)), queued.map((q) => q.name).join());
  onQueue = (name, params) => {
    if (name === 'player_auth_input' && params.item_stack_request) {
      const rid = params.item_stack_request.request_id;
      setTimeout(() => {
        fake.emit('inventory_slot', { window_id: 'inventory', slot: 0, item: inv[12] });
        fake.emit('inventory_slot', { window_id: 'inventory', slot: 12, item: EMPTY });
        fake.emit('item_stack_response', { responses: [{ status: 'ok', request_id: rid }] });
      }, 30);
    }
  };
  queued.length = 0;
  await run(interaction('guiclick', 'C1', { action: 'inv', slot: 12 }));
  assert.ok(/used inventory slot \*\*12\*\* "Menu Book" x2 \(moved to hotbar slot 0 first\)/.test(replies.at(-1)), replies.at(-1));
  ok('action:inv - hotbar item used; main-inventory item moved to hotbar first, then used');

  // 8a) /refresh: close the open GUI (alive player)
  sent.length = 0; queued.length = 0; onQueue = () => {};
  openGui(); await sleep(50);
  await run(interaction('refresh', 'C1'));
  assert.ok(/GUI close kar diya/.test(replies.at(-1)) && !/respawn/.test(replies.at(-1)), replies.at(-1));
  const cc = queued.find((q) => q.name === 'container_close');
  assert.ok(cc && cc.params.server === false && cc.params.window_id === 3);
  assert.strictEqual(bot.getOpenContainer(), null);
  await sleep(1800);
  assert.strictEqual((text('GL').match(/GUI closed — bot1/g) || []).length, 1, text('GL'));
  await run(interaction('refresh', 'C1'));
  assert.ok(/kuch nahi tha/.test(replies.at(-1)), replies.at(-1));
  assert.ok(!queued.some((q) => q.name === 'player_action' || q.name === 'respawn'), 'alive player must not be respawned');
  ok('/refresh (alive): open GUI closed once, nothing else touched; nothing open -> says so');

  // 8b) /refresh: dead bot, server silent -> player_action respawn, then client-ready after 1.5s; also closes GUI
  sent.length = 0; queued.length = 0;
  const hp = (current) => ({ runtime_entity_id: 1n, tick: 0n, attributes: [{ min: 0, max: 20, current, default_min: 0, default_max: 20, default: 20, name: 'minecraft:health', modifiers: [] }] });
  openGui(); await sleep(50);
  fake.emit('update_attributes', hp(0));
  await sleep(1800);
  assert.ok(bot.dead && /💀 bot1 mar gaya/.test(text('C1')), text('C1'));
  const deathBox = sent.filter((x) => x.id === 'C1').flatMap((x) => x.m.embeds || []).find((e) => /mar gaya/.test(e.title));
  assert.strictEqual(deathBox.color, 0x992D22, 'death notice is a highlighted box');
  await run(interaction('refresh', 'C1'));
  assert.ok(/respawn bhej diya/.test(replies.at(-1)) && /GUI close kar diya/.test(replies.at(-1)), replies.at(-1));
  assert.ok(queued.some((q) => q.name === 'player_action' && q.params.action === 'respawn'));
  const rs = queued.find((q) => q.name === 'respawn');
  assert.ok(rs && rs.params.state === 2, 'client-ready sent when the server stays silent');
  fake.emit('update_attributes', hp(20));
  assert.ok(!bot.dead);
  ok('/refresh (dead): GUI closed + respawn requested; server silent -> client-ready (state 2) sent after 1.5s');

  // 8c) dead, server answers with its own respawn handshake -> no duplicate client-ready from refresh
  queued.length = 0;
  onQueue = (name, params) => { if (name === 'player_action' && params.action === 'respawn') setTimeout(() => fake.emit('respawn', { position: { x: 1, y: 65, z: 2 }, state: 1, runtime_entity_id: 1n }), 100); };
  fake.emit('update_attributes', hp(0));
  await run(interaction('refresh', 'C1'));
  assert.ok(/respawn bhej diya/.test(replies.at(-1)));
  assert.strictEqual(queued.filter((q) => q.name === 'respawn').length, 1, 'exactly one client-ready (the handshake answer)');
  onQueue = () => {};
  ok('/refresh (dead): server handshake answered once, no duplicate respawn packet');

  // 8) every packet the bot queued is valid for the real 1.26.60 schema
  bot._sendAuthInput(); bot.sendChat('hello'); bot.sendCommand('/gamemode creative');
  assert.deepStrictEqual(encErrors, []);
  ok(`all ${queued.length}+ queued packets (hotbar, mob_equipment, item_use, item_stack_request, auth_input, text, command) encode with the real 1.26.60 serializer`);

  console.log(`\n${passed} checks passed`);
  process.exit(0);
})().catch((e) => { console.error('\nFAILED:', e); process.exit(1); });
