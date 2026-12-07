// `extension --reveal` 找不到 open / xdg-open / explorer 时不能让进程崩掉：
// spawn 的 ENOENT 是异步 'error' 事件，try/catch 接不住。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');

test('extension --reveal：系统里没有打开文件夹的命令时照常退出 0', () => {
  const r = spawnSync(process.execPath, [CLI, 'extension', '--reveal'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: '' }, // 让 open / xdg-open / explorer 都找不到
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!/ENOENT/.test(r.stderr), r.stderr);
});
