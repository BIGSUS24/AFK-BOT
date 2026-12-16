'use strict';

/**
 * discord.js - ONE Discord bot controlling any number of Minecraft bots ("seasons").
 *
 *   /newseason name        create a bot and bind it to THIS channel
 *   /login [name]          Microsoft login only (no server) - links this channel to the season
 *   /join address [port]   join a server (RakNet <-> NetherNet smart switch, 3 cycles)
 *   /leave                 leave the server
 *   /setlogchannel         this channel gets logs (Microsoft login links, transport swaps, errors)
 *   /guiclick action slot   GUI slot click / inventory item use
 *   /setguilog             all seasons' GUI info -> this channel;  /guilog on|off  toggles it
 *   /refresh               bot mar gaya to respawn, GUI khula ho to close
 *   /removeseason name     delete a season (stops the bot)
 *   /seasons               list seasons + status
 *
 * Chat bridge: whatever is typed in a season's channel goes to Minecraft through that
 * season's bot ("/cmd" = command, anything else = chat). In-game chat is mirrored back.
 */

const {
  Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder, Events, MessageFlags,
} = require('discord.js');
const store = require('./store');
const { Bot } = require('./bot');
const authSync = require('./auth_cache_sync');
const { explain } = require('./explain');
const gui = require('./gui');
const fs = require('fs');
const path = require('path');

const NAME_RE = /^[a-zA-Z0-9_-]{1,32}$/;

// Shadowsocks proxies for /join (proxies.json: [{ "location", "link" }]).
// The choice shows location + address:port; its value is the address:port.
const PROXIES = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(process.cwd(), 'proxies.json'), 'utf8'))
      .map((p) => ({ ...p, id: String(p.link).split('@')[1]?.split('#')[0] }))
      .filter((p) => p.id);
  } catch { return []; }
})();
const proxyLabel = (p) => `${p.location} · ${p.id}`;
const MAX_BUFFER = 300;               // lines kept per channel while waiting for the next flush
const FLUSH_MS = 1500;
const EPHEMERAL = MessageFlags.Ephemeral;
const WAIT_GUI_OPEN_MS = 3000;           // GUI khula hai par content abhi aa raha (slow network) - itna wait, phir click
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Embed "boxes" (GUI log, bot log, important messages) ─────────────────────────────────────
const COLORS = { gui: 0x5865F2, closed: 0x747F8D, ok: 0x57F287, warn: 0xFEE75C, error: 0xED4245, death: 0x992D22, login: 0xF1C40F, info: 0x5865F2 };
const fitText = (s, max = 3900) => { const t = String(s); return t.length > max ? `${t.slice(0, max - 14)}\n… (kat gaya)` : t; };
/** { embed } item for the outbox (rendered as a coloured box). */
function box({ color, title, description, fields }) {
  return { embed: { title: String(title).slice(0, 250), description: description ? fitText(description) : undefined, color, fields, timestamp: new Date().toISOString() } };
}
const EMOJI_LEVEL = [
  [['❌', '🔴', '🚫', '⛔', '💀'], COLORS.error],
  [['⚠', '📡', '🌐', '⏱', '🔌', '⏳', '🔢', '☁', '🛠', '🔁', '🟠', '🆕'], COLORS.warn],
  [['🔑'], COLORS.login],
  [['✅', '🟢'], COLORS.ok],
];
const colorOfEmoji = (emoji) => {
  const e = String(emoji || '').replace(/\uFE0F/g, '');
  return (EMOJI_LEVEL.find(([list]) => list.includes(e)) || [0, COLORS.info])[1];
};

const clean = (s) => String(s ?? '').replace(/§./g, '').trim();
const clip = (e, n = 300) => { const m = String(e?.message || e || ''); return m.length > n ? `${m.slice(0, n - 1)}…` : m; };

function chunk(text, size = 1900) {
  const out = [];
  let rest = text;
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size);
    if (cut < size / 2) cut = size;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest.length) out.push(rest);
  return out;
}

/** In-game text packet -> one Discord line (or null to skip). */
function formatChat({ type, sender, message, parameters }) {
  if (['popup', 'jukebox_popup', 'tip'].includes(type)) return null;          // action-bar spam
  if (type === 'translation') {
    const params = (parameters || []).map(clean);
    const key = String(message || '');
    if (/chat\.type\.(text|emote|announcement)/.test(key)) return `**${params[0] || '?'}**: ${params[1] || ''}`;
    let i = 0;
    const text = clean(key).replace(/^%/, '').replace(/%s|%\d\$s/g, () => params[i++] ?? '');
    const full = i === 0 && params.length ? `${text} ${params.join(' ')}` : text;
    return full.trim() || null;
  }
  const msg = clean(message);
  if (!msg) return null;
  const who = clean(sender);
  return who && who.toLowerCase() !== 'undefined' ? `**${who}**: ${msg}` : msg;
}

