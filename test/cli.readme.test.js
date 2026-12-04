import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(repoRoot, 'src', 'cli.js');
const samplePath = path.join(repoRoot, 'examples', 'incident-input.json');
const readmePath = path.join(repoRoot, 'README.md');

test('README 明确说明工具不发送任何通知并给出 node --test 用法', async () => {
  const readme = await readFile(readmePath, 'utf8');
  assert.match(readme, /不发送任何通知|不会发送|不发送通知/);
  assert.match(readme, /node --test/);
  assert.match(readme, /Node\.js\s*24\.16\.0/);
});

test('CLI 运行示例输入并写出可解析的报告文件，退出码为 0', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sev-validator-'));
  const outPath = path.join(dir, 'report.json');
  try {
    const stdout = execFileSync(process.execPath, [cliPath, samplePath, '--out', outPath], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.match(stdout, /分级变更校验完成/);
    assert.match(stdout, /未发送任何真实通知/);
    const report = JSON.parse(await readFile(outPath, 'utf8'));
    assert.equal(report.ok, true);
    assert.equal(report.meta.notificationsSent, false);
    assert.equal(report.summary.highestSeverity, 'SEV-1');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI 对不存在的输入文件以非零退出并输出错误', () => {
  assert.throws(
    () => execFileSync(process.execPath, [cliPath, path.join(repoRoot, 'examples', 'does-not-exist.json')], { cwd: repoRoot, encoding: 'utf8' }),
    (error) => error.status === 1 && /校验失败/.test(error.stderr?.toString() ?? ''),
  );
});
