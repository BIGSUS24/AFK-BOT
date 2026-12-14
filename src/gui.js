'use strict';

/**
 * gui.js - /guiclick ka poora kaam (reference: sell_gui.js clickSlotOnce + inv_click.js + auto_sell helpers).
 *
 *   action:gui  open GUI ka slot click (item_stack_request "take" -> cursor, same as the reference)
 *   action:inv  inventory item "use" (right-click): 0-8 hotbar, 9-35 pehle hotbar me move
 *
 * Labels: sirf NAMED slots dikhte hain. Colour codes (§x) aur emoji / icon glyphs hata diye jaate hain,
 * asli slot index hamesha saath rehta hai.
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Item helpers (reference: auto_sell.js) ───────────────────────────────────────────────────

let _mcdata = null;
function mcData() {
  if (_mcdata !== null) return _mcdata || null;
  for (const v of ['1.26.20', '1.26.0', '1.21.130', '1.21.100']) {
    try { _mcdata = require('minecraft-data')(`bedrock_${v}`); if (_mcdata) return _mcdata; } catch { /* try the next */ }
  }
  _mcdata = false;
  return null;
}

function itemName(item) {
  if (!item) return '(empty)';
  if (item.name) return String(item.name);
  const nid = Number(item.network_id ?? item.networkId ?? 0);
  if (nid === 0) return '(empty)';
  // Geyser servers map items to NEGATIVE runtime network ids - real items, minecraft-data doesn't know them.
  try {
    const md = mcData();
    if (nid > 0 && md?.items?.[nid]) return md.items[nid].name;
  } catch { /* mcdata optional */ }
  return `item_${nid}`;
}

// Only network_id === 0 is "empty". Negative ids are real Geyser items (a "<= 0" rule hides every one of them).
const isEmptySlot = (item) => !item || Number(item.network_id ?? item.networkId ?? 0) === 0;

function stackIdOf(item) {
  const raw = item?.raw || item || {};
  const sid = raw.stack_id ?? raw.stackId ?? raw.stack_net_id ?? raw.stackNetId;
  if (sid && typeof sid === 'object') return Number(sid.id ?? sid.stack_id ?? sid.value ?? 0) || 0;
  return Number(sid ?? 0) || 0;
}

const countOf = (item) => Number(item?.count ?? item?.raw?.count ?? 1) || 1;
const stripColors = (s) => String(s || '').replace(/§./g, '');

/** Custom display name from the item's NBT (display.Name), colour codes stripped. '' if the item has none. */
function itemDisplayName(item) {
  const root = item?.extra?.nbt?.nbt?.value ?? item?.raw?.extra?.nbt?.nbt?.value ?? null;
  const name = root?.display?.value?.Name?.value;
  return typeof name === 'string' ? stripColors(name) : '';
}

// ── Label clean-up: colour codes + emoji / icon glyphs hatao ──────────────────────────────────

const NOISE = /[\p{Extended_Pictographic}\p{Private_Use}\u{FE0F}\u{200D}\u{20E3}\u{E0020}-\u{E007F}]/gu;
const cleanLabel = (s) => stripColors(s).replace(NOISE, '').replace(/\s+/g, ' ').trim();
/** "Named" = clean label still has at least one letter/digit. Blank, filler and glass-pane slots drop out. */
const hasText = (s) => /[\p{L}\p{N}]/u.test(s);

/** Non-empty slots of a container snapshot -> [{ slot, name, count, label }] (every item, unfiltered). */
function slotsOf(slots) {
  return (slots || [])
    .map((s, i) => (isEmptySlot(s) ? null : { slot: i, name: itemName(s), count: countOf(s), label: itemDisplayName(s) }))
    .filter(Boolean);
}

/** Only named slots, labels cleaned, real slot index kept. */
function namedSlots(items) {
  return (items || [])
    .map((it) => ({ slot: it.slot, count: it.count || 1, text: cleanLabel(it.label || '') }))
    .filter((x) => hasText(x.text));
}

const slotLine = (x) => `Slot ${x.slot}: ${x.text}${x.count > 1 ? ` x${x.count}` : ''}`;

// ── Open GUI ──────────────────────────────────────────────────────────────────────────────

/** Snapshot of the open container: { open, windowType, windowId, totalSlots, slots:[{slot,name,count,label}] }. */
function dumpOpenContainer(bot) {
  const oc = bot?.getOpenContainer?.();
  if (!oc) return { open: false, slots: [] };
  return {
    open: true,
    windowType: oc.windowType,
    windowId: oc.windowId,
    totalSlots: (oc.slots || []).length,
    slots: slotsOf(oc.slots),
  };
}

function waitForEvent(emitter, event, predicate, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const onEvent = (payload) => {
      if (done) return;
      try {
        if (!predicate || predicate(payload)) { done = true; cleanup(); resolve(payload); }
      } catch { /* ignore predicate errors */ }
    };
    const timer = setTimeout(() => { if (done) return; done = true; cleanup(); resolve(null); }, timeoutMs);
    function cleanup() { clearTimeout(timer); emitter.removeListener(event, onEvent); }
    emitter.on(event, onEvent);
  });
}

