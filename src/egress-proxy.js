/**
 * Egress proxy: the address boundary for the page-reader server.
 *
 * Every connection the browser makes (the page, its redirects, subresources, fetch/XHR,
 * WebSockets) goes through this local HTTP proxy, which resolves the name itself and
 * refuses private, loopback, link-local and metadata addresses at connect time. Checking
 * the URL string in server.js cannot do this: it never sees a redirect hop or a script's
 * request, and a public name can resolve to a private address (DNS rebinding).
 *
 * HTTPS goes through CONNECT as an opaque tunnel, so the browser's own TLS handshake
 * (what bot vendors fingerprint) is unchanged.
 */
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns';
import { isInternalHost, isPrivateAddress } from './host-guard.js';

function checkedLookup(isPrivate, onBlock) {
  return (hostname, options, cb) => {
    if (typeof options === 'function') { cb = options; options = {}; }
    dns.lookup(hostname, { all: true }, (err, addrs) => {
      if (err) return cb(err);
      const bad = addrs.find((x) => isPrivate(x.address));
      if (bad) {
        onBlock(hostname, bad.address);
        return cb(Object.assign(new Error(`refusing private address ${bad.address} for ${hostname}`), { code: 'EBLOCKED' }));
      }
      if (options && options.all) return cb(null, addrs);
      cb(null, addrs[0].address, addrs[0].family);
    });
  };
}

function splitHostPort(authority, defPort) {
  const m = authority.match(/^\[([^\]]+)\](?::(\d+))?$/) || authority.match(/^([^:]+)(?::(\d+))?$/);
  if (!m) return null;
  return { host: m[1], port: Number(m[2] || defPort) };
}

/**
 * Start the proxy on 127.0.0.1 (random port). Options are for tests:
 * isPrivate(ip) replaces the address check; isInternal(host) the name check.
 * Resolves to { url, port, blocked, close }; `blocked` lists refused targets.
 */
export function startEgressProxy({ isPrivate = isPrivateAddress, isInternal = isInternalHost, log = console.error } = {}) {
  const blocked = [];
  const onBlock = (host, addr) => {
    blocked.push({ host, addr, at: new Date().toISOString() });
    if (blocked.length > 200) blocked.shift();
    log(`[page-reader EGRESS_BLOCKED] host=${host} addr=${addr}`);
  };
  const lookup = checkedLookup(isPrivate, onBlock);
  const literalBlocked = (host) => {
    const bare = host.replace(/^\[|\]$/g, '');
    if (net.isIP(bare) ? isPrivate(bare) : isInternal(bare)) { onBlock(bare, net.isIP(bare) ? bare : 'name'); return true; }
    return false;
  };

  const server = http.createServer((req, res) => {
    // Plain-http request through the proxy: the request line carries the absolute URL.
    let u;
    try { u = new URL(req.url); } catch { res.writeHead(400).end(); return; }
    if (u.protocol !== 'http:') { res.writeHead(400).end(); return; }
    if (literalBlocked(u.hostname)) { res.writeHead(403).end('blocked: internal address'); return; }
    const headers = { ...req.headers };
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];
    const up = http.request({
      hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || 80, path: u.pathname + u.search,
      method: req.method, headers, lookup,
    }, (r) => { res.writeHead(r.statusCode, r.statusMessage, r.headers); r.pipe(res); });
    up.on('error', (e) => {
      if (!res.headersSent) res.writeHead(e.code === 'EBLOCKED' ? 403 : 502).end(e.code === 'EBLOCKED' ? 'blocked: internal address' : '');
      else res.destroy();
    });
    req.pipe(up);
  });

  server.on('connect', (req, client, head) => {
    const t = splitHostPort(req.url, 443);
    client.on('error', () => {});
    if (!t || literalBlocked(t.host)) { client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    lookup(t.host, {}, (err, address) => {
      if (err) {
        client.end(err.code === 'EBLOCKED' ? 'HTTP/1.1 403 Forbidden\r\n\r\n' : 'HTTP/1.1 502 Bad Gateway\r\n\r\n');
        return;
      }
      const up = net.connect({ host: address, port: t.port }, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) up.write(head);
        up.pipe(client); client.pipe(up);
      });
      up.on('error', () => client.destroy());
      client.on('close', () => up.destroy());
    });
  });

  // A plain ws:// upgrade arriving as an absolute-URL request: not needed for page reads.
  server.on('upgrade', (req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ url: `http://127.0.0.1:${port}`, port, blocked, close: () => new Promise((r) => server.close(r)) });
    });
  });
}
