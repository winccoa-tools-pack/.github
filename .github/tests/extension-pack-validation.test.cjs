const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const workflow = fs.readFileSync(path.join(__dirname, '../workflows/reusable-ci-cd.yml'), 'utf8');
const match = workflow.match(/node <<'NODE'\r?\n([\s\S]*?)\r?\n\s*NODE/);
assert.ok(match, 'extension-pack validation script must exist');
const script = match[1].split(/\r?\n/).map(line => line.replace(/^ {10}/, '')).join('\n');

function runValidation(pkg, lock) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'extension-pack-validation-'));
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock));
    return spawnSync(process.execPath, ['-e', script], { cwd: dir, encoding: 'utf8' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function fixture() {
  return {
    pkg: {
      name: 'extension-pack',
      publisher: 'publisher',
      version: '1.0.0',
      engines: { vscode: '^1.60.0' },
      extensionPack: ['publisher.first', 'other.second'],
    },
    lock: {
      name: 'extension-pack',
      version: '1.0.0',
      packages: { '': { name: 'extension-pack', version: '1.0.0' } },
    },
  };
}

test('accepts a consistent extension pack', () => {
  const { pkg, lock } = fixture();
  assert.equal(runValidation(pkg, lock).status, 0);
});

test('rejects invalid and duplicate extension IDs', () => {
  const { pkg, lock } = fixture();
  for (const ids of [[], ['not-an-id'], ['publisher.first', 'Publisher.First']]) {
    pkg.extensionPack = ids;
    assert.notEqual(runValidation(pkg, lock).status, 0);
  }
});

test('rejects a lockfile whose root version differs', () => {
  const { pkg, lock } = fixture();
  lock.packages[''].version = '0.9.0';
  assert.notEqual(runValidation(pkg, lock).status, 0);
});
