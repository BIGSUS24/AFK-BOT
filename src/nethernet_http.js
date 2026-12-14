'use strict';

/**
 * NetherNet HTTP signalling — how Bedrock 26.50+ dedicated servers are joined.
 *
 * Since 26.60 RakNet is deprecated: a NetherNet server answers the RakNet
 * handshake but never replies to game packets, so a RakNet client just times
 * out with no kick message. Vanilla clients instead:
 *   1. POST the WebRTC SDP offer (all ICE candidates inline) to
 *      https://<host>:<port>/v1/join/<our network id>
 *        Content-Type: application/sdp, User-Agent: libhttpclient/1.0.0.0
 *   2. read the SDP answer from the response body (a bare number = error code)
 *   3. connect DTLS/SCTP over UDP to the same port.
 * The offer must carry an `a=identity` line (multiplayer token + signature over
 * the DTLS fingerprint) or the server answers HTTP 401.
 *
 * bedrock-protocol (>=3.61) speaks NetherNet but only ships LAN and Xbox
 * services signalling, so this plugs HTTP signalling into its signal handler.
 */

const https = require('https');
const dns = require('dns').promises;
const { SignalType } = require('nethernet/src/signalling');
const { attachIdentity } = require('nethernet/src/identity');

const REQUEST_TIMEOUT_MS = 15000;
const GATHER_TIMEOUT_MS = 5000;

// Geyser's NetherNet (e.g. BattlePie) puts a hostname in its ICE candidates
// ("... udp <prio> shield.example.net 19132 typ host"). The vanilla client
// resolves it; werift silently fails ICE instead. Resolve to IPv4 first.
async function resolveCandidateHosts(sdp) {
  const hosts = new Set();
  for (const m of sdp.matchAll(/^a=candidate:\S+ \d+ \S+ \d+ (\S+) \d+/gim)) {
    if (/[a-z]/i.test(m[1]) && !m[1].includes(':')) hosts.add(m[1]);
  }
  for (const h of hosts) {
    try {
      const { address } = await dns.lookup(h, { family: 4 });
      sdp = sdp.split(` ${h} `).join(` ${address} `);
    } catch { /* unresolvable: leave it, ICE fails as before */ }
  }
  return sdp;
}

function postOffer(host, port, path, sdp) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host, port, path, method: 'POST', servername: host, timeout: REQUEST_TIMEOUT_MS,
      headers: {
        'Content-Type': 'application/sdp',
        'User-Agent': 'libhttpclient/1.0.0.0',
        'Content-Length': Buffer.byteLength(sdp),
      },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('timeout', () => req.destroy(new Error('NetherNet signalling request timed out')));
    req.on('error', reject);
    req.end(sdp);
  });
}

async function waitForIceGathering(rtc) {
  const deadline = Date.now() + GATHER_TIMEOUT_MS;
  while (rtc.iceGatheringState !== 'complete' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * Route a bedrock-protocol NetherNet client's signalling over HTTPS.
 * `host` must be the hostname (TLS SNI / certificate), not the resolved IP.
 */
function attachHttpSignalling(client, { host, port }) {
  const hook = () => {
    const nn = client.connection.nethernet;
    nn.signalHandler = async (signal) => {
      // Candidates go inline in the offer; only the offer itself is sent.
      if (signal.type !== SignalType.ConnectRequest) return;
      // This runs detached from anything that could catch it (the library calls it
      // fire-and-forget), so it must NEVER reject: an HTTP request that times out
      // after the attempt was already abandoned used to surface as an unhandled
      // rejection and kill the whole process.
      const fail = (e) => {
        if (client._closed) return;               // attempt already over — nobody is listening
        try { client.emit('error', e); } catch { /* no error listener left: nothing to tell */ }
      };
      try {
        await waitForIceGathering(nn.rtcConnection);
        if (client._closed) return;
        let sdp = nn.rtcConnection.localDescription.sdp;
        if (nn.identity) sdp = attachIdentity(sdp, nn.identity);

        const res = await postOffer(host, port, `/v1/join/${nn.networkId}`, sdp);
        if (client._closed) return;
        const answer = res.body.trim();
        if (res.status < 200 || res.status >= 300 || !answer || /^\d+$/.test(answer)) {
          throw new Error(`NetherNet signalling rejected: HTTP ${res.status}${answer ? ` (${answer.slice(0, 80)})` : ''}`);
        }
        nn.handleSignal({
          type: SignalType.ConnectResponse,
          connectionId: nn.connectionId,
          data: await resolveCandidateHosts(res.body),
          networkId: nn.serverNetworkId,
        });
      } catch (e) {
        fail(e);
      }
    };
    // Offline mode: createClient() runs the whole connect() synchronously, i.e.
    // BEFORE this hook exists. nethernet then parks the connect as "pending"
    // (waiting for a LAN discovery reply that never comes) and never builds an
    // offer. With Microsoft auth the awaits in createClient() let the hook in
    // first. Kick the parked offer off now that the signal handler is ours.
    if (nn._pendingConnect && !nn.rtcConnection && typeof nn.startOffer === 'function') nn.startOffer();
  };
  // createClient with skipPing emits connect_allowed synchronously, before
  // the caller gets the client back — so hook directly when already connected.
  if (client.connection) hook();
  else client.once('connect_allowed', hook);
}

/**
 * Ask a server which transport it speaks: GET https://<host>:<port>/v1/join
 * answers JSON like {"protocol":2225,"version":"26.66","transportLayer":2,...}
 * on a NetherNet server (transportLayer 2 = NetherNet). Used by the automatic
 * RakNet/NetherNet selection. Never throws: resolves null when the server has
 * no such endpoint (a plain RakNet server) or doesn't answer.
 * Certificates are NOT verified here — this is an information probe only; the
 * real join (attachHttpSignalling) uses normal TLS verification.
 */
function probeServer(host, port, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const req = https.request({
        host, port, path: '/v1/join', method: 'GET', servername: host, timeout: timeoutMs,
        rejectUnauthorized: false,
        headers: { 'User-Agent': 'libhttpclient/1.0.0.0' },
      }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { if (body.length < 8192) body += c; });
        res.on('end', () => {
          try {
            const j = JSON.parse(body);
            finish(j && typeof j === 'object' ? { ...j, httpStatus: res.statusCode } : null);
          } catch { finish(null); }
        });
        res.on('error', () => finish(null));
      });
      req.on('timeout', () => { req.destroy(); finish(null); });
      req.on('error', () => finish(null));
      req.end();
    } catch { finish(null); }
  });
}

module.exports = { attachHttpSignalling, probeServer, resolveCandidateHosts };
