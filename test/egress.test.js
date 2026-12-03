import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { startEgressProxy } from '../src/egress-proxy.js';
import { readPage } from '../src/reader.js';

const quiet = () => {};

function listen(server, host) {
  return new Promise((r) => server.listen(0, host, () => r(server.address().port)));
}

// Raw proxy exchange: returns the status line the proxy answers with.
function rawProxy(port, text) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(text));
    let buf = '';
    s.on('data', (d) => { buf += d; if (buf.includes('\r\n')) { s.destroy(); resolve(buf.split('\r\n')[0]); } });
    s.on('error', reject);
    s.on('close', () => resolve(buf.split('\r\n')[0]));
  });
}

describe('egress proxy (unit)', () => {
  let target, targetPort;
  before(async () => {
    target = http.createServer((_q, s) => s.end('internal-body'));
    targetPort = await listen(target, '127.0.0.1');
  });
  after(() => target.close());

  it('refuses CONNECT to a loopback literal', async () => {
    const p = await startEgressProxy({ log: quiet });
    assert.match(await rawProxy(p.port, `CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\n\r\n`), / 403 /);
    await p.close();
  });

  it('refuses CONNECT to an IPv4-mapped IPv6 loopback', async () => {
    const p = await startEgressProxy({ log: quiet });
    assert.match(await rawProxy(p.port, `CONNECT [::ffff:7f00:1]:${targetPort} HTTP/1.1\r\n\r\n`), / 403 /);
    await p.close();
  });

  it('refuses a name that RESOLVES to loopback (DNS check, not the name check)', async () => {
    const p = await startEgressProxy({ log: quiet, isInternal: () => false });
    assert.match(await rawProxy(p.port, `CONNECT localhost:${targetPort} HTTP/1.1\r\n\r\n`), / 403 /);
    assert.ok(p.blocked.some((b) => b.host === 'localhost'));
    await p.close();
  });

  it('refuses a plain-http absolute-URL request to loopback', async () => {
    const p = await startEgressProxy({ log: quiet, isInternal: () => false });
    assert.match(await rawProxy(p.port, `GET http://localhost:${targetPort}/ HTTP/1.1\r\nHost: localhost\r\n\r\n`), / 403 /);
    await p.close();
  });

  it('control: passes traffic when the address counts as public', async () => {
    const p = await startEgressProxy({ log: quiet, isPrivate: () => false });
    assert.match(await rawProxy(p.port, `CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\n\r\n`), / 200 /);
    assert.match(await rawProxy(p.port, `GET http://127.0.0.1:${targetPort}/ HTTP/1.1\r\nHost: x\r\n\r\n`), / 200 /);
    await p.close();
  });
});

// Real browser: a "public" page on 127.0.0.1 tries to reach an "internal" server on
// 127.0.0.2 by redirect, <img>, <iframe> and fetch(). The test proxy treats only
// 127.0.0.1 as public, so every request to 127.0.0.2 must die at the proxy.
describe('egress proxy (browser)', () => {
  let pub, internal, pubPort, intPort, proxy;
  const hits = [];
  before(async () => {
    internal = http.createServer((q, s) => { hits.push(q.url); s.end('INTERNAL-SECRET'); });
    intPort = await listen(internal, '127.0.0.2');
    const base = `http://127.0.0.2:${intPort}`;
    pub = http.createServer((q, s) => {
      if (q.url === '/go') { s.writeHead(302, { Location: `${base}/redirect` }); return s.end(); }
      s.writeHead(200, { 'Content-Type': 'text/html' });
      s.end(`<html><body><p>PUBLIC-OK ${'filler '.repeat(40)}</p>
        <img src="${base}/img"><iframe src="${base}/frame"></iframe>
        <script>fetch('${base}/fetch').catch(() => {});</script></body></html>`);
    });
    pubPort = await listen(pub, '127.0.0.1');
    proxy = await startEgressProxy({ log: quiet, isPrivate: (ip) => ip !== '127.0.0.1' });
  });
  after(async () => { pub.close(); internal.close(); await proxy.close(); });

  it('control: without the proxy the page reaches the internal server', async () => {
    hits.length = 0;
    await readPage(`http://127.0.0.1:${pubPort}/`, { wait: 500, timeout: 15000 });
    assert.ok(hits.length > 0, 'the fixture should leak without the proxy, or this suite proves nothing');
  });

  it('with the proxy: page loads, subresources to the internal server never arrive', async () => {
    hits.length = 0;
    const r = await readPage(`http://127.0.0.1:${pubPort}/`, { wait: 500, timeout: 15000, egressProxy: proxy.url });
    assert.match(r.text, /PUBLIC-OK/);
    assert.deepEqual(hits, []);
  });

  it('with the proxy: a redirect into the internal server is refused', async () => {
    hits.length = 0;
    let text = '';
    try {
      text = (await readPage(`http://127.0.0.1:${pubPort}/go`, { wait: 500, timeout: 15000, egressProxy: proxy.url })).text;
    } catch { /* navigation error is the expected outcome */ }
    assert.doesNotMatch(text, /INTERNAL-SECRET/);
    assert.deepEqual(hits, []);
  });
});
