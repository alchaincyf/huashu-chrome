// tryStartBridge 拉起桥时：
//  1. spawn 失败是异步 'error' 事件，不能让 MCP server 进程崩掉；
//  2. 给子进程当日志的那个 fd 在父进程里要关掉，否则每次拉桥漏一个。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RPC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'lib', 'rpc.js');
const posix = process.platform !== 'win32';
// 起得来但立刻退出的程序。不能用 env：cli.js 带 shebang 且可执行，
// env 会把它当程序跑起来，真的拉起一个桥去抢 8899 端口。
const TRUE = ['/usr/bin/true', '/bin/true'].find((p) => fs.existsSync(p));

function run(execPath) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'huashu-spawn-'));
  const script = `
    import fs from 'node:fs';
    process.execPath = ${JSON.stringify(execPath)};
    const { tryStartBridge } = await import(${JSON.stringify(RPC)});
    const fds = () => fs.readdirSync('/dev/fd').length;
    const before = fds();
    tryStartBridge();
    await new Promise((r) => setTimeout(r, 300));
    console.log(JSON.stringify({ leaked: fds() - before }));
  `;
  try {
    return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('tryStartBridge：spawn 失败时进程不崩', { skip: !posix }, () => {
  const r = run('/nonexistent/node');
  assert.equal(r.status, 0, r.stderr);
});

test('tryStartBridge：不给父进程留日志 fd', { skip: !posix || !TRUE }, () => {
  const r = run(TRUE);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).leaked, 0);
});
