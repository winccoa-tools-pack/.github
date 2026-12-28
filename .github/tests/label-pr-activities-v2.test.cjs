const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const workflow = fs.readFileSync(path.join(__dirname, '..', 'workflows', 'reusable-label-activities-check-v2.yml'), 'utf8');
const script = workflow.split('          script: |\n')[1].split('\n').map(line => line.replace(/^            /, '')).join('\n');
const execute = new (Object.getPrototypeOf(async function () {}).constructor)('github', 'context', 'core', 'setTimeout', script);
const obsolete = "The dependabot.yml entry that created this PR has been deleted so this PR can't be recreated. Please close the PR so Dependabot can create a new one with the current dependabot.yml.";

test('queues activity runs without cancelling the running reconciliation', () => {
  const concurrency = workflow.match(/^concurrency:\n((?:  .*\n)+)/m);
  assert.ok(concurrency, 'missing workflow concurrency configuration');
  assert.match(concurrency[1], /^  group: pr-activity-labels-\$\{\{ github\.repository \}\}$/m);
  assert.match(concurrency[1], /^  cancel-in-progress: false$/m);
  assert.match(concurrency[1], /^  queue: max$/m);
});

function fixture({ event = 'issue_comment', author = 'dependabot[bot]', commentAuthor = 'dependabot[bot]', body = obsolete } = {}) {
  const calls = [], warnings = [];
  const pr = {
    number: 42, state: 'open', mergeable: true, labels: [], user: { login: author },
    updated_at: '2026-01-02T00:00:00Z', head: { sha: 'current-head' }
  };
  const comment = {
    id: 17, user: { login: commentAuthor }, body,
    created_at: '2026-01-02T00:00:00Z', updated_at: '2026-01-02T00:00:00Z'
  };
  const events = [{ event: 'head_ref_force_pushed', commit_id: 'current-head', created_at: '2026-01-01T00:00:00Z' }];
  const context = { eventName: event, repo: { owner: 'org', repo: 'repo' }, payload: { comment, issue: { number: 42 }, pull_request: { number: 42 } } };
  const github = { rest: {
    pulls: {
      get: async () => ({ data: { ...pr } }),
      list: async () => {},
      update: async args => { calls.push(['close', args.pull_number, args.state]); }
    },
    issues: {
      listComments: async () => {},
      listEventsForTimeline: async () => {},
      getComment: async () => ({ data: { ...comment } }),
      getLabel: async () => {},
      createLabel: async args => { calls.push(['create', args.name]); },
      addLabels: async args => { calls.push(['add', args.issue_number, args.labels[0]]); },
      removeLabel: async args => { calls.push(['remove', args.issue_number, args.name]); }
    }
  } };
  github.paginate = async method => {
    if (method === github.rest.pulls.list) return [pr];
    if (method === github.rest.issues.listComments) return [comment];
    if (method === github.rest.issues.listEventsForTimeline) return events;
    throw new Error('Unexpected paginated request');
  };
  const run = () => execute(github, context, { warning: message => warnings.push(message), info: () => {} }, callback => callback());
  return { github, pr, comment, events, calls, warnings, run };
}

test('closes and labels verified current messages, including scheduled backfill', async () => {
  for (const event of ['issue_comment', 'schedule', 'workflow_dispatch']) {
    const f = fixture({ event });
    await f.run();
    assert.deepEqual(f.calls, [['close', 42, 'closed'], ['add', 42, 'dependabot/config-entry-deleted']]);
  }
});

test('never closes untrusted, edited, unrelated, or closed PRs', async () => {
  const cases = [
    fixture({ author: 'human' }),
    fixture({ commentAuthor: 'human' }),
    fixture({ body: 'Unrelated' }),
    fixture({ body: `${obsolete} Additional text` }),
    fixture(),
    fixture()
  ];
  cases[4].comment.updated_at = '2026-01-03T00:00:00Z';
  cases[5].pr.state = 'closed';
  for (const f of cases) {
    await f.run();
    assert.equal(f.calls.some(call => call[0] === 'close'), false);
  }
});

test('refuses stale or unverifiable messages and warns', async () => {
  const cases = Array.from({ length: 8 }, () => fixture());
  cases[0].pr.updated_at = '2026-01-03T00:00:00Z';
  cases[1].events.push({ event: 'reopened', created_at: '2026-01-02T00:00:00Z' });
  cases[2].events.push({ event: 'head_ref_force_pushed', commit_id: 'current-head', created_at: '2026-01-02T00:00:00Z' });
  cases[3].events[0].commit_id = 'old-head';
  cases[4].events.length = 0;
  cases[5].comment.created_at = cases[5].comment.updated_at = 'invalid';
  cases[6].events.push({ event: 'reopened', created_at: null });
  cases[7].events.push({ event: 'head_ref_force_pushed', created_at: null });
  for (const f of cases) {
    await f.run();
    assert.equal(f.calls.some(call => call[0] === 'close'), false);
    assert.ok(f.warnings.length);
  }
});

test('rechecks the PR before closing and propagates API failures', async () => {
  const changed = fixture();
  let gets = 0;
  changed.github.rest.pulls.get = async () => ({ data: ++gets === 1 ? { ...changed.pr } : { ...changed.pr, head: { sha: 'new-head' } } });
  await changed.run();
  assert.equal(changed.calls.some(call => call[0] === 'close'), false);
  assert.match(changed.warnings[0], /changed/);

  const edited = fixture();
  edited.github.rest.issues.getComment = async () => ({ data: { ...edited.comment, body: 'Changed' } });
  await edited.run();
  assert.equal(edited.calls.some(call => call[0] === 'close'), false);
  assert.match(edited.warnings[0], /comment changed/);

  const failedTimeline = fixture();
  failedTimeline.github.paginate = async () => { throw new Error('timeline forbidden'); };
  await assert.rejects(failedTimeline.run(), /timeline forbidden/);

  const failedClose = fixture();
  failedClose.github.rest.pulls.update = async () => { throw new Error('close forbidden'); };
  await assert.rejects(failedClose.run(), /close forbidden/);
});

test('preserves conflict and trusted auto-merge pause labeling', async () => {
  const conflict = fixture({ event: 'pull_request_target' });
  conflict.pr.mergeable = false;
  await conflict.run();
  assert.deepEqual(conflict.calls, [['add', 42, 'merge-conflict']]);

  const pause = fixture({ author: 'human', commentAuthor: 'winccoa-tools-pack-bot[bot]', body: '**Auto-merge countdown PAUSED**: CI checks are not passing.' });
  await pause.run();
  assert.deepEqual(pause.calls, [['add', 42, 'auto-merge/ci-pause-reported']]);
});