function buildCommands() {
  const session = (o) => o.setName('session').setDescription("Season name (default: this channel's)").setRequired(false).setAutocomplete(true);
  return [
    new SlashCommandBuilder().setName('newseason').setDescription('Create a bot and bind it to this channel')
      .addStringOption((o) => o.setName('name').setDescription('Short name, e.g. bot1').setRequired(true)),
    new SlashCommandBuilder().setName('login').setDescription('Microsoft login (bina server join kiye) - is channel ko bot se link karta hai')
      .addStringOption((o) => o.setName('name').setDescription('Naya season ka naam (sirf jab ye channel abhi kisi season se linked nahi)').setRequired(false)),
    new SlashCommandBuilder().setName('join').setDescription('Join a Bedrock server')
      .addStringOption((o) => o.setName('address').setDescription('Server IP or hostname').setRequired(true))
      .addIntegerOption((o) => o.setName('port').setDescription('Port (default 19132)').setRequired(false).setMinValue(1).setMaxValue(65535))
      .addStringOption((o) => {
        o.setName('proxy').setDescription('Join through a proxy (location · address:port) - NetherNet servers only').setRequired(false);
        if (PROXIES.length) o.addChoices(...PROXIES.slice(0, 25).map((p) => ({ name: proxyLabel(p).slice(0, 100), value: p.id })));
        return o;
      })
      .addStringOption(session),
    new SlashCommandBuilder().setName('leave').setDescription('Leave the server').addStringOption(session),
    new SlashCommandBuilder().setName('setlogchannel').setDescription('Send logs to this channel')
      .addChannelOption((o) => o.setName('channel').setDescription('Other channel (default: this one)').setRequired(false)),
    new SlashCommandBuilder().setName('guiclick')
      .setDescription('GUI ka slot click ya bot ke inventory ka item use (server selector etc.)')
      .addStringOption((o) => o.setName('action').setDescription('inv = apne inventory ka item use · gui = khule GUI ka slot click').setRequired(true)
        .addChoices({ name: 'inv - inventory item use (server selector etc.)', value: 'inv' }, { name: 'gui - khule GUI ka slot click', value: 'gui' }))
      .addIntegerOption((o) => o.setName('slot').setDescription('Slot - suggestions me asli item naam (inv: 0-8 hotbar, 9-35 inventory)').setRequired(true).setAutocomplete(true))
      .addStringOption(session),
    new SlashCommandBuilder().setName('setguilog').setDescription('Saare seasons ke bots ki GUI info is channel me aayegi')
      .addChannelOption((o) => o.setName('channel').setDescription('Other channel (default: this one)').setRequired(false)),
    new SlashCommandBuilder().setName('guilog').setDescription('GUI info printing on/off')
      .addStringOption((o) => o.setName('mode').setDescription('on / off').setRequired(true).addChoices({ name: 'on', value: 'on' }, { name: 'off', value: 'off' }))
      .addStringOption((o) => o.setName('session').setDescription('Sirf is season ke liye (khali = saare seasons)').setRequired(false).setAutocomplete(true)),
    new SlashCommandBuilder().setName('refresh').setDescription('Bot mar gaya ho to respawn karo, aur khula GUI ho to close karo').addStringOption(session),
    new SlashCommandBuilder().setName('removeseason').setDescription('Delete a season (the bot leaves first)').addStringOption(session),
    new SlashCommandBuilder().setName('seasons').setDescription('List all seasons and their status'),
  ].map((c) => c.toJSON());
}

