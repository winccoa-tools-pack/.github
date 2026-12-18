const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const workflow = fs.readFileSync(path.join(__dirname, '..', 'workflows', 'reusable-label-obsolete-dependabot.yml'), 'utf8');
const script = workflow.split('          script: |\n')[1].split('\n').map((line) => line.replace(/^            /, '')).join('\n');
const execute = new (Object.getPrototypeOf(async function () {}).constructor)('github', 'context', script);
const message = "The dependabot.yml entry that created this PR has been deleted so this PR can't be recreated. Please close the PR so Dependabot can create a new one with the current dependabot.yml.";

function fixture(body = message, author = 'dependabot[bot]') {
  const calls = [];
  const context = { repo: { owner: 'org', repo: 'repo' }, payload: { comment: { body }, issue: { number: 42 } } };
  const github = { rest: {
    pulls: { get: async () => ({ data: { state: 'open', user: { login: author } } }) },
    issues: {
      getLabel: async () => { const error = new Error('missing'); error.status = 404; throw error; },
      createLabel: async (args) => { calls.push(['create', args.name]); },
      addLabels: async (args) => { calls.push(['add', args.issue_number, args.labels]); },
    },
  } };
  return { github, context, calls };
}

test('labels only matching open Dependabot PRs', async () => {
  const matching = fixture();
  await execute(matching.github, matching.context);
  assert.deepEqual(matching.calls, [
    ['create', 'dependabot/config-entry-deleted'],
    ['add', 42, ['dependabot/config-entry-deleted']],
  ]);
  const unrelated = fixture('Different message');
  await execute(unrelated.github, unrelated.context);
  assert.deepEqual(unrelated.calls, []);
  const human = fixture(message, 'human');
  await execute(human.github, human.context);
  assert.deepEqual(human.calls, []);
});

test('surfaces label API errors', async () => {
  const f = fixture();
  f.github.rest.issues.getLabel = async () => { const error = new Error('forbidden'); error.status = 403; throw error; };
  await assert.rejects(execute(f.github, f.context), /forbidden/);
});
