'use strict';
// Slash-command registration: galat guild id / Missing Access ke case me diagnosis + fallback.
const assert = require('assert');
const os = require('os');
const path = require('path');
process.env.AUTH_DIR = path.join(os.tmpdir(), `bsb-reg-${process.pid}`);
process.env.DISCORD_TOKEN = 'x';

const real = require('discord.js');
const key = require.resolve('discord.js');
let handlers; let puts; let guildList; let failGuild;
class FakeClient {
  constructor() { handlers = {}; this.user = { tag: 't' }; this.application = { id: 'APP' }; this.channels = { cache: new Map(), fetch: async () => null }; this.guilds = { cache: new Map(guildList.map((g) => [g.id, g])) }; }
  on(e, f) { (handlers[e] ||= []).push(f); return this; }
  once(e, f) { return this.on(e, f); }
  async login() {}
}
class FakeREST { setToken() { return this; } async put(route) { puts.push(route); if (failGuild && /guilds/.test(route)) throw new Error('Missing Access'); } }
require.cache[key] = { id: key, filename: key, loaded: true, exports: { ...real, Client: FakeClient, REST: FakeREST } };

const logs = [];
for (const m of ['log', 'warn', 'error']) { const o = console[m]; console[m] = (...a) => { logs.push(a.join(' ')); if (process.env.V) o(...a); }; }

async function scenario(guildEnv, guilds, fail) {
  delete require.cache[require.resolve('../src/discord')];
  process.env.DISCORD_GUILD_ID = guildEnv; guildList = guilds; failGuild = fail; puts = []; logs.length = 0;
  const { startDiscord } = require('../src/discord');
  await startDiscord();
  for (const f of handlers.clientReady) await f();
  return { puts: [...puts], logs: logs.join('\n') };
}

(async () => {
  let r = await scenario('999', [{ id: '111', name: 'MyServer' }], false);   // wrong id, bot is in ONE server -> uses it
  assert.ok(/guilds\/111\/commands$/.test(r.puts[0]) && /nahi hai/.test(r.logs) && /DISCORD_GUILD_ID=111/.test(r.logs), r.logs);
  console.info('  ✓ wrong DISCORD_GUILD_ID + bot in one server -> auto-uses that server and tells the right ID');

  r = await scenario('999', [{ id: '111', name: 'A' }, { id: '222', name: 'B' }], false);   // ambiguous -> global
  assert.ok(r.puts.length === 1 && /\/applications\/APP\/commands$/.test(r.puts[0]));
  console.info('  ✓ wrong id + several servers -> global registration');

  r = await scenario('"111" ', [{ id: '111', name: 'A' }], true);             // quotes/space cleaned; guild put fails -> hints + global
  assert.ok(/guilds\/111/.test(r.puts[0]) && /applications\.commands/.test(r.logs) && /\/applications\/APP\/commands$/.test(r.puts[1]), r.logs);
  console.info('  ✓ Missing Access on the guild -> scope/invite hint + global fallback (quotes in .env cleaned)');

  r = await scenario('', [], false);
  assert.ok(/KOI NAHI/.test(r.logs));
  console.info('  ✓ bot in no server -> says so');
  process.exit(0);
})().catch((e) => { console.info('FAILED', e); process.exit(1); });