async function startDiscord() {
  const token = process.env.DISCORD_TOKEN;
  const guildId = String(process.env.DISCORD_GUILD_ID || '').trim().replace(/^["']|["']$/g, '') || null;
  const roleId = process.env.DISCORD_CONTROL_ROLE_ID || null;

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    allowedMentions: { parse: [] },              // in-game text must never ping @everyone / roles
  });

  let data = store.load();
  const bots = new Map();                        // name -> Bot
  const outbox = new Map();                      // channelId -> lines waiting to be sent
  const logBacklog = [];                         // log lines before /setlogchannel was used
  const channelCache = new Map();

  const hasRole = (x) => !roleId || !!x.member?.roles?.cache?.has(roleId);
  const persist = () => store.save(data);
  const sessionOf = (name) => data.sessions[name];

  // ── Outgoing messages (batched, so a busy chat cannot hit Discord's rate limit) ──
  function queueTo(channelId, item) {                 // item: string (plain line) or box() embed
    if (!channelId || !item) return;
    if (!outbox.has(channelId)) outbox.set(channelId, []);
    const buf = outbox.get(channelId);
    if (buf.length >= MAX_BUFFER) buf.shift();
    buf.push(item);
  }

  function sendLog(item) {
    if (data.logChannelId) return queueTo(data.logChannelId, item);
    if (logBacklog.length >= 100) logBacklog.shift();
    logBacklog.push(item);
  }

  async function getChannel(id) {
    if (channelCache.has(id)) return channelCache.get(id);
    try {
      const ch = client.channels.cache.get(id) || await client.channels.fetch(id);
      if (ch) channelCache.set(id, ch);
      return ch;
    } catch { return null; }
  }

  let flushing = false;
  async function flush() {
    if (flushing) return;
    flushing = true;
    try {
      for (const [channelId, items] of outbox) {
        if (!items.length) continue;
        outbox.set(channelId, []);
        const ch = await getChannel(channelId);
        if (!ch?.send) { console.warn(`[Discord] channel ${channelId} unreachable - dropped ${items.length} message(s)`); continue; }
        const send = async (payload) => { try { await ch.send(payload); } catch (e) { console.warn(`[Discord] send failed: ${e.message}`); } };
        let lines = []; let embeds = [];
        const flushLines = async () => { if (lines.length) { for (const part of chunk(lines.join('\n'))) await send({ content: part }); lines = []; } };
        const flushEmbeds = async () => { while (embeds.length) await send({ embeds: embeds.splice(0, 10) }); };
        for (const it of items) {                       // order preserved: text lines and boxes never reorder
          if (typeof it === 'string') { await flushEmbeds(); lines.push(it); }
          else { await flushLines(); embeds.push(it.embed); }
        }
        await flushLines(); await flushEmbeds();
      }
    } finally { flushing = false; }
  }
  setInterval(flush, FLUSH_MS).unref?.();

  // ── Microsoft login -> env var blob (persistent disk na ho to) ──────────────────
  const authDumped = new Set();
  const lastDump = new Map();
  async function dumpAuth(name) {
    const d = authSync.dumpToEnvValue(name);
    if (!d || lastDump.get(name) === d.value) return;     // same blob already sent
    lastDump.set(name, d.value);
    console.log(`\n[AuthCacheSync:${name}] ${d.envVar} (host ke env var me daalo):\n${d.envVar}=${d.value}\n`);
    const ch = data.logChannelId && await getChannel(data.logChannelId);
    if (!ch?.send) return;
    try {
      await ch.send({
        content: `🔐 **${name}** login saved. File ki poori line host ke env var me paste karo (naam: \`${d.envVar}\`) taaki restart pe login na maange.\n⚠️ Ye tera Microsoft token hai - is channel ko private rakho.`,
        files: [{ attachment: Buffer.from(`${d.envVar}=${d.value}`, 'utf8'), name: `${d.envVar}.txt` }],
      });
    } catch (e) { console.warn(`[AuthCacheSync] log channel pe file nahi gayi: ${e.message}`); }
  }

  // ── Repeat-message filter: same error on every retry prints ONCE ──────────────────────────────
  const DEDUPE_MS = 30 * 60 * 1000;
  const dedupe = new Map();                 // `${season}|${channel}|${normalised text}` -> { at, hidden }
  const normKeyText = (t) => String(t).replace(/\d+(?:\.\d+)?/g, '#').replace(/\s+/g, ' ').trim().slice(0, 300);
  /** text to send, or null when an identical message was already printed recently. */
  function once(name, channelId, text) {
    const k = `${name}|${channelId}|${normKeyText(text)}`;
    const e = dedupe.get(k);
    const now = Date.now();
    if (!e) { dedupe.set(k, { at: now, hidden: 0 }); return text; }
    if (now - e.at > DEDUPE_MS) {
      const h = e.hidden; e.at = now; e.hidden = 0;
      return h ? `${text}\n🔕 (ye message pichle 30 min me ${h} baar aur aaya)` : text;
    }
    e.hidden++;
    return null;
  }
  function takeHidden(name) {               // success / reset: kitne repeats hide hue, aur memory saaf
    let n = 0;
    for (const [k, v] of dedupe) if (k.startsWith(`${name}|`)) { n += v.hidden; dedupe.delete(k); }
    return n;
  }
  /** Bot-log box in the log channel; dedupe=true -> identical text prints once per retry storm. */
  function logBox(name, emoji, text, dedupe) {
    const out = dedupe ? once(name, data.logChannelId || 'LOG', text) : text;
    if (out) sendLog(box({ color: colorOfEmoji(emoji), title: `${emoji} ${name}`, description: out }));
  }
  /** Important message: highlighted box in the season channel (+ log channel when `alsoLog`). */
  function important(name, { color, title, description, once: dd = false, alsoLog = true }) {
    const ch = sessionOf(name)?.channelId;
    const mk = (d) => box({ color, title, description: d });
    const seasonOut = dd ? (ch && once(name, ch, description || title)) : description;
    if (ch && (seasonOut || !dd)) queueTo(ch, mk(seasonOut ?? description));
    if (alsoLog && ch !== data.logChannelId) {
      const logOut = dd ? once(name, data.logChannelId || 'LOG', description || title) : description;
      if (logOut || !dd) sendLog(mk(logOut ?? description));
    }
  }

  // ── GUI info (container tracking -> /setguilog channel) ────────────────────────
  const lastGui = new Map();             // season -> { open, windowType, windowId, totalSlots, slots, closedAt? }
  const lastGuiAnnouncedAt = new Map();  // season -> ms of last auto-printed GUI contents (dedupe vs /guiclick follow-up)

  const guiCfg = () => { data.guiLog ||= { channelId: null, enabled: true, seasons: {} }; data.guiLog.seasons ||= {}; return data.guiLog; };
  const guiOn = (name) => { const g = guiCfg(); return !!g.channelId && (g.seasons[name] ?? g.enabled); };
  function guiPrint(name, item) {
    if (!guiOn(name)) return false;
    queueTo(guiCfg().channelId, item);
    return true;
  }

  /** GUI info box - same layout everywhere (auto log + /guiclick follow-up): named slots, real slot numbers, window info. */
  function guiBox(name, title, dump) {
    const named = gui.namedSlots(dump.slots);
    const lines = named.map((x) => `Slot **${x.slot}**: ${x.text}${x.count > 1 ? ` x${x.count}` : ''}`);
    return box({
      color: COLORS.gui,
      title: `${title} — ${name}`,
      description: lines.length ? lines.join('\n') : '(koi named item nahi)',
      fields: [{ name: 'Window info', value: `Type: \`${dump.windowType ?? '?'}\` • Window ID: \`${dump.windowId ?? '?'}\` • Total slots: ${dump.totalSlots ?? (dump.slots || []).length}` }],
    });
  }

  /** /guiclick slot suggestions: khula GUI > last-seen GUI (inv: bot ka inventory). */
  function slotChoices(i, typed) {
    const name = i.options.getString('session') || store.sessionForChannel(data, i.channelId);
    const bot = name && bots.get(name);
    if (!bot) return [];
    if ((i.options.getString('action') || 'gui') === 'inv') return gui.invSlotChoices(bot, typed);
    const dump = gui.dumpOpenContainer(bot);
    if (dump.open) return gui.guiSlotChoices(dump.slots, typed);
    const last = lastGui.get(name);
    return last?.slots?.length ? gui.guiSlotChoices(last.slots, typed, ' (last seen)') : [];
  }

  // ── Same-account safety ─────────────────────────────────────────────────────────
  const realXuid = (x) => (x && String(x) !== '0' ? String(x) : null);
  const accountOwner = (xuid, except) =>
    Object.keys(data.sessions).find((n) => n !== except && realXuid(data.sessions[n].account?.xuid) === realXuid(xuid)) || null;

  /** Returns the season that already owns this account, or null (and links it to `name`). */
  function claimAccount(name, p) {
    if (!realXuid(p?.xuid)) return null;
    const owner = accountOwner(p.xuid, name);
    if (owner) return owner;
    const s = sessionOf(name);
    if (s && String(s.account?.xuid) !== String(p.xuid)) { s.account = { xuid: String(p.xuid), name: p.name }; persist(); }
    return null;
  }

  const wipeAuth = (name) => { try { fs.rmSync(path.join(store.ROOT, name), { recursive: true, force: true }); } catch { /* nothing to wipe */ } };

  function createSeason(name, channelId) {
    if (!NAME_RE.test(name)) return '❌ Name: letters, numbers, `_` or `-` only (max 32).';
    if (data.sessions[name]) return `❌ Season **${name}** already exists.`;
    const bound = store.sessionForChannel(data, channelId);
    if (bound) return `❌ This channel already belongs to season **${bound}**. Use another channel, or /removeseason first.`;
    data.sessions[name] = { channelId, server: null, online: false, account: null };
    persist();
    spawnBot(name);
    return null;
  }

  async function runLogin(name) {
    const bot = bots.get(name);
    try {
      const p = await bot.login();
      const owner = claimAccount(name, p);
      if (owner) {
        important(name, { color: COLORS.error, title: `⛔ ${name} - account conflict`,
          description: `Account **${p.name}** season **${owner}** se already linked hai. Ek account = ek season. Pehle \`/removeseason ${owner}\` karo ya doosra Microsoft account use karo. **${name}** ka login hata diya.` });
        bot.profile = null;
        wipeAuth(name);
        return;
      }
      const ch = sessionOf(name)?.channelId;
      queueTo(ch, box({ color: COLORS.ok, title: `✅ ${name} login ho gaya`, description: `Account: **${p.name}**\n➡️ Ab \`/join address port\` chalao - dobara login nahi maangega.` }));
      sendLog(box({ color: COLORS.ok, title: `✅ ${name}`, description: `login ok (${p.name}), token cache save ho gaya` }));
      await dumpAuth(name);
    } catch (e) {
      if (e.code === 'BUSY') { important(name, { color: COLORS.warn, title: `⚠️ ${name}`, description: clip(e), alsoLog: false }); return; }
      const x = explain(e);
      important(name, { color: COLORS.error, title: `${x.emoji} ${name} login fail`, description: `${x.title}\n💡 ${x.hint}\n🧾 ${clip(e, 200)}` });
    }
  }

  // ── Bots ─────────────────────────────────────────────────────────────────────
  function spawnBot(name) {
    authSync.restoreFromEnv(name);                          // Microsoft login env var se wapas (agar set hai)
    const bot = new Bot(name, store.ROOT);
    bots.set(name, bot);
    const chan = () => sessionOf(name)?.channelId;

    bot.on('log', ({ emoji, text, dedupe: rep }) => logBox(name, emoji, text, rep));
    bot.on('msa', (t) => {                                  // Microsoft device-code link: logs channel AND the season's channel
      important(name, { color: COLORS.login, title: `🔑 ${name} - Microsoft login chahiye`, description: t });
    });
    bot.on('chat', (c) => queueTo(chan(), formatChat(c)));

    // GUI info: lastGui hamesha updated rehta hai (suggestions ke liye); print sirf /setguilog + /guilog on par
    let contentAnnounced = false;
    bot.on('containerOpen', (oc) => {
      contentAnnounced = false;
      lastGui.set(name, { open: true, windowType: oc.windowType ?? 'unknown', windowId: oc.windowId, totalSlots: 0, slots: [] });
    });
    bot.on('containerContent', ({ slots }) => {
      const items = gui.slotsOf(slots);
      const prev = lastGui.get(name) || { open: true, windowType: 'unknown' };
      lastGui.set(name, { ...prev, open: true, totalSlots: (slots || []).length, slots: items });
      if (contentAnnounced) return;                             // sirf pehla full dump; baad ke single-slot updates nahi
      contentAnnounced = true;
      if (guiOn(name)) lastGuiAnnouncedAt.set(name, Date.now());
      guiPrint(name, guiBox(name, 'GUI opened', lastGui.get(name)));
      if (guiOn(name) && chan() && chan() !== guiCfg().channelId) queueTo(chan(), `🪟 GUI opened — slots <#${guiCfg().channelId}> me dekho.`);
    });
    bot.on('containerClose', () => {
      const prev = lastGui.get(name);
      if (!prev || !prev.open) return;                          // server close + hamara ACK dono aate hain - ek hi baar print
      lastGui.set(name, { ...prev, open: false, closedAt: Date.now() });
      guiPrint(name, box({ color: COLORS.closed, title: `GUI closed — ${name}`, description: `Type: \`${prev.windowType ?? '?'}\` • Window ID: \`${prev.windowId ?? '?'}\`` }));
    });
    bot.on('spawn', () => {
      const hidden = takeHidden(name);                           // retries khatam: naya error aaye to phir print hoga
      if (hidden) sendLog(box({ color: COLORS.info, title: `🔕 ${name}`, description: `retries ke dauran ${hidden} repeat error messages hide kiye` }));
      if (!authDumped.has(name)) { authDumped.add(name); setTimeout(() => dumpAuth(name), 4000); }
      const s = bot.status();
      queueTo(chan(), box({ color: COLORS.ok, title: `🟢 ${name} connected`, description: `\`${s.server}\` over **${s.transport}** (v${s.version})` }));
    });
    bot.on('died', () => important(name, { color: COLORS.death, title: `💀 ${name} mar gaya`, description: 'Respawn handshake chal raha hai, na ho to `/refresh`.' }));
    bot.on('alive', () => queueTo(chan(), box({ color: COLORS.ok, title: `🟢 ${name} wapas zinda` })));
    bot.on('down', (r) => important(name, { color: COLORS.warn, title: `🟠 ${name} disconnected`, description: clean(r), once: true, alsoLog: false }));
    bot.on('gaveup', (r) => {
      if (sessionOf(name)) { sessionOf(name).online = false; persist(); }
      important(name, { color: COLORS.error, title: `🔴 ${name} - band`, description: clean(r) });
    });

    // Same-account safety: ek Microsoft account = ek season (live ya saved, dono check hote hain).
    bot.on('profile', (p) => {
      const owner = claimAccount(name, p);
      if (!owner) return;
      important(name, { color: COLORS.error, title: `⛔ ${name} - account conflict`,
        description: `Account **${p.name}** season **${owner}** se already linked hai. Ek account = ek season - **${name}** ko disconnect karke uska login hata diya. (Env var \`${authSync.envVarName(name)}\` set ho to use bhi hatao.)` });
      bot.leave().catch(() => {});
      wipeAuth(name);
      if (sessionOf(name)) { sessionOf(name).online = false; persist(); }
    });
    return bot;
  }

  async function joinSession(name, address, port, proxyId = null) {
    const bot = bots.get(name);
    const s = sessionOf(name);
    const proxy = proxyId ? PROXIES.find((p) => p.id === proxyId) : null;
    s.server = { address, port, proxy: proxy ? proxy.id : null };
    s.online = true;
    persist();
    try {
      await bot.join(address, port, proxy ? proxy.link : null);
    } catch (e) {
      if (e.code === 'CONNECT_ABORTED') return;                 // superseded by a newer /join or /leave
      s.online = false; persist();
      let body;
      if (e.code === 'ALL_CYCLES_FAILED' && e.errors) {
        body = Object.entries(e.errors).map(([t, er]) => {
          const x = explain(er);
          return `${x.emoji} **${t === 'nethernet' ? 'NetherNet' : 'RakNet'}** - ${x.title}\n   💡 ${x.hint}\n   🧾 ${clip(er, 140)}`;
        }).join('\n');
      } else {
        const x = explain(e);
        body = `${x.emoji} ${x.title}\n💡 ${x.hint}\n🧾 ${clip(e, 200)}`;
      }
      important(name, { color: COLORS.error, title: `❌ ${name} - join fail${e.code === 'ALL_CYCLES_FAILED' ? ' (saare cycles khatam)' : ''}`,
        description: `\`${address}:${port}\`\n${body}`, once: true });
    }
  }

  // ── Slash commands ───────────────────────────────────────────────────────────
  const reply = (i, content) => i.reply({ content, flags: EPHEMERAL });
  const seasonOf = (i) => i.options.getString('session') || store.sessionForChannel(data, i.channelId);

  client.on(Events.InteractionCreate, async (i) => {
    try {
      if (i.isAutocomplete()) {
        const f = i.options.getFocused(true);
        if (i.commandName === 'guiclick' && f.name === 'slot') {
          let choices = [];
          try { choices = slotChoices(i, String(f.value ?? '').trim()); } catch (e) { console.warn(`[Discord] guiclick autocomplete: ${e.message}`); }
          try { return await i.respond(choices); } catch { return; }
        }
        const typed = String(f.value || '').toLowerCase();
        const names = Object.keys(data.sessions).filter((n) => n.toLowerCase().includes(typed)).slice(0, 25);
        return i.respond(names.map((n) => ({ name: n, value: n })));
      }
      if (!i.isChatInputCommand()) return;
      if (!hasRole(i)) return reply(i, '⛔ You need the control role to use this bot.');

      switch (i.commandName) {
        case 'newseason': {
          const name = i.options.getString('name', true).trim();
          const err = createSeason(name, i.channelId);
          if (err) return reply(i, err);
          return i.reply(`✅ Season **${name}** created and bound to this channel.\n`
            + '1) `/login` (sirf Microsoft login) ya seedha `/join address port`\n'
            + '2) Everything typed here goes to Minecraft through this bot: `/command` = command, plain text = chat.');
        }

        case 'login': {
          let name = store.sessionForChannel(data, i.channelId);
          const given = (i.options.getString('name') || '').trim();
          let created = false;
          if (!name) {
            if (!given) return reply(i, '❌ Ye channel kisi season se linked nahi. `/login name:bot1` chalao - season ban ke is channel se link ho jayega.');
            const err = createSeason(given, i.channelId);
            if (err) return reply(i, err);
            name = given; created = true;
          } else if (given && given !== name) {
            return reply(i, `❌ Ye channel season **${name}** ka hai. Naya season banane ke liye doosre channel me \`/login name:${given}\` chalao.`);
          }
          const bot = bots.get(name);
          if (bot.isOnline()) return reply(i, `✅ **${name}** already online (${bot.profile?.name || '?'}) - login valid hai.`);
          await i.reply(`🔑 **${name}** ka Microsoft login shuru${created ? ' (season bana ke is channel se link kar diya)' : ''}. Link + code abhi yahan aayega - sign in karo, server join nahi hoga.`);
          runLogin(name);                                           // result channel me aata hai
          return;
        }

        case 'join': {
          const name = seasonOf(i);
          if (!name || !bots.has(name)) return reply(i, '❌ No season here. Create one with `/newseason name` in this channel first.');
          let address = i.options.getString('address', true).trim();
          let port = i.options.getInteger('port');
          const m = /^([^:\s]+):(\d{1,5})$/.exec(address);          // "ip:port" typed in one go
          if (m && port == null) { address = m[1]; port = Number(m[2]); }
          port = port ?? 19132;
          const proxyId = i.options.getString('proxy');
          const proxy = proxyId ? PROXIES.find((p) => p.id === proxyId) : null;
          if (proxyId && !proxy) return reply(i, `❌ Proxy \`${proxyId}\` is not in proxies.json any more.`);
          await i.reply(proxy
            ? `⏳ **${name}** joining \`${address}:${port}\` via proxy **${proxyLabel(proxy)}** (NetherNet only - your IP stays hidden)…`
            : `⏳ **${name}** joining \`${address}:${port}\` (RakNet → NetherNet smart switch, up to 3 cycles)…`);
          joinSession(name, address, port, proxy?.id);                         // result is posted to the channel; do not block the interaction
          return;
        }

        case 'leave': {
          const name = seasonOf(i);
          if (!name || !bots.has(name)) return reply(i, '❌ No season here.');
          await bots.get(name).leave();
          sessionOf(name).online = false; persist();
          return i.reply(`👋 **${name}** left the server.`);
        }

        case 'setlogchannel': {
          const ch = i.options.getChannel('channel') || i.channel;
          data.logChannelId = ch.id;
          persist();
          while (logBacklog.length) queueTo(ch.id, logBacklog.shift());
          return i.reply(`✅ Logs will be sent to <#${ch.id}>.`);
        }

        case 'setguilog': {
          const ch = i.options.getChannel('channel') || i.channel;
          const g = guiCfg();
          g.channelId = ch.id; g.enabled = true; g.seasons = {};
          persist();
          return i.reply(`✅ Saare seasons ke bots ki GUI info ab <#${ch.id}> me aayegi (sirf named slots, slot number ke saath).\n\`/guilog off\` / \`/guilog on\` se printing band/chalu. Ek season ke liye: \`/guilog off session:bot1\`.`);
        }

        case 'guilog': {
          const on = i.options.getString('mode', true) === 'on';
          const sess = i.options.getString('session');
          const g = guiCfg();
          if (sess) {
            if (!bots.has(sess)) return reply(i, `❌ Season **${sess}** nahi mila.`);
            g.seasons[sess] = on;
          } else {
            g.enabled = on; g.seasons = {};
          }
          persist();
          const warn = g.channelId ? '' : '\n⚠️ Abhi GUI log channel set nahi hai - pehle `/setguilog` chalao.';
          return i.reply(`${on ? '🟢' : '⏸️'} GUI log **${on ? 'ON' : 'OFF'}** (${sess ? `season ${sess}` : 'saare seasons'}).${warn}`);
        }

        case 'guiclick': {
          const name = seasonOf(i);
          if (!name || !bots.has(name)) return reply(i, '❌ Is channel me koi season nahi. `/newseason name` pehle chalao.');
          const bot = bots.get(name);
          const target = i.options.getString('action') || 'gui';
          const slot = i.options.getInteger('slot', true);
          if (!bot.isOnline()) return reply(i, `⚠️ **${name}** online nahi hai - pehle \`/join\`.`);
          await i.deferReply();

          const startedAt = Date.now();
          const sig = (d) => (d && d.open ? JSON.stringify([d.windowId, (d.slots || []).map((x) => [x.slot, x.label || x.name])]) : 'closed');
          const before = sig(gui.dumpOpenContainer(bot));
          // Ek waqt me ek hi click (dusra /guiclick tab tak ruka rehta hai). GUI khula hai par content slow aa raha ho to wait.
          const result = await bot.runExclusive(async () => {
            if (target === 'inv') return gui.useInventorySlot(bot, slot);
            if (bot.getOpenContainer()) await gui.waitForGui(bot, { timeoutMs: WAIT_GUI_OPEN_MS });
            return gui.clickSlotOnce(bot, slot);
          });
          const lab = result.label ? `"${gui.cleanLabel(result.label) || result.label}"${result.count > 1 ? ` x${result.count}` : ''}` : '';
          if (target === 'inv') {
            if (result.ok) await i.editReply(`✅ **${name}**: used inventory slot **${slot}** ${lab}${result.moved ? ` (moved to hotbar slot ${result.hotbarSlot} first)` : ''}.`);
            else await i.editReply(`❌ **${name}**: inventory use failed — ${result.error || 'unknown reason'}`);
          } else if (result.ok) {
            await i.editReply(`✅ **${name}**: clicked slot **${slot}**${lab ? ` (${lab})` : ''}.`);
          } else {
            await i.editReply(`❌ **${name}**: click failed — ${result.error || 'unknown reason'}`);
          }

          // Click ke baad GUI kaisa dikhta hai - sirf tab jab auto GUI-log ne wo already print nahi kiya
          if (target === 'gui' || result.ok) {
            try {
              await sleep(1200);
              if ((lastGuiAnnouncedAt.get(name) || 0) >= startedAt) return;
              const dump = gui.dumpOpenContainer(bot);
              if (!dump.open) return;
              if (target === 'gui' && sig(dump) === before) return;      // wahi GUI - kuch naya nahi
              const card = guiBox(name, target === 'inv' ? 'GUI opened by item' : 'GUI after click', dump);
              if (guiOn(name) && guiCfg().channelId !== i.channelId) {
                queueTo(guiCfg().channelId, card);
                await i.followUp({ content: `🪟 **${name}**: GUI info <#${guiCfg().channelId}> me bheji.`, flags: EPHEMERAL });
              } else {
                await i.followUp({ embeds: [card.embed] });
              }
            } catch (e) { console.warn(`[Discord] guiclick follow-up failed: ${e.message}`); }
          }
          return;
        }

        case 'refresh': {
          const name = seasonOf(i);
          if (!name || !bots.has(name)) return reply(i, '❌ Is channel me koi season nahi.');
          const bot = bots.get(name);
          if (!bot.isOnline()) return reply(i, `⚠️ **${name}** online nahi hai - pehle \`/join\`.`);
          const r = await bot.refresh();
          const parts = [];
          if (r.respawned) parts.push('💀➡️🟢 bot mara hua tha - respawn bhej diya');
          if (r.closedGui) parts.push('🪟 khula GUI close kar diya');
          return i.reply(parts.length ? `🔄 **${name}**: ${parts.join(' · ')}.` : `🔄 **${name}**: bot zinda hai aur koi GUI khula nahi - refresh karne ko kuch nahi tha.`);
        }

        case 'removeseason': {
          const name = seasonOf(i);
          if (!name || !bots.has(name)) return reply(i, '❌ No such season.');
          await bots.get(name).leave();
          bots.delete(name);
          delete data.sessions[name];
          persist();
          return i.reply(`🗑️ Season **${name}** removed. (Its Microsoft login stays cached in \`.auth_cache/${name}\`.)`);
        }

        case 'seasons': {
          const rows = [...bots.values()].map((b) => {
            const s = b.status();
            const icon = { online: '🟢', connecting: '🟡', reconnecting: '🟠', offline: '⚪' }[s.state];
            return `${icon} **${s.name}** - ${s.state}${s.server ? ` · \`${s.server}\`` : ''}${s.transport ? ` · ${s.transport}` : ''}${s.account ? ` · ${s.account}` : ''} · <#${sessionOf(s.name)?.channelId}>`;
          });
          return reply(i, rows.length ? rows.join('\n') : 'No seasons yet - `/newseason name`.');
        }
        default:
      }
    } catch (e) {
      console.warn(`[Discord] interaction error: ${e.stack || e.message}`);
      const msg = `❌ ${clip(e)}`;
      try { (i.replied || i.deferred) ? await i.followUp({ content: msg, flags: EPHEMERAL }) : await i.reply({ content: msg, flags: EPHEMERAL }); } catch { /* interaction expired */ }
    }
  });

  // ── Discord → Minecraft: anything typed in a season's channel ──────────────────
  client.on(Events.MessageCreate, async (msg) => {
    if (msg.author.bot || !msg.content?.trim()) return;
    const name = store.sessionForChannel(data, msg.channelId);
    if (!name || !bots.has(name)) return;
    if (!hasRole(msg)) { try { await msg.react('⛔'); } catch { /* no permission */ } return; }

    const bot = bots.get(name);
    if (!bot.isOnline()) {
      try { await msg.react('❌'); await msg.reply({ content: `⚠️ **${name}** is not online. Use \`/join\` first.`, allowedMentions: { repliedUser: false } }); } catch { /* ignore */ }
      return;
    }
    let ok = true;
    try {
      for (const line of msg.content.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 5)) {
        bot.send(line.slice(0, 500));                             // raw, exactly as typed - no Discord name is added
        await new Promise((r) => setTimeout(r, 350));
      }
    } catch (e) {
      ok = false;
      console.warn(`[Discord] bridge (${name}) failed: ${e.message}`);
    }
    try { await msg.react(ok ? '✅' : '❌'); } catch { /* no permission */ }
  });

  // ── Slash-command registration (Missing Access = galat guild id / bot us server me nahi / scope missing) ──
  async function registerCommands() {
    const rest = new REST({ version: '10' }).setToken(token);
    const body = buildCommands();
    const appId = client.application.id;
    const guilds = [...(client.guilds?.cache?.values?.() || [])];
    console.log(`[Discord] bot in servers me hai: ${guilds.length ? guilds.map((g) => `${g.name} (${g.id})`).join(', ') : 'KOI NAHI - invite link se bot ko server me add karo'}`);

    const tryPut = async (route, label) => {
      const res = await rest.put(route, { body });
      console.log(`[Discord] slash commands registered ${label}`);
      if (Array.isArray(res)) {                                 // Discord ne jo wapas bheja: confirm ki sab commands pahunchi
        const got = new Set(res.map((c) => c.name));
        console.log(`[Discord] ${res.length} commands live: ${res.map((c) => `/${c.name}`).join(' ')}`);
        const missing = body.map((c) => c.name).filter((n) => !got.has(n));
        if (missing.length) console.warn(`[Discord] ⚠️ ye commands Discord ne accept nahi ki: ${missing.join(', ')}`);
      }
    };

    let target = guildId;
    if (target && guilds.length && !guilds.some((g) => g.id === target)) {
      console.warn(`[Discord] ⚠️ DISCORD_GUILD_ID=${target} bot ke servers me nahi hai (upar list dekho) - ye galat ID ya doosre server ki ID hai.`);
      if (guilds.length === 1) {
        target = guilds[0].id;
        console.warn(`[Discord]    bot ka ek hi server hai, isliye ${guilds[0].name} (${target}) me register kar raha hoon. .env me DISCORD_GUILD_ID=${target} kar do.`);
      } else {
        target = null;
      }
    }

    if (target) {
      try {
        await tryPut(Routes.applicationGuildCommands(appId, target), `to guild ${target} (instant)`);
        return;
      } catch (e) {
        console.warn(`[Discord] guild ${target} me register nahi hua: ${e.message}`);
        if (/Missing Access|50001/i.test(e.message)) {
          console.warn('[Discord]    Is server me bot ke paas applications.commands scope nahi hai (ya ye alag bot/application ka invite tha).\n'
            + `[Discord]    Fix: Developer Portal > OAuth2 > URL Generator > scopes: bot + applications.commands, "Client ID" ${appId} wala link banao, usi link se bot ko is server me dobara add karo.`);
        }
        console.warn('[Discord]    Fallback: global registration try kar raha hoon (1 ghante tak lag sakta hai dikhne me).');
      }
    }
    try {
      await tryPut(Routes.applicationCommands(appId), 'globally (up to ~1h to show up)');
    } catch (e) {
      console.error(`[Discord] could not register slash commands: ${e.message}`);
    }
  }

  // ── Boot ───────────────────────────────────────────────────────────────────────
  client.once(Events.ClientReady, async () => {
    console.log(`[Discord] logged in as ${client.user.tag}`);
    await registerCommands();

    // Restore seasons; bots that were online rejoin one by one (spaced out, so logins don't pile up).
    let delay = 0;
    for (const name of Object.keys(data.sessions)) {
      const bot = spawnBot(name);
      const s = data.sessions[name];
      if (s.online && s.server) {
        setTimeout(() => {
          sendLog(box({ color: COLORS.info, title: `♻️ ${name}`, description: `Restoring → \`${s.server.address}:${s.server.port}\`` }));
          joinSession(name, s.server.address, s.server.port, s.server.proxy);
        }, delay);
        delay += 3000;
      }
      void bot;
    }
  });

  client.on(Events.Error, (e) => console.warn(`[Discord] client error: ${e.message}`));
  await client.login(token);
}

module.exports = { startDiscord, buildCommands };
