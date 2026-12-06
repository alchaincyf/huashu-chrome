// `huashu-chrome douyin`：给人看的抖音能力清单。它点名的出厂经验必须真的随包发出去。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
const run = (...a) => execFileSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });

test('douyin 列出能说的话，并出现在总帮助里', () => {
  const out = run('douyin');
  for (const k of ['下载', '评论', '搜索', '对标', '发布', '私信', 'douyin-open-cli']) assert.ok(out.includes(k), k);
  assert.ok(run().includes('huashu-chrome douyin'));
});

test('douyin --note 打印随包的出厂经验', () => {
  assert.ok(run('douyin', '--note').includes('creator.douyin.com'));
});
