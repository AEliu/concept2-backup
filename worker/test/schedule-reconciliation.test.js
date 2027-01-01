import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const workflow = readFileSync(new URL('../../.github/workflows/backup.yml', import.meta.url), 'utf8')
  .replace(/\r\n/g, '\n');

function job(name, nextName) {
  return workflow.split(`  ${name}:`)[1].split(`  ${nextName}:`)[0];
}

test('backup workflow has no scheduled triggers and keeps webhook/manual gates intact', () => {
  assert.doesNotMatch(workflow, /^\s+schedule:/m);
  assert.doesNotMatch(workflow, /^\s+- cron:/m);
  assert.doesNotMatch(workflow, /github\.event_name == 'schedule'/);
  assert.doesNotMatch(workflow, /Reconcile scheduled activities/);
  assert.match(workflow, /group: c2-backup-\$\{\{ github\.repository \}\}-\$\{\{ github\.ref \}\}\s+cancel-in-progress: false\s+queue: max/);
  assert.match(job('webhook-preflight', 'backup-and-build'), /if: github\.event_name == 'repository_dispatch'/);

  const backup = job('backup-and-build', 'deploy-pages');
  const gate = backup.match(/^    if: \$\{\{ (.+) \}\}$/m)?.[1];
  assert.equal(gate,
    "!cancelled() && github.ref_type == 'branch' && (github.event_name == 'workflow_dispatch' || (needs.webhook-preflight.result == 'success' && needs.webhook-preflight.outputs.duplicate == 'false'))");

  for (const [scenario, event, branch, preflight, duplicate, cancelled, expected] of [
    ['manual default branch', 'workflow_dispatch', true, 'skipped', '', false, true],
    ['new webhook', 'repository_dispatch', true, 'success', 'false', false, true],
    ['duplicate webhook', 'repository_dispatch', true, 'success', 'true', false, false],
    ['failed webhook preflight', 'repository_dispatch', true, 'failure', '', false, false],
    ['non-branch manual trigger', 'workflow_dispatch', false, 'skipped', '', false, false],
    ['cancelled manual', 'workflow_dispatch', true, 'skipped', '', true, false]
  ]) {
    const runs = !cancelled && branch && (event === 'workflow_dispatch'
      || (preflight === 'success' && duplicate === 'false'));
    assert.equal(runs, expected, scenario);
  }

  const deploy = job('deploy-pages', 'mark-webhook-complete');
  assert.match(deploy, /if: \$\{\{ !cancelled\(\) && needs\.backup-and-build\.result == 'success' \}\}/);
  const marker = workflow.split('  mark-webhook-complete:')[1];
  assert.match(marker, /if: \$\{\{ github\.event_name == 'repository_dispatch'/);
});
