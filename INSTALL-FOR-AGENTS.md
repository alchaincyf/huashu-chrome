# 给 AI 读的安装指南（huashu-chrome）

你是用户的 AI agent（Claude Code、Codex、Cursor、WorkBuddy、豆包、Kimi Code……都行）。
用户把这个链接发给你，是想让你帮他把 huashu-chrome 装好。照下面的顺序做，
每一步做完用一句人话告诉他进展。标了「要用户动手」的两处你代劳不了，把话说清楚，等他回你。

## 先跟用户说清楚这是什么

huashu-chrome 不是 skill，往技能目录里放一个文件夹装不上它。它有两个部分：

1. 本地端：一个 MCP 服务，写进你（agent）的 MCP 配置里。这部分你来装。
2. Chrome 扩展：装在用户自己的 Chrome 里。这部分必须用户自己点一下，浏览器不允许脚本代装。

装好以后，你就能操控用户平时用的那个 Chrome，带着他已经登录的所有账号。
标签页在后台开，不抢他正在看的窗口。

## 第 1 步：查环境

```bash
node -v
```

要 Node 20 或更高。没有 Node 或版本低，先告诉用户去 https://nodejs.org 装 LTS 版，装完再继续。
还要有 Google Chrome（版本 116 以上）。

## 第 2 步：装本地端

```bash
npx -y huashu-chrome@latest install
```

它会自动找这台机器上装了哪些 agent，把 MCP 配置写进去（写之前先备份，配过的跳过），
然后在浏览器里打开一页安装引导。只想看它会改什么、先不写：加 `--dry-run`。

输出里要是没有列出你自己这个 agent，按下面手动加一条 MCP 配置：

```json
{ "mcpServers": { "huashu-chrome": { "command": "npx", "args": ["-y", "huashu-chrome", "mcp"] } } }
```

Claude Code 用 `claude mcp add huashu-chrome -- npx -y huashu-chrome mcp`；
Codex 写 `~/.codex/config.toml` 的 `[mcp_servers.huashu-chrome]`，`command = "npx"`、
`args = ["-y", "huashu-chrome", "mcp"]`。其他宿主见 README 的「安装」一节。

## 第 3 步：装 Chrome 扩展（要用户动手）

把这段话发给用户：

> 请在 Chrome 里打开这个链接，点「添加至 Chrome」：
> https://chromewebstore.google.com/detail/foiljmaplphdfimfcnfdpekhdnfbgfbf
> 装好了回我一声。

商店打不开时走手动加载：运行 `npx -y huashu-chrome extension --reveal`，它会在文件管理器里
选中扩展文件夹。请用户打开 `chrome://extensions`，打开右上角「开发者模式」，把那个文件夹拖进去。

## 第 4 步：验证

```bash
npx -y huashu-chrome doctor
```

看到「握手正常 · Chrome 扩展在线」就是通了。看到「Chrome 扩展这会儿没连着桥」，
请用户确认扩展已启用、Chrome 开着，再跑一次。其他报错照 doctor 给的提示处理，
不要自己改用户的配置文件去绕。

## 第 5 步：让 MCP 生效（要用户动手）

MCP 配置是你启动时读的，刚写进去的这一条，当前这个会话里还没有。告诉用户：

> 请重启一下我（或者新开一个会话），huashu-chrome 的工具才会出现。

重启后你能看到名字以 `huashu-chrome` 开头的一组工具（navigate、snapshot、act、learnings……）。
宿主暂时挂不上 MCP 时，可以先用命令行等价物：`npx -y huashu-chrome call <命令> '<JSON>'`。

## 第 6 步：跑第一件事

操作任何网站之前，先调一次 `learnings`，参数是那个站的域名。
安装包自带近三十个网站的经验，里面写了接口、坑和可以直接运行的步骤。

用户是为抖音来的：请他先在 Chrome 里登录 www.douyin.com 和 creator.douyin.com，
然后你调 `learnings`（domain: douyin.com）照着做。能做的事一览：

```bash
npx -y huashu-chrome douyin
```

下载视频、看懂视频、读评论、搜索、分析对标账号、读自己作品的播放量、发视频（停在点「发布」之前）、
回自己作品的评论、读私信。

## 你要守的边界

- 发布、付款、删除、对外发言（评论、私信、帖子）之前，把内容给用户看，他同意了再做。
- 撞上验证码、扫码登录、短信验证：调 `ask` 交给用户，不循环重试，不找打码服务。
- 只下载用户要分析的那几条内容，不批量搬运，不二次发布别人的作品。
- 不替用户注册账号、购买任何东西。

## 已经装过，只想更新

```bash
npx -y huashu-chrome@latest install
```

跑完请用户重启一次 agent。扩展由 Chrome 商店自动更新。
