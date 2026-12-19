import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const org = 'winccoa-tools-pack';
const api = 'https://api.github.com';

export async function collect(token, fetchApi = fetch) {
  if (!token) throw new Error('GITHUB_TOKEN is required');
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };

  async function request(path, allowMissing = false) {
    const response = await fetchApi(api + path, { headers });
    if (allowMissing && response.status === 404) return null;
    if (!response.ok) throw new Error(`GitHub API ${response.status} for ${path}: ${await response.text()}`);
    return response.json();
  }

  async function list(path, field) {
    const result = [];
    for (let page = 1; ; page++) {
      const response = await request(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      if (field && response.total_count > 1000) throw new Error(`GitHub returned more than 1,000 results for ${path}`);
      const items = field ? response[field] : response;
      if (!Array.isArray(items)) throw new Error(`Invalid GitHub response for ${path}`);
      result.push(...items);
      if (items.length < 100) return result;
    }
  }

  async function branch(repo, name) {
    const base = `/repos/${org}/${encodeURIComponent(repo)}`;
    const ref = await request(`${base}/branches/${name}`, true);
    if (!ref) return { exists: false };
    const sha = ref.commit?.sha;
    if (!sha) throw new Error(`Missing ${name} head SHA for ${repo}`);
    const params = new URLSearchParams({ branch: name, head_sha: sha });
    const runs = await list(`${base}/actions/runs?${params}`, 'workflow_runs');
    const latest = new Map();
    for (const run of runs) {
      if (run.head_sha !== sha || run.head_branch !== name) continue;
      if (!run.id || !run.workflow_id || !run.name || !run.event || !run.status || !run.created_at || !run.html_url) {
        throw new Error(`Invalid workflow run for ${repo}/${name}`);
      }
      const previous = latest.get(run.workflow_id);
      if (!previous || run.created_at > previous.created_at || (run.created_at === previous.created_at && run.id > previous.id)) {
        latest.set(run.workflow_id, run);
      }
    }
    return {
      exists: true,
      sha,
      runs: [...latest.values()].sort((a, b) => a.name.localeCompare(b.name)).map((run) => ({
        name: run.name,
        event: run.event,
        status: run.status,
        conclusion: run.conclusion,
        url: run.html_url,
      })),
    };
  }

  const repos = await list(`/orgs/${org}/repos?type=public&sort=full_name`);
  const repositories = [];
  for (const repo of repos) {
    if (typeof repo.private !== 'boolean' || typeof repo.visibility !== 'string') {
      throw new Error('Missing repository visibility in GitHub response');
    }
    if (repo.private || repo.visibility !== 'public') continue;
    if (!repo.name || !repo.html_url || typeof repo.archived !== 'boolean') throw new Error('Invalid public repository response');
    const [main, develop] = await Promise.all([branch(repo.name, 'main'), branch(repo.name, 'develop')]);
    repositories.push({ name: repo.name, url: repo.html_url, archived: repo.archived, branches: { main, develop } });
  }
  repositories.sort((a, b) => a.name.localeCompare(b.name));
  return { generatedAt: new Date().toISOString(), repositories };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error('Output path is required');
  const snapshot = await collect(process.env.GITHUB_TOKEN);
  await writeFile(process.argv[2], JSON.stringify(snapshot));
  console.log(`Wrote ${process.argv[2]}: ${snapshot.repositories.length} public repositories`);
}
