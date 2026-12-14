'use strict';

/**
 * explain.js - raw error -> { emoji, title, hint } (Hinglish), log channel me clean dikhane ke liye.
 */

const msgOf = (e) => String(e?.message || e || '');

function explain(err) {
  const m = msgOf(err);
  const code = err?.code;
  const nn = /NetherNet/i.test(m);

  if (code === 'AUTH_TIMEOUT') {
    return { emoji: '🔑', title: 'Microsoft login time pe complete nahi hua', hint: 'Link kholo, code daalo (5 min ke andar), phir `/login` ya `/join` dobara chalao.' };
  }
  if (/2148916233/.test(m)) return { emoji: '🔑', title: 'Is Microsoft account pe Xbox profile nahi hai', hint: 'xbox.com ya Minecraft me ek baar login karke gamertag bana lo, phir `/login`.' };
  if (/2148916235/.test(m)) return { emoji: '🔑', title: 'Xbox Live is country/region me available nahi', hint: 'Dusra Microsoft account use karo.' };
  if (/2148916236|2148916237/.test(m)) return { emoji: '🔑', title: 'Account ko adult verification chahiye', hint: 'Xbox account settings me verification complete karo.' };
  if (/2148916238/.test(m)) return { emoji: '🔑', title: 'Account under-18 / child account hai', hint: 'Family group me adult se Xbox multiplayer allow karwao, ya dusra account lo.' };
  if (code === 'KICKED' || /^kicked/i.test(m)) {
    const why = m.replace(/^kicked:?\s*/i, '') || 'reason nahi diya';
    return { emoji: '🚫', title: `Server ne kick kiya: ${why}`, hint: 'Whitelist / ban / server full / duplicate login check karo. Kick pe transport swap nahi hota.' };
  }
  if (code === 'VERSION_MISMATCH' || /client is (OUTDATED|TOO NEW)|version mismatch/i.test(m)) {
    return { emoji: '🔢', title: 'Game version server se match nahi hui', hint: 'Bot neighbour versions try karta hai. Phir bhi fail ho to `MC_VERSION` ya `MC_PROTOCOL` env se force karo.' };
  }
  if (/NetherNet signalling rejected: HTTP (401|403)/i.test(m)) {
    return { emoji: '🌐', title: 'NetherNet signalling ne identity mana kar di', hint: 'Account token expire/invalid ho sakta hai. `/login` dobara chalao.' };
  }
  if (/NetherNet signalling rejected: HTTP (400|404|405|501)/i.test(m)) {
    return { emoji: '🌐', title: 'Server pe NetherNet endpoint nahi hai (normal RakNet server)', hint: 'Isko RakNet se hi join karna hoga, NetherNet is server pe skip ho jata hai.' };
  }
  if (/NetherNet signalling rejected: HTTP 5\d\d/i.test(m)) {
    return { emoji: '🌐', title: 'Server ka NetherNet signalling error de raha hai (5xx)', hint: 'Server side issue - thodi der baad ya RakNet se try karo.' };
  }
  if (code === 'NO_ANSWER') {
    return nn
      ? { emoji: '🌐', title: 'NetherNet (WebRTC) se koi packet nahi aaya', hint: 'Server NetherNet support nahi karta ya WebRTC/UDP block hai. Host par outbound UDP allow hai?' }
      : { emoji: '📡', title: 'Server ne UDP pe answer nahi diya', hint: 'IP/port sahi hai? Server online hai? Firewall UDP block to nahi? Cloudflare/proxy ke peeche to nahi?' };
  }
  if (/ENOTFOUND|EAI_AGAIN/.test(m)) return { emoji: '🌐', title: 'Server ka naam resolve nahi hua (DNS)', hint: 'Address me typo? Ya domain exist nahi karta.' };
  if (/ECONNREFUSED|EHOSTUNREACH|ENETUNREACH/.test(m)) return { emoji: '📡', title: 'Server tak pahunch nahi paaye', hint: 'Port galat ya server band. Bedrock default port 19132 hota hai.' };
  if (/ETIMEDOUT|timed out|timeout/i.test(m)) return { emoji: '⏱️', title: 'Connection time out ho gaya', hint: 'Server slow/down hai ya network block. Thodi der baad dobara try karo.' };
  if (/Disconnected during login|closed before spawn/i.test(m)) {
    return { emoji: '🔌', title: 'Server ne login ke beech me connection band kar diya', hint: 'Whitelist, server full, anti-bot/anticheat ya version problem ho sakti hai.' };
  }
  if (/Login stalled|did not complete within/i.test(m)) return { emoji: '⏳', title: 'Login atak gaya (spawn nahi hua)', hint: 'Aksar version mismatch ya server ka custom login. `MC_VERSION` force karke dekho.' };
  if (code === 'ALL_CYCLES_FAILED') return { emoji: '🔴', title: 'Saare cycles fail ho gaye', hint: 'Upar ke ⚠️ lines me har transport ka reason hai.' };
  if (/xbox|xsts|\bmsa\b|microsoft|authenticat|device code|unauthori[sz]ed|token/i.test(m)) {
    return { emoji: '🔑', title: 'Microsoft/Xbox login error', hint: 'Token expire ho sakta hai: `.auth_cache/<season>` delete karke `/login` dobara chalao.' };
  }
  return { emoji: '❌', title: 'Unknown error', hint: 'Neeche ka raw error dekho.' };
}

module.exports = { explain };
