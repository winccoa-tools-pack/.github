const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const workflow = fs.readFileSync(path.join(__dirname, '..', 'workflows', 'reusable-label-activities-check.yml'), 'utf8');
const script = workflow.split('          script: |\n')[1].split('\n').map((line) => line.replace(/^            /, '')).join('\n');
const execute = new (Object.getPrototypeOf(async function () {}).constructor)('github', 'context', 'core', 'setTimeout', script);
const obsolete = "The dependabot.yml entry that created this PR has been deleted so this PR can't be recreated. Please close the PR so Dependabot can create a new one with the current dependabot.yml.";
const paused = '⏸️ **Auto-merge countdown PAUSED**: CI checks are not passing. The countdown will resume when all checks are green.';

function fixture({ event = 'issue_comment', author = 'dependabot[bot]', commentAuthor = 'dependabot[bot]', body = obsolete, mergeable = true, labels = [] } = {}) {
  const calls = [], warnings = [];
  const pr = { number: 42, state: 'open', mergeable, labels: labels.map(name => ({ name })), user: { login: author } };
  const comment = { user: { login: commentAuthor }, body };
  const context = { eventName: event, repo: { owner: 'org', repo: 'repo' }, payload: { comment, issue: { number: 42 }, pull_request: { number: 42 } } };
  const github = { rest: {
    pulls: { get: async () => ({ data: pr }), list: async () => {} },
    issues: {
      listComments: async () => {},
      getLabel: async () => {},
      createLabel: async (args) => { calls.push(['create', args.name]); },
      addLabels: async (args) => { calls.push(['add', args.issue_number, args.labels[0]]); },
      removeLabel: async (args) => { calls.push(['remove', args.issue_number, args.name]); },
    },
  } };
  github.paginate = async (method) => method === github.rest.pulls.list ? [pr] : [comment];
  const run = () => execute(github, context, { warning: (message) => warnings.push(message) }, (callback) => callback());
  return { github, context, calls, warnings, run };
}

test('adds conflicts and removes resolved conflicts without guessing unknown mergeability', async () => {
  const conflict = fixture({ event: 'pull_request_target', mergeable: false });
  await conflict.run();
  assert.deepEqual(conflict.calls, [['add', 42, 'merge-conflict']]);

  const resolved = fixture({ event: 'pull_request_target', labels: ['merge-conflict'] });
  await resolved.run();
  assert.deepEqual(resolved.calls, [['remove', 42, 'merge-conflict']]);

  const unknown = fixture({ event: 'pull_request_target', mergeable: null, labels: ['merge-conflict'] });
  await unknown.run();
  assert.deepEqual(unknown.calls, []);
  assert.match(unknown.warnings[0], /unknown/);
});

test('labels only trusted matching Dependabot and auto-merge comments', async () => {
  const dependabot = fixture();
  await dependabot.run();
  assert.deepEqual(dependabot.calls, [['add', 42, 'dependabot/config-entry-deleted']]);

  const pause = fixture({ author: 'human', commentAuthor: 'winccoa-tools-pack-bot[bot]', body: paused });
  await pause.run();
  assert.deepEqual(pause.calls, [['add', 42, 'auto-merge/ci-pause-reported']]);

  for (const f of [fixture({ author: 'human' }), fixture({ commentAuthor: 'human' }), fixture({ body: 'Unrelated' })]) {
    await f.run();
    assert.deepEqual(f.calls, []);
  }
});

test('scheduled runs scan existing comments on open pull requests', async () => {
  const f = fixture({ event: 'schedule', author: 'human', commentAuthor: 'winccoa-tools-pack-bot[bot]', body: paused, mergeable: false });
  await f.run();
  assert.deepEqual(f.calls, [['add', 42, 'merge-conflict'], ['add', 42, 'auto-merge/ci-pause-reported']]);
});

test('creates missing labels and surfaces API errors', async () => {
  const missing = fixture();
  missing.github.rest.issues.getLabel = async () => { const error = new Error('missing'); error.status = 404; throw error; };
  await missing.run();
  assert.deepEqual(missing.calls, [['create', 'dependabot/config-entry-deleted'], ['add', 42, 'dependabot/config-entry-deleted']]);

  const forbidden = fixture();
  forbidden.github.rest.issues.getLabel = async () => { const error = new Error('forbidden'); error.status = 403; throw error; };
  await assert.rejects(forbidden.run(), /forbidden/);
});
