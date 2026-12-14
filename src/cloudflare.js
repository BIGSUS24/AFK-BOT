'use strict';
// Cloudflare's proxy does not forward Minecraft UDP - detect it so the logs can say so.
// Cloudflare's published proxy ranges (cloudflare.com/ips-v4). A game hostname that resolves
// here is behind Cloudflare's HTTP proxy, which does NOT forward Minecraft's UDP traffic
// (nor an arbitrary TCP port like 19132) — neither RakNet nor NetherNet can get through.
const CLOUDFLARE_V4 = ['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
  '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15',
  '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22'];
function isCloudflareIp(ip) {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(String(ip || ''));
  if (!m) return false;
  const n = ((+m[1] << 24) >>> 0) + (+m[2] << 16) + (+m[3] << 8) + +m[4];
  return CLOUDFLARE_V4.some((c) => {
    const [base, bits] = c.split('/');
    const b = base.split('.').map(Number);
    const bn = ((b[0] << 24) >>> 0) + (b[1] << 16) + (b[2] << 8) + b[3];
    const mask = bits === '0' ? 0 : (~0 << (32 - Number(bits))) >>> 0;
    return ((n & mask) >>> 0) === ((bn & mask) >>> 0);
  });
}
module.exports = { isCloudflareIp };
