/**
 * SSRF guard: classify hostnames/IPs as internal (must be blocked) or external.
 * Returns true for loopback, link-local, multicast, private RFC1918 ranges,
 * and common internal TLD suffixes. Returns false for public addresses.
 *
 * Note: this does NOT resolve DNS, so a public name that resolves to a private
 * IP passes it. The server's real boundary is src/egress-proxy.js, which checks
 * the resolved address of every connection the browser makes; this is the
 * cheap first refusal for literal addresses and internal-looking names.
 */
export function isInternalHost(host) {
  if (!host || typeof host !== 'string') return true;

  let h = host.toLowerCase();
  // Strip IPv6 brackets
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);

  // Hostname suffixes commonly used for internal services
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h.endsWith('.internal') || h.endsWith('.local') || h.endsWith('.lan')) return true;

  // IPv6. Classify the parsed address, not the spelling: `new URL()` rewrites
  // [::ffff:127.0.0.1] to [::ffff:7f00:1], which a dotted-quad regex never sees.
  if (h.includes(':')) return isPrivateAddress(h);

  // IPv4 (an out-of-range octet is not an address; it stays a hostname that will not resolve)
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) return m.slice(1).every((n) => Number(n) <= 255) && isPrivateAddress(h);

  return false;
}

// Expand an IPv6 literal (optionally with an embedded dotted IPv4) to 8 numbers, or null.
function v6groups(ip) {
  let s = ip.toLowerCase();
  const m = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (m) {
    const q = m[2].split('.').map(Number);
    if (q.some((x) => !(x >= 0 && x <= 255))) return null;
    s = m[1] + ((q[0] << 8) | q[1]).toString(16) + ':' + ((q[2] << 8) | q[3]).toString(16);
  }
  const dbl = s.indexOf('::');
  let g;
  if (dbl >= 0) {
    if (s.indexOf('::', dbl + 1) >= 0) return null;
    const head = s.slice(0, dbl) ? s.slice(0, dbl).split(':') : [];
    const tail = s.slice(dbl + 2) ? s.slice(dbl + 2).split(':') : [];
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return null;
    g = [...head, ...Array(fill).fill('0'), ...tail];
  } else g = s.split(':');
  if (g.length !== 8 || g.some((x) => !/^[0-9a-f]{1,4}$/.test(x))) return null;
  return g.map((x) => parseInt(x, 16));
}

/**
 * True for an IP address no public fetch should reach: loopback, private, link-local
 * (cloud metadata), CGNAT, benchmarking, multicast/reserved, and their IPv6 forms,
 * including IPv4-mapped (::ffff:a.b.c.d in any spelling), IPv4-compatible and NAT64.
 * Anything that does not parse as an address is treated as private (refused).
 */
export function isPrivateAddress(ip) {
  if (typeof ip !== 'string') return true;
  let a = ip.toLowerCase();
  if (a.startsWith('[') && a.endsWith(']')) a = a.slice(1, -1);
  const zone = a.indexOf('%');
  if (zone >= 0) return true;                             // scoped (fe80::1%eth0): link-local
  const v4 = a.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [p, q, r, t] = v4.slice(1).map(Number);
    if ([p, q, r, t].some((n) => n > 255)) return true;
    return p === 0 || p === 10 || p === 127 || (p === 169 && q === 254) || (p === 172 && q >= 16 && q <= 31)
      || (p === 192 && q === 168) || (p === 100 && q >= 64 && q <= 127) || (p === 192 && q === 0 && r === 0)
      || (p === 198 && (q === 18 || q === 19)) || p >= 224;
  }
  const g = v6groups(a);
  if (!g) return true;
  const v4of = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  const zero5 = g.slice(0, 5).every((x) => x === 0);
  if (zero5 && g[5] === 0xffff) return isPrivateAddress(v4of(g[6], g[7]));    // IPv4-mapped
  if (zero5 && g[5] === 0) return (g[6] === 0 && g[7] <= 1) || isPrivateAddress(v4of(g[6], g[7]));  // ::, ::1, IPv4-compatible
  if (g.slice(0, 4).every((x) => x === 0) && g[4] === 0xffff && g[5] === 0) return isPrivateAddress(v4of(g[6], g[7]));  // ::ffff:0:a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return isPrivateAddress(v4of(g[6], g[7]));  // NAT64
  return g[0] === 0                                       // rest of ::/8 is reserved, never a real host
    || (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0
    || (g[0] & 0xff00) === 0xff00 || (g[0] === 0x2001 && g[1] === 0x0db8);
}
