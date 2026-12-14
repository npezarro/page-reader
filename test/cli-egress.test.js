import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../src/index.js', import.meta.url));

function run(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 60000 });
}

describe('CLI --egress-guard', () => {
  it('refuses a loopback literal before launching a browser', () => {
    const r = run(['--compact', '--egress-guard', 'http://127.0.0.1:9/']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Blocked internal address/);
    assert.equal(r.stdout, '');
  });

  it('refuses the metadata address and internal names', () => {
    for (const u of ['http://169.254.169.254/latest/meta-data/', 'http://[::ffff:7f00:1]/', 'http://localhost/', 'http://db.internal/']) {
      const r = run(['--compact', '--egress-guard', u]);
      assert.equal(r.status, 1, u);
      assert.match(r.stderr, /Blocked internal address/, u);
    }
  });

  it('without the flag the CLI still reads a loopback page (unchanged default)', async () => {
    const server = http.createServer((_q, s) => s.end('<html><body><h1>local page</h1></body></html>'));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    try {
      const r = await new Promise((resolve) => {
        import('node:child_process').then(({ execFile }) => {
          execFile(process.execPath, [CLI, '--compact', '--wait', '0', `http://127.0.0.1:${port}/`], { timeout: 60000 }, (err, stdout, stderr) => resolve({ err, stdout, stderr }));
        });
      });
      assert.equal(r.err, null, r.stderr);
      assert.match(JSON.parse(r.stdout).text, /local page/);
    } finally {
      server.close();
    }
  });
});