/**
 * Slow server / weak network safe: khule GUI ka content (slots) aane tak wait karta hai (max timeoutMs).
 * Content aate hi ~150ms settle karke latest container return karta hai.
 */
async function waitForGui(bot, { timeoutMs = 3000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const ready = (oc) => oc && (oc.slots || []).some((s) => !isEmptySlot(s));
  while (Date.now() < deadline) {
    const oc = bot.getOpenContainer?.();
    if (!oc) return null;
    if (ready(oc)) { await sleep(150); return bot.getOpenContainer?.() || oc; }
    const left = deadline - Date.now();
    if (left <= 0) break;
    await Promise.race([
      waitForEvent(bot, 'containerContent', null, Math.min(left, 500)),
      waitForEvent(bot, 'containerSlot', null, Math.min(left, 500)),
    ]);
  }
  return bot.getOpenContainer?.() || null;
}

const GUI = { container: 'container', cursor: 'cursor', clickTimeoutMs: 3000 };
const slotInfo = (containerId, slot, stackId) => ({ slot_type: { container_id: containerId, dynamic_container_id: undefined }, slot, stack_id: stackId });

/** Click one slot of the open GUI (action:gui). Never throws. */
async function clickSlotOnce(bot, slot) {
  if (!bot.connected) return { ok: false, error: 'Not connected' };
  const oc = bot.getOpenContainer?.();
  if (!oc) return { ok: false, error: 'No GUI is currently open' };
  const item = (oc.slots || [])[slot];
  if (isEmptySlot(item)) return { ok: false, error: `Slot ${slot} is empty (or out of range for this GUI)` };
  const label = itemDisplayName(item) || itemName(item);

  const stackId = stackIdOf(item);
  const count = countOf(item);
  try {
    const reqId = await bot.sendItemStackRequest([{
      type_id: 'take',
      count,
      source: slotInfo(GUI.container, slot, stackId),
      destination: slotInfo(GUI.cursor, 0, 0),
    }]);
    const resp = await waitForEvent(
      bot, 'itemStackResponse',
      (p) => (p?.responses || []).some((r) => String(r.request_id) === String(reqId)),
      GUI.clickTimeoutMs,
    );
    if (!resp) return { ok: true, acked: false, label };          // sent, no ack in time - likely still worked
    const r2 = resp.responses.find((x) => String(x.request_id) === String(reqId));
    return { ok: !r2 || r2.status === 'ok', acked: true, label, status: r2?.status };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ── Inventory use (action:inv) - reference: inv_click.js ──────────────────────────────────────

const INV_CONTAINER = 'hotbar_and_inventory';

function waitForResponse(bot, reqId, timeoutMs) {
  return new Promise((resolve) => {
    const onResp = (p) => {
      if ((p?.responses || []).some((x) => String(x.request_id) === String(reqId))) { cleanup(); resolve(true); }
    };
    const timer = setTimeout(() => { cleanup(); resolve(false); }, timeoutMs);
    function cleanup() { clearTimeout(timer); bot.removeListener('itemStackResponse', onResp); }
    bot.on('itemStackResponse', onResp);
  });
}

/** Snapshot of the player inventory: [{ slot, name, label, count, held }] (non-empty only). */
function inventoryDump(bot) {
  const slots = bot?.inventory?.slots || [];
  const held = Number(bot?.inventory?.heldSlot || 0);
  const items = [];
  for (let i = 0; i < Math.min(slots.length, 36); i++) {
    const s = slots[i];
    if (isEmptySlot(s)) continue;
    items.push({ slot: i, name: itemName(s), label: itemDisplayName(s) || itemName(s), count: countOf(s), held: i === held });
  }
  return { heldSlot: held, totalSlots: Math.min(slots.length, 36), items };
}

// Item-use packet layout differs by version: `face` is zigzag32 up to 1.26.20 (no face = -1) but u8 from 1.26.30,
// and 1.26.51+ added a `hand` field. Read the real schema for the connected version.
const schemaCache = new Map();
function useItemSchema(version) {
  if (schemaCache.has(version)) return schemaCache.get(version);
  const info = { faceU8: true, hasHand: true, serializer: null };
  try {
    const md = require('minecraft-data')(`bedrock_${version}`);
    const fields = md.protocol.types.TransactionUseItem[1];
    info.faceU8 = fields.find((f) => f.name === 'face')?.type === 'u8';
    info.hasHand = fields.some((f) => f.name === 'hand');
  } catch { /* unknown version - keep newest-layout defaults */ }
  try { info.serializer = require('bedrock-protocol/src/transforms/serializer').createSerializer(version); } catch { /* validation skipped */ }
  schemaCache.set(version, info);
  return info;
}

function buildUseItemInAir(bot) {
  const sc = useItemSchema(bot.getActiveVersion());
  const data = bot._buildUseItemData({
    actionType: 'click_air',
    position: { x: 0, y: 0, z: 0 },
    // 0, not 255: BattlePie (Geyser 26.70) kicks "Invalid packet received!" on face 255. 0 is live-tested there.
    face: sc.faceU8 ? 0 : -1,
    clickPos: { x: 0, y: 0, z: 0 },
    blockRuntimeId: 0,
    clientPrediction: 'success',
  });
  if (sc.hasHand) data.hand = 'main_hand';
  return { data, sc };
}

/**
 * Right-click-in-air "use item" for whatever is currently held. The packet is test-encoded FIRST - a bad
 * packet is never handed to the connection (a half-written packet gets the bot kicked: "Invalid packet").
 */
function sendUseItemInAir(bot) {
  const { data, sc } = buildUseItemInAir(bot);
  if (sc.serializer) {
    try {
      sc.serializer.createPacketBuffer({
        name: 'inventory_transaction',
        params: { transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'item_use', actions: [], transaction_data: data } },
      });
    } catch (e) {
      throw new Error(`item-use packet invalid for this server version (not sent): ${e.message}`);
    }
  }
  bot._sendInventoryTransactionUse(data);
}

/** Use the item in player-inventory slot `slot` (0-35). */
async function useInventorySlot(bot, slot, opts = {}) {
  const s = Number(slot);
  if (!Number.isInteger(s) || s < 0 || s > 35) return { ok: false, slot, error: 'inventory slot must be 0-35 (0-8 = hotbar)' };
  const slots = bot?.inventory?.slots || [];
  const item = slots[s];
  if (isEmptySlot(item)) return { ok: false, slot: s, error: `inventory slot ${s} is empty` };
  const label = itemDisplayName(item) || itemName(item);
  const count = countOf(item);
  if (!bot.connected) return { ok: false, slot: s, error: 'Not connected' };

  let hotbar = s;
  let moved = false;
  try {
    if (s > 8) {
      // Prefer an empty hotbar slot (clean "place"); else swap with the held slot.
      let target = -1;
      for (let i = 0; i < 9; i++) if (isEmptySlot(slots[i])) { target = i; break; }
      const action = target >= 0
        ? { type_id: 'place', count, source: slotInfo(INV_CONTAINER, s, stackIdOf(item)), destination: slotInfo(INV_CONTAINER, target, 0) }
        : (() => {
          target = Number(bot.inventory?.heldSlot || 0);
          return { type_id: 'swap', source: slotInfo(INV_CONTAINER, s, stackIdOf(item)), destination: slotInfo(INV_CONTAINER, target, stackIdOf(slots[target])) };
        })();
      // viaAuthInput: bare inventory moves on Geyser only ack this way.
      const reqId = await bot.sendItemStackRequest([action], { viaAuthInput: true });
      await waitForResponse(bot, reqId, opts.moveTimeoutMs ?? 1500);
      await sleep(150);
      if (isEmptySlot((bot.inventory?.slots || [])[target])) {
        return { ok: false, slot: s, label, error: `couldn't move "${label}" into the hotbar (server rejected the move)` };
      }
      hotbar = target;
      moved = true;
    }

    // mob_equipment is needed: Boar (BattlePie) tracks the held slot from it and drops the click otherwise.
    await bot.selectHotbarSlot(hotbar);
    await sleep(opts.selectDelayMs ?? 200);                      // let the server register the held item
    sendUseItemInAir(bot);
  } catch (e) {
    return { ok: false, slot: s, label, error: e.message };
  }
  return { ok: true, slot: s, hotbarSlot: hotbar, moved, label, count };
}

// ── Autocomplete (the "suggestions") ──────────────────────────────────────────────────────────

const clip = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
const matches = (text, typed) => !typed || String(text).toLowerCase().includes(String(typed).toLowerCase());

/** action:inv - "5 · Compass (hotbar, held)". Real items only, <=25. */
function invSlotChoices(bot, typed = '') {
  const inv = bot?.inventory?.slots || [];
  const held = Number(bot?.inventory?.heldSlot || 0);
  const out = [];
  for (let i = 0; i < 36; i++) {
    if (isEmptySlot(inv[i])) continue;
    const label = cleanLabel(itemDisplayName(inv[i]) || itemName(inv[i])) || itemName(inv[i]);
    const where = i < 9 ? (i === held ? 'hotbar, held' : 'hotbar') : 'inventory';
    if (matches(`${i} ${label}`, typed)) out.push({ name: clip(`${i} · ${label} (${where})`, 100), value: i });
  }
  return out.slice(0, 25);
}

/** action:gui - named slots only, real slot index as the value. `slots` = [{slot,label,count}], tag = optional suffix. */
function guiSlotChoices(slots, typed = '', tag = '') {
  return namedSlots(slots)
    .filter((x) => matches(`${x.slot} ${x.text}`, typed))
    .slice(0, 25)
    .map((x) => ({ name: clip(`${x.slot} · ${x.text}${tag}`, 100), value: x.slot }));
}

module.exports = {
  isEmptySlot, itemName, itemDisplayName, stackIdOf, countOf, stripColors, cleanLabel, hasText,
  slotsOf, namedSlots, slotLine, dumpOpenContainer, waitForGui, waitForEvent, clickSlotOnce,
  inventoryDump, useInventorySlot, sendUseItemInAir, invSlotChoices, guiSlotChoices,
};
