'use strict';

/**
 * Shadowsocks (AEAD) UDP relay — lets a NetherNet (WebRTC) bot reach the
 * server from the proxy's IP.
 *
 * werift can't use a proxy, so nethernet_http.js points the server's ICE
 * candidate at a local UDP port from here instead. Every datagram werift sends
 * to that port is wrapped for the Shadowsocks server and addressed to the real
 * candidate; replies are unwrapped and handed back. ICE/DTLS/SCTP run end to
 * end untouched — the relay only moves bytes.
 *
 * HTTPS signalling goes through ssTcpConnect() below, so with a proxy set the
 * server never sees this machine's IP.
 */

const crypto = require('crypto');
const dgram = require('dgram');
const os = require('os');
const net = require('net');
const { Duplex } = require('stream');

const CIPHERS = {
  'aes-128-gcm': ['aes-128-gcm', 16],
  'aes-256-gcm': ['aes-256-gcm', 32],
  'chacha20-ietf-poly1305': ['chacha20-poly1305', 32],
};

// ss://base64(method:password)@host:port#name
function parseSsLink(link) {
  const m = String(link).trim().match(/^ss:\/\/([^@]+)@([^:]+):(\d+)(?:#(.*))?$/);
  if (!m) throw new Error('proxy must be an ss:// link (ss://base64(method:password)@host:port)');
  const cred = Buffer.from(decodeURIComponent(m[1]), 'base64').toString();
  const i = cred.indexOf(':');
  const method = cred.slice(0, i);
  if (!CIPHERS[method]) throw new Error(`unsupported Shadowsocks cipher: ${method}`);
  return { method, password: cred.slice(i + 1), host: m[2], port: +m[3], name: decodeURIComponent(m[4] || '') };
}

// OpenSSL EVP_BytesToKey(MD5), as Shadowsocks derives the master key.
function masterKey(password, len) {
  let out = Buffer.alloc(0), prev = Buffer.alloc(0);
  while (out.length < len) {
    prev = crypto.createHash('md5').update(Buffer.concat([prev, Buffer.from(password)])).digest();
    out = Buffer.concat([out, prev]);
  }
  return out.subarray(0, len);
}

const subkey = (key, salt, len) => Buffer.from(crypto.hkdfSync('sha1', key, salt, 'ss-subkey', len));

// One UDP packet = salt | AEAD(payload) | tag, with an all-zero nonce.
function seal(method, key, plain) {
  const [algo, len] = CIPHERS[method];
  const salt = crypto.randomBytes(len);
  const c = crypto.createCipheriv(algo, subkey(key, salt, len), Buffer.alloc(12), { authTagLength: 16 });
  return Buffer.concat([salt, c.update(plain), c.final(), c.getAuthTag()]);
}

function open(method, key, pkt) {
  const [algo, len] = CIPHERS[method];
  const d = crypto.createDecipheriv(algo, subkey(key, pkt.subarray(0, len), len), Buffer.alloc(12), { authTagLength: 16 });
  d.setAuthTag(pkt.subarray(-16));
  return Buffer.concat([d.update(pkt.subarray(len, -16)), d.final()]);
}

// SOCKS-style address header for an IPv4 target.
function ipv4Header(ip, port) {
  return Buffer.from([1, ...ip.split('.').map(Number), port >> 8, port & 255]);
}

// werift binds one socket per host interface address and never to loopback, so
// the relay must listen on an address werift also uses.
function localIpv4() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return '127.0.0.1';
}

/**
 * Start a relay to `targetIp:targetPort` through the Shadowsocks server in
 * `link`. Resolves with { host, port, close } — the local address werift
 * should treat as the server.
 */
async function createUdpRelay(link, targetIp, targetPort) {
  const ss = parseSsLink(link);
  const key = masterKey(ss.password, CIPHERS[ss.method][1]);
  const header = ipv4Header(targetIp, targetPort);
  const host = localIpv4();
  const local = dgram.createSocket('udp4');
  // werift may probe from several interface sockets; each gets its own upstream
  // socket so replies go back to the socket that asked.
  const upstreams = new Map();

  local.on('message', (data, from) => {
    const id = `${from.address}:${from.port}`;
    let up = upstreams.get(id);
    if (!up) {
      up = dgram.createSocket('udp4');
      up.on('message', (pkt) => {
        try {
          const plain = open(ss.method, key, pkt);
          local.send(plain.subarray(7), from.port, from.address); // strip the 7-byte IPv4 header
        } catch { /* not ours / corrupted: drop like the network would */ }
      });
      up.on('error', () => {});
      upstreams.set(id, up);
    }
    up.send(seal(ss.method, key, Buffer.concat([header, data])), ss.port, ss.host);
  });
  local.on('error', () => {});

  await new Promise((resolve) => local.bind(0, host, resolve));
  return {
    host,
    port: local.address().port,
    close() {
      for (const up of upstreams.values()) try { up.close(); } catch {}
      try { local.close(); } catch {}
    },
  };
}

/**
 * TCP stream to `host:port` through the Shadowsocks server (AEAD stream
 * format: salt, then [len+tag][payload+tag] chunks with a counting nonce).
 * Returns a Duplex — hand it to tls.connect({ socket }) for HTTPS.
 * The hostname is resolved by the proxy, so no DNS for it leaves this machine.
 */
function ssTcpConnect(link, host, port) {
  const ss = parseSsLink(link);
  const [algo, len] = CIPHERS[ss.method];
  const key = masterKey(ss.password, len);
  const sock = net.connect(ss.port, ss.host);

  const bump = (n) => { for (let i = 0; i < n.length; i++) { n[i]++; if (n[i] !== 0) break; } };
  const salt = crypto.randomBytes(len);
  const encKey = subkey(key, salt, len), encNonce = Buffer.alloc(12);
  const encrypt = (buf) => {
    const c = crypto.createCipheriv(algo, encKey, encNonce, { authTagLength: 16 });
    const out = Buffer.concat([c.update(buf), c.final(), c.getAuthTag()]);
    bump(encNonce);
    return out;
  };
  let head = Buffer.concat([salt, Buffer.from([3, host.length]), Buffer.from(host), Buffer.from([port >> 8, port & 255])]);

  let decKey = null, decNonce = Buffer.alloc(12), inbuf = Buffer.alloc(0), want = null;
  const decrypt = (buf) => {
    const d = crypto.createDecipheriv(algo, decKey, decNonce, { authTagLength: 16 });
    d.setAuthTag(buf.subarray(-16));
    const out = Buffer.concat([d.update(buf.subarray(0, -16)), d.final()]);
    bump(decNonce);
    return out;
  };

  const duplex = new Duplex({
    write(chunk, _enc, cb) {
      // First write carries salt + target address in front of the payload.
      let plain = chunk;
      const parts = [];
      if (head) { parts.push(head.subarray(0, len)); plain = Buffer.concat([head.subarray(len), chunk]); head = null; }
      for (let i = 0; i < plain.length; i += 0x3fff) {
        const piece = plain.subarray(i, i + 0x3fff);
        parts.push(encrypt(Buffer.from([piece.length >> 8, piece.length & 255])), encrypt(piece));
      }
      sock.write(Buffer.concat(parts), cb);
    },
    read() {},
    final(cb) { sock.end(); cb(); },
    destroy(err, cb) { sock.destroy(); cb(err); },
  });

  sock.on('data', (d) => {
    inbuf = Buffer.concat([inbuf, d]);
    try {
      if (!decKey) {
        if (inbuf.length < len) return;
        decKey = subkey(key, inbuf.subarray(0, len), len);
        inbuf = inbuf.subarray(len);
      }
      for (;;) {
        if (want === null) {
          if (inbuf.length < 18) return;
          want = decrypt(inbuf.subarray(0, 18)).readUInt16BE(0);
          inbuf = inbuf.subarray(18);
        }
        if (inbuf.length < want + 16) return;
        duplex.push(decrypt(inbuf.subarray(0, want + 16)));
        inbuf = inbuf.subarray(want + 16);
        want = null;
      }
    } catch (e) { duplex.destroy(new Error(`Shadowsocks TCP decrypt failed: ${e.message}`)); }
  });
  sock.on('end', () => duplex.push(null));
  sock.on('error', (e) => duplex.destroy(e));
  return duplex;
}

module.exports = { parseSsLink, createUdpRelay, ssTcpConnect, seal, open, masterKey };
