import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkSavePath } from '../src/lib/save-path.js';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hc-save-')));
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
const at = (p) => path.join(home, p);
const put = (p) => { fs.mkdirSync(path.dirname(at(p)), { recursive: true }); fs.writeFileSync(at(p), 'x'); };
const refused = (p) => assert.throws(() => checkSavePath(at(p), home), { code: 'BAD_SAVE_PATH' }, p);
const allowed = (p) => assert.doesNotThrow(() => checkSavePath(at(p), home), p);

test('会被自动加载或存着凭据的位置，不写', () => {
  for (const p of ['.zshrc', 'proj/.envrc', '.ssh/authorized_keys', '.config/autostart/x.desktop', '.claude/settings.json',
    '.claude/skills/x/SKILL.md', '.local/bin/ls', 'Library/LaunchAgents/x.plist', 'Library/Application Support/App/config.json',
    'proj/.git/hooks/pre-commit', 'proj/.vscode/tasks.json', 'proj/../.ssh/id',
    '.gemini/antigravity/mcp_config.json', '.claude/projects/p/memory/MEMORY.md', 'proj/AGENTS.md', 'proj/CLAUDE.local.md', 'venv/lib/site-packages/x.pth']) refused(p);
});

test('已有的代码和工程配置不覆盖，数据文件可以重复存', () => {
  for (const p of ['proj/run.sh', 'proj/a.py', 'proj/Makefile', 'proj/package.json', 'proj/shot.png', 'proj/page.html', 'proj/data.json']) put(p);
  for (const p of ['proj/run.sh', 'proj/a.py', 'proj/Makefile', 'proj/package.json']) refused(p);
  for (const p of ['proj/shot.png', 'proj/page.html', 'proj/data.json']) allowed(p);
});

test('日常位置照旧：项目、下载、新目录、agent 自己的草稿目录', () => {
  for (const p of ['Downloads/a.zip', 'proj/new/dir/b.js', 'proj/.release/1/shot.png', '.cache/x.png',
    '.gemini/antigravity/brain/1/scratch/a.json', '.claude/projects/p/scratch/a.json', 'Library/Mobile Documents/x.pdf']) allowed(p);
  assert.doesNotThrow(() => checkSavePath(path.join(os.tmpdir(), 'hc-new', 'a.jpg'), home));
});

test('软链接按它真正指向的位置判断', { skip: process.platform === 'win32' }, () => {
  put('.zshrc'); fs.mkdirSync(at('.ssh'), { recursive: true }); fs.mkdirSync(at('links'), { recursive: true });
  fs.symlinkSync(at('.zshrc'), at('links/pic.png'));
  fs.symlinkSync(at('.ssh'), at('links/keys'));
  refused('links/pic.png');
  refused('links/keys/a.txt');
});
