import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInit, resolveUrl } from './init.js';
import { ensureStackEnv, freePort, isPortFree, readEnvValue, stackEnvText } from './up.js';

test('init scaffolds an empty project and refuses to overwrite it', async () => {
  const dir = join(await mkdtemp(join(tmpdir(), 'nx-init-')), 'My App');
  const r = await runInit(dir, { url: 'http://localhost:9999', git: false });
  assert.equal(r.ok, true);
  const manifest = JSON.parse(await readFile(join(dir, 'nexus.manifest.json'), 'utf8'));
  assert.deepEqual(manifest, { name: 'my-app', contract: 1 });
  assert.match(await readFile(join(dir, 'AGENTS.md'), 'utf8'), /http:\/\/localhost:9999\/api\/v1\/guide/);
  assert.equal(existsSync(join(dir, 'models')), true);
  assert.equal((await runInit(dir, { git: false })).ok, false);
  assert.equal(await resolveUrl(undefined, dir), process.env.NEXUS_URL ?? 'http://localhost:9999');
});

test('stack.env gets random secrets and moves off a busy port', async () => {
  const a = stackEnvText(8090, 5434);
  const b = stackEnvText(8090, 5434);
  assert.notEqual(readEnvValue(a, 'JWT_SECRET'), readEnvValue(b, 'JWT_SECRET'));

  const busy = createServer();
  await new Promise<void>((ok) => busy.listen(0, '0.0.0.0', ok));
  const port = (busy.address() as { port: number }).port;
  try {
    assert.equal(await isPortFree(port), false);
    assert.notEqual(await freePort(port), port);
    const root = await mkdtemp(join(tmpdir(), 'nx-stack-'));
    await mkdir(join(root, 'config'));
    await writeFile(join(root, 'config', 'stack.env'), stackEnvText(port, 5434));
    const env = await ensureStackEnv(root);
    assert.notEqual(env.apiPort, port);
    assert.equal(readEnvValue(await readFile(env.file, 'utf8'), 'API_PORT'), String(env.apiPort));
  } finally {
    busy.close();
  }
});
