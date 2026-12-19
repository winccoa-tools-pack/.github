import test from 'node:test';
import assert from 'node:assert/strict';
import { collect } from '../scripts/generate-branch-ci.mjs';

function response(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data, text: async () => 'error' };
}

test('collects only public repositories and the latest current-commit workflow runs', async () => {
  const calls = [];
  const run = (id, changes = {}) => ({
    id, workflow_id: 1, name: 'CI', status: 'completed', conclusion: 'success',
    event: 'push', head_branch: 'main', head_sha: 'abc', created_at: `2026-01-0${id}T00:00:00Z`,
    html_url: `https://github.com/winccoa-tools-pack/public/actions/runs/${id}`, ...changes,
  });
  const fetchApi = async (url) => {
    const request = new URL(url);
    calls.push(request.pathname);
    if (request.pathname === '/orgs/winccoa-tools-pack/repos') return response([
      { name: 'public', html_url: 'https://github.com/winccoa-tools-pack/public', private: false, visibility: 'public', archived: true },
      { name: 'private', html_url: 'https://github.com/winccoa-tools-pack/private', private: true, visibility: 'private' },
    ]);
    if (request.pathname.endsWith('/branches/main')) return response({ commit: { sha: 'abc' } });
    if (request.pathname.endsWith('/branches/develop')) return response(null, 404);
    if (request.pathname.endsWith('/actions/runs')) {
      assert.equal(request.searchParams.get('head_sha'), 'abc');
      assert.equal(request.searchParams.get('branch'), 'main');
      assert.equal(request.searchParams.get('event'), null);
      return response({ total_count: 4, workflow_runs: [
        run(1), run(2, { conclusion: 'failure', event: 'workflow_dispatch' }), run(3, { head_sha: 'old' }), run(4, { head_branch: 'other' }),
      ] });
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  const snapshot = await collect('token', fetchApi);
  assert.equal(snapshot.repositories.length, 1);
  const repo = snapshot.repositories[0];
  assert.equal(repo.archived, true);
  assert.deepEqual(repo.branches.develop, { exists: false });
  assert.equal(repo.branches.main.sha, 'abc');
  assert.equal(repo.branches.main.runs.length, 1);
  assert.equal(repo.branches.main.runs[0].conclusion, 'failure');
  assert.equal(repo.branches.main.runs[0].event, 'workflow_dispatch');
  assert.ok(calls.every((path) => !path.includes('/private/')));
});

test('paginates repositories and represents a branch without runs', async () => {
  const fetchApi = async (url) => {
    const request = new URL(url);
    if (request.pathname === '/orgs/winccoa-tools-pack/repos') {
      if (request.searchParams.get('page') === '1') {
        return response(Array.from({ length: 100 }, (_, index) => ({ name: `private-${index}`, private: true, visibility: 'private' })));
      }
      return response([{ name: 'public', html_url: 'https://github.com/winccoa-tools-pack/public', private: false, visibility: 'public', archived: false }]);
    }
    if (request.pathname.endsWith('/branches/main')) return response({ commit: { sha: 'abc' } });
    if (request.pathname.endsWith('/branches/develop')) return response(null, 404);
    if (request.pathname.endsWith('/actions/runs')) return response({ total_count: 0, workflow_runs: [] });
    throw new Error(`Unexpected request: ${url}`);
  };
  const result = await collect('token', fetchApi);
  assert.equal(result.repositories.length, 1);
  assert.deepEqual(result.repositories[0].branches.main.runs, []);
});

test('paginates workflow runs before choosing the latest per workflow', async () => {
  const fetchApi = async (url) => {
    const request = new URL(url);
    if (request.pathname === '/orgs/winccoa-tools-pack/repos') return response([
      { name: 'public', html_url: 'https://github.com/winccoa-tools-pack/public', private: false, visibility: 'public', archived: false },
    ]);
    if (request.pathname.endsWith('/branches/main')) return response({ commit: { sha: 'abc' } });
    if (request.pathname.endsWith('/branches/develop')) return response(null, 404);
    if (request.pathname.endsWith('/actions/runs')) {
      const makeRun = (id, workflowId, createdAt) => ({
        id, workflow_id: workflowId, name: `workflow-${workflowId}`, event: 'push', status: 'completed',
        conclusion: 'success', head_branch: 'main', head_sha: 'abc', created_at: createdAt,
        html_url: `https://github.com/winccoa-tools-pack/public/actions/runs/${id}`,
      });
      const runs = request.searchParams.get('page') === '1'
        ? Array.from({ length: 100 }, (_, index) => makeRun(index + 1, 1, '2026-01-01T00:00:00Z'))
        : [makeRun(101, 2, '2026-01-02T00:00:00Z')];
      return response({ total_count: 101, workflow_runs: runs });
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  const result = await collect('token', fetchApi);
  assert.deepEqual(result.repositories[0].branches.main.runs.map((run) => run.name), ['workflow-1', 'workflow-2']);
  assert.match(result.repositories[0].branches.main.runs[0].url, /\/100$/);
});

test('surfaces API errors instead of publishing incomplete data', async () => {
  await assert.rejects(collect('', async () => response([])), /GITHUB_TOKEN is required/);
  await assert.rejects(collect('token', async () => response(null, 403)), /GitHub API 403/);
  await assert.rejects(collect('token', async () => response([{ name: 'unknown' }])), /Missing repository visibility/);
});
