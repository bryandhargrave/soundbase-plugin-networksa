// The plugin under the real shell, against a fake NetworkSA (driver/fake-networksa.js): discovery, clamping,
// sweeps, no analyzer, and a connection that dies.

import test from 'node:test';
import assert from 'node:assert/strict';
import { runPlugin, SoundBasePlugin } from '@soundbase/plugin-shell';
import { startFakeNetworkSA } from '../driver/fake-networksa.js';
import { PRODUCT, ports, createSpectrumAnalyzerAdapter, discoverDevices } from '../adapter.js';

const box = await startFakeNetworkSA();
ports.http = box.httpPort;
ports.scpi = box.scpiPort;
const DEVICE_ID = 'net:127.0.0.1';
const DEVICE = `/devices/${encodeURIComponent(DEVICE_ID)}`;

class Plugin extends SoundBasePlugin {
  async discoverDevices() { return discoverDevices(this.config); }
  createSpectrumAnalyzerAdapter(device) { return createSpectrumAnalyzerAdapter(device, this.config); }
}
const handle = await runPlugin(Plugin, {
  manifestPath: new URL('../soundbase-plugin.json', import.meta.url),
  handleSignals: false,
});
const request = async (method, path, body) => {
  const res = await fetch(`${handle.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
await request('PUT', '/config', { values: { addresses: '127.0.0.1' } });

test.after(async () => { await handle.close(); await box.close(); });

test('discovery finds NetworkSA from its status page', async () => {
  const { body } = await request('GET', '/devices');
  const d = body.devices.find((x) => x.id === DEVICE_ID);
  assert.ok(d, JSON.stringify(body.devices));
  assert.equal(d.product, PRODUCT);
  assert.match(d.name, /NetworkSA Test rack \(127\.0\.0\.1\)/);
});

test('an address with no NetworkSA is an empty result, not an error', async () => {
  assert.deepEqual(await discoverDevices({ addresses: '127.0.0.1:1, 192.0.2.1' }), []);
});

test('ranges and points are clamped to the analyzer and NetworkSA, and echoed', async () => {
  const { status, body } = await request('POST', `${DEVICE}/configuration`, { startHz: 0, stopHz: 9e9, pointCount: 99_999 });
  assert.equal(status, 200);
  assert.equal(body.startHz, 100_000);
  assert.equal(body.stopHz, 6_000_000_000);
  assert.equal(body.pointCount, 1024);
  assert.equal(box.state.points, 1024, 'NetworkSA was told');
});

test('a sweep arrives with the configured geometry and the carrier in place', async (t) => {
  const applied = await request('POST', `${DEVICE}/configuration`, { startHz: 470e6, stopHz: 616e6, pointCount: 401 });
  assert.equal(applied.body.pointCount, 401);
  await request('POST', `${DEVICE}/sweep/start`);
  t.after(() => request('POST', `${DEVICE}/sweep/stop`));
  let trace;
  for (let i = 0; i < 50 && !(trace?.amplitudesDbm?.length); i++) {
    trace = (await request('GET', `${DEVICE}/trace`)).body;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(trace.amplitudesDbm.length, 401);
  assert.equal(trace.startHz, 470e6);
  const peak = trace.amplitudesDbm.indexOf(Math.max(...trace.amplitudesDbm));
  assert.ok(Math.abs(peak - Math.round(401 / 3)) <= 1, `carrier at ${peak}`);
});

test('a connection that dies mid-sweep marks the device failed', async () => {
  await request('POST', `${DEVICE}/configuration`, { startHz: 470e6, stopHz: 616e6, pointCount: 401 });
  await request('POST', `${DEVICE}/sweep/start`);
  box.dropConnections();
  let status;
  for (let end = Date.now() + 5_000; Date.now() < end;) {
    const { body } = await request('GET', '/devices');
    status = body.devices.find((d) => d.id === DEVICE_ID)?.status?.status;
    if (status === 'failed') break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(status, 'failed');
});
