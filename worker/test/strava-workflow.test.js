import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import worker from '../src/index.js';

test('only the Strava path answers the Strava subscription challenge', async () => {
  const secret = 'a'.repeat(64);
  const env = { STRAVA_WEBHOOK_SECRET: secret, STRAVA_VERIFY_TOKEN: 'test-only' };
  const challenge = path => worker.fetch(new Request(
    `https://example.test/${path}/${secret}?hub.mode=subscribe&hub.verify_token=test-only&hub.challenge=xyz`
  ), env);
  const response = await challenge('strava');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { 'hub.challenge': 'xyz' });
  assert.equal((await challenge('webhook')).status, 405);
});

const workflow = readFileSync(new URL('../../.github/workflows/backup.yml', import.meta.url), 'utf8')
  .replace(/\r\n/g, '\n');
const step = name => workflow.split('      - name: ' + name + '\n')[1].split('\n      - name:')[0];
const reconcile = step('Reconcile Concept2 after Strava creation');

test('Strava wakes date recovery only, never Concept2 item operations', () => {
  assert.ok(workflow.includes('types: [c2_new_activity, strava_activity_created]'));
  assert.ok(reconcile.includes("github.event.action == 'strava_activity_created'"));
  assert.ok(reconcile.includes('EVENT_TIME: ${{ github.event.client_payload.event_time }}'));
  assert.ok(reconcile.includes('TZ: Asia/Shanghai'));
  assert.doesNotMatch(reconcile, /object_id|result_id|download_single|record_deleted/);
  for (const name of ['Validate repository dispatch', 'Download single activity (repository dispatch)',
    'Record deleted activity (repository dispatch)']) {
    assert.ok(step(name).includes("github.event.action == 'c2_new_activity'"), name);
  }
});

test('Strava reconciliation handles Shanghai midnight and rejects malformed timestamps', () => {
  const win = process.platform === 'win32';
  const bash = win ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
  const run = time => spawnSync(bash, ['-c',
    'uv() { echo "$*"; }\n' + reconcile.split('        run: |')[1]], {
    encoding: 'utf8', env: { ...process.env, EVENT_TIME: time, TZ: win ? 'CST-8' : 'Asia/Shanghai' }
  });
  const result = run(String(Date.parse('2026-12-31T16:01:00Z') / 1000));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
    'run download_history.py --date 2027-01-01',
    'run download_history.py --date 2026-12-31'
  ]);
  for (const invalid of ['', '123', '1; exit 0']) {
    const bad = run(invalid);
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, '');
  }
});
