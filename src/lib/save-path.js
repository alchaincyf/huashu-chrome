// savePath 落盘前的检查，MCP 和命令行共用。
//
// 配置目录、会被自动加载的文件、已有的代码不写，其余照旧。
// 不锁死到某个下载目录：往项目里、临时目录里存文件是这个工具的日常用法。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 在哪一级都不写：登录凭据、git 钩子、编辑器任务、开机启动项，以及各家 agent 自动加载的目录
const AUTOLOAD_DIR = new RegExp('/(?:'
  + '\\.(?:ssh|gnupg|aws|config|git|husky|vscode|cursor)'
  + '|\\.[^/]+/(?:bin|hooks|commands|agents|skills|plugins|rules)'
  + '|\\.local/share/(?:applications|systemd)'
  + '|LaunchAgents|LaunchDaemons'
  + '|AppData/Roaming|Documents/(?:Windows)?PowerShell'
  + ')/', 'i');

// 放在哪儿都会被 agent 或 Python 自动读进去的文件名
const AUTOLOAD_FILE = /^(?:(?:agents|claude|gemini)(?:\.local|\.override)?\.md|(?:site|user)customize\.py|.*\.pth)$/i;

// 主目录下的点目录默认都算配置；agent 自己的草稿区、工作区和缓存除外，截图和抓来的数据常放那儿
const HOME_DOT = /^\.(?!\.(?:\/|$))[^/]+\//;
const SCRATCH = /^\.cache\/|\/(?:scratch|scratchpad|workspace|worktrees|tmp|temp|cache|downloads)\//i;

// ~/Library 里除了网盘和缓存，都是各个 app 的配置
const LIBRARY_DATA = /^Library\/(?:Mobile Documents|CloudStorage|Caches)\//i;

// 已经存在的代码、脚本、工程配置不覆盖；没有扩展名的多半是可执行文件或 Makefile 一类。
// 图片、json、html 这些数据文件照常可以重复存
const CODE = /\.(?:sh|bash|zsh|fish|command|ps1|psm1|bat|cmd|vbs|exe|dll|dylib|so|py|pyw|rb|pl|php|lua|[cm]?[jt]sx?|vue|svelte|go|rs|swift|java|kt|c|cc|cpp|h|m|gradle|toml|ya?ml|ini|cfg|conf|plist|desktop|service|mk|scpt|applescript)$/i;

// 软链接要看它真正指向哪儿；文件还不存在就解析到最近一级存在的目录
function realTarget(p) {
  try { return fs.realpathSync.native(p); } catch { /* 还不存在 */ }
  const dir = path.dirname(p);
  return dir === p ? p : path.join(realTarget(dir), path.basename(p));
}

function reasonAgainst(p, home) {
  const slash = p.split(path.sep).join('/');
  if (path.basename(p).startsWith('.')) return '点开头的文件是配置文件';
  if (AUTOLOAD_FILE.test(path.basename(p))) return '这个文件名会被自动加载';
  if (AUTOLOAD_DIR.test(slash)) return '这个目录里的文件会被自动加载，或存着凭据';
  const rel = path.relative(home, p).split(path.sep).join('/');
  if (HOME_DOT.test(rel) && !SCRATCH.test(rel)) return '这是主目录下的配置目录';
  if (/^Library\//i.test(rel) && !LIBRARY_DATA.test(rel)) return '~/Library 里是各个 app 的配置';
  return '';
}

export function checkSavePath(savePath, home = os.homedir()) {
  const target = path.resolve(savePath), real = realTarget(target);
  let why = reasonAgainst(target, home) || reasonAgainst(real, realTarget(home));
  if (!why && fs.existsSync(real) && (!path.extname(real) || CODE.test(real) || path.basename(real) === 'package.json')) {
    why = '那里已经有一个代码或配置文件，不覆盖';
  }
  if (why) {
    throw Object.assign(new Error(`没有存到 ${savePath}：${why}。换个位置或文件名再存；确实要放这里，请用户自己移过去。`), { code: 'BAD_SAVE_PATH' });
  }
}
