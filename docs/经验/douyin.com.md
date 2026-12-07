# 抖音（www.douyin.com ＋ creator.douyin.com）

2026-12-05 起，抖音开放CLI收回了大部分能力：搜索、评论、发视频、看别人作品的文稿都做不了了；下载视频、翻别人主页、私信，CLI 本来就没有。这一页把这些事在用户自己已登录的浏览器里补上，按任务组织，每节写清怎么做、实测日期和边界。页面和接口会改版，与现场不符时以现场为准。

| 要做的事 | 抖音开放CLI（1.0.12，2026-12-06） | 浏览器（本页） |
|---|---|---|
| 自己的作品列表＋点赞评论收藏分享 | ✅ `video list` | 也行，还多一个真实播放量（§4） |
| 自己作品的文稿 | ✅ `video text` | — |
| 收藏夹 | ✅ `user favorites` | — |
| 发视频 | ❌ 已删 | §1 |
| 下载视频 | ❌ 没有 | §2 |
| 看懂视频、别人作品的文稿 | ❌ 只能查自己的 | §3 |
| 别人作品的数据；自己作品的播放量、留存、画像 | ❌ | §4 |
| 读评论、回评论、发评论 | ❌ 已删 | §5 |
| 搜索视频、找人 | ❌ 已删 | §6 |
| 对标账号的主页作品 | ❌ 没有 | §7 |
| 私信 | ❌ 没有 | §8 |
| AI分身 | ❌ 已删（1.0.11 命令还在但接口报「该能力API已下线」，1.0.12 把 `avatar`、`high-code-avatar` 两组 17 条命令整个删了） | 抖音自带的分身没有；回自己作品的评论见 §5 |

分工：CLI 能做的走 CLI（抖音自己开放的授权接口，也不占浏览器这边的请求预算），做不了的走浏览器。用户只要表里 CLI 那三件事又没装 CLI，可以引导安装（§0）；其余直接用浏览器，不必先装 CLI。

## 0. 抖音开放CLI：安装、登录、现状

- 安装指南只认抖音开放平台的这个地址：https://lf-aihub.douyinpic.com/obj/developer/douyin-open-cli/douyin-open-cli-installation-guide.md 。macOS／Linux：
  ```sh
  tmp_dir="$(mktemp -d)"
  curl --fail --location --proto '=https' --proto-redir '=https' \
    'https://lf-aihub.douyinpic.com/obj/developer/douyin-open-cli/install.sh' \
    --output "$tmp_dir/install.sh" && sh "$tmp_dir/install.sh"
  export PATH="$HOME/.local/bin:$PATH"
  ```
  Windows 用指南里的 `install.ps1`。装完 CLI 在 `~/.local/bin/douyin-open-cli`，自带 Skill 在 `~/.agents/skills/douyin-open-cli/`，参数细节查它。
- 扫码登录（agent 用非阻塞流程）：`douyin-open-cli auth login --begin` 返回二维码图片路径，**把图直接展示给用户**，等他说扫完再 `auth login --complete`，最后 `auth status` 里 `logged_in=true` 才算成功。二维码约 10 分钟过期。登录有效期：抖音开放平台的发布文章说一次扫码有效 1 天，还没有到期实测；约 6 小时一次的票据到期会自动续（2026-12-04 实测）。**`auth status` 显示 `credential_status: expired`、`logged_in: false` 时，业务命令可能照样能跑**（2026-12-05 一次观察：此时 `video list` 成功），先实际调一次命令，报 `AUTH_REQUIRED` 再请用户重扫。
- 使用前告诉用户：一次授权会拿到当前版本的全部默认权限，CLI 内置的设备 SDK 会上报指标。撤销授权在抖音「设置—授权管理」。
- CLI 会自己升级，能力会变（2026-12-05 一夜从 1.0.10 升到 1.0.11，又少了一批命令；12-06 的 1.0.12 再删掉 AI分身，业务命令只剩 `video list`、`video text`、`video parse`、`user favorites` 四条）。报 `unknown command` 或「该能力API已下线」时，先 `douyin-open-cli --version`、`douyin-open-cli <组> --help` 核现状，再回到上表。命令还在不代表服务端还开着。

## 通用：签名、限流、验证码、后台标签页

- **www 的接口要签名，别自己算**：在已登录的 www.douyin.com 标签页里，用同源 `XMLHttpRequest` 发相对路径请求，页面自己的签名层会自动补上 `a_bogus`。把 performance 里的 URL 拿出来用 `fetch` 工具重放不可靠：2026-10-20 重放 `aweme/post` 返回了 HTML，同日重放 `discover/search`、10-30 重放 `search/item` 又成功过。下面的「页面助手」已经封装好。
- **creator.douyin.com 的读接口不用签名**：页面里 `fetch(url, {credentials:'include'})` 或 `fetch` 工具都行（2026-11-01 起多次复验，2026-12-05 再验）。
- **节制**：请求之间留 1.3 秒。评论和主页作品一个会话加起来别超过约 100 次请求。搜索最敏感，一个会话搜 3 到 5 个词。
- **验证码**：返回里出现 `verify_check`、请求挂起不返回、或页面出现「依次点击文字」浮层（iframe `rmc.bytedance.com/verifycenter`），就是撞上了。停下，用 `ask` 请用户在那个标签页里过一次，不循环重试，不用打码服务。2026-10-30 连发约 15 页评论时弹过一次。
- **后台标签页会节流定时器**：eval 里用 `setTimeout` 轮询页面状态，2026-12-05 一次 500ms 轮询的 eval 跑了 32 秒还没回来。等页面状态用 `wait` 工具；长任务让 eval 把结果写进 `window` 变量，下一次 eval 再取；翻页用 `fetch` 工具的 `pages`。
- **登录掉了**：creator 的 `work_list` 返回 `status_code=8`，或页面跳到扫码页。用 `ask` 请用户扫码，`until:{urlContains:"creator-micro"}`。
- **落盘**：页面里往 127.0.0.1 POST 结果落盘不稳：2026-10-21 在 creator 页成功过，10-30 和 11-01 两次一直挂起，原因没查清。已验证的替代： `URL.createObjectURL(new Blob([json]))` 拿 blob 链接，再 `fetch` 工具 `binary:true, via:"page", savePath` 写盘。

- 后台标签页截图前先等图：评论头像（`.comment-item-avatar img`）和封面是懒加载，没等到 `img.complete` 就截会是一排灰占位；视频区要先 `video.currentTime=3` 才有画面，否则是黑屏。（2026-12-06 实测，视频页与评论区）
- 高赞评论不一定在前两页：接口默认排序下，一条 5162 赞的评论排在第 40 条之后。要「赞最高的几条」至少翻到 100 条再排序。（2026-12-06 一次观察）
- 页面助手要等页面初始化完再调：视频页 `wait idle` 一过就注入助手、马上调 `__dy.comments`，评论接口返回 200 但 `responseText` 是空串，助手把它报成 `{blocked:true}`；同一时刻 `__dy.detail` 正常。等页面出现「全部评论」再调，同样的请求被页面自动补上签名参数（`verifyFp` 等），正常返回约 95KB。（2026-12-07 前后两次对照；推测是签名层还没挂上，没有进一步确认）
- 隐藏的 verifycenter iframe 不等于撞上验证码：视频页上常驻一个 `display:none`、宽高为 0 的 `rmc-nocaptcha` iframe。判断时看它是否可见、有没有「依次点击文字」浮层，别只看 iframe 在不在。（2026-12-07）
- 核对页面发了哪些请求用 `network` 工具：页面待久了 `performance.getEntriesByType('resource')` 会停在 250 条（缓冲区满），之后的请求查不到。（2026-12-07）
- 刷新视频页先核地址：`network` 加 `reload:true` 刷新 `www.douyin.com/video/<作品ID>`，一次落到了 `/jingxuan?modal_id=<另一条作品ID>`，读到的是别的视频。刷新后先看 URL，不对就重新 `navigate`。（2026-12-07 一次观察）

## 页面助手（www.douyin.com）

在任一已登录的 www.douyin.com 页面里整段 `eval` 一次，之后 `await __dy.detail(...)` 这样调。返回精简 JSON；`{blocked:true}` 是撞上验证码（页面还没初始化完时也会出现，见上一节），`{throttled:true}` 是搜索被限流。2026-12-05 整段实测通过。

```js
(() => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const get = path => new Promise(res => {
    const q = new XMLHttpRequest();
    q.open('GET', path); q.withCredentials = true; q.timeout = 20000;
    q.onload = () => { try { res(JSON.parse(q.responseText)); } catch { res({ __blocked: true, raw: q.responseText.slice(0, 120) }); } };
    q.onerror = q.ontimeout = () => res({ __blocked: true, raw: 'network/timeout' });
    q.send();
  });
  const B = 'device_platform=webapp&aid=6383&channel=channel_pc_web';
  const brief = a => ({
    id: a.aweme_id, desc: a.desc, create_time: a.create_time,
    duration_s: Math.round((a.duration || a.video?.duration || 0) / 1000),
    author: { nickname: a.author?.nickname, sec_uid: a.author?.sec_uid, followers: a.author?.follower_count },
    stats: { digg: a.statistics?.digg_count, comment: a.statistics?.comment_count,
      collect: a.statistics?.collect_count, share: a.statistics?.share_count },
    is_top: a.is_top || 0, is_image: !!a.images?.length,
  });
  const playUrl = v => {
    const m = (v?.bit_rate || []).find(b => b.play_addr && !/media-video-/.test(b.play_addr.url_list[0]));
    return m?.play_addr.url_list[0] || v?.play_addr?.url_list[0] || null;
  };
  window.__dy = {
    async detail(id) {
      const d = await get(`/aweme/v1/web/aweme/detail/?${B}&aweme_id=${id}`);
      if (d.__blocked) return { blocked: true, raw: d.raw };
      const a = d.aweme_detail;
      if (!a) return { error: 'not_found', status: d.status_code, filter: d.filter_detail };
      return { ...brief(a), play_url: playUrl(a.video), cover: a.video?.cover?.url_list[0],
        images: (a.images || []).map(i => i.url_list?.[0]) };
    },
    async comments(id, n = 60) {
      const out = []; let cursor = 0;
      while (out.length < n) {
        const d = await get(`/aweme/v1/web/comment/list/?${B}&aweme_id=${id}&cursor=${cursor}&count=20&item_type=0`);
        if (d.__blocked) return { blocked: true, got: out.length, comments: out };
        const cs = d.comments || [];
        out.push(...cs.map(c => ({ cid: c.cid, text: c.text, digg: c.digg_count, replies: c.reply_comment_total, time: c.create_time, ip: c.ip_label })));
        if (!d.has_more || !cs.length) break;
        cursor = d.cursor; await sleep(1300);
      }
      return { sampled: out.length, comments: out.sort((a, b) => (b.digg || 0) - (a.digg || 0)) };
    },
    async search(keyword, { count = 20, sort = 1, days = 0, maxPages = 3 } = {}) {
      const since = days ? Date.now() / 1000 - days * 86400 : 0;
      const out = []; let offset = 0, sid = '', seen = 0;
      for (let p = 0; p < maxPages && out.length < count; p++) {
        const d = await get(`/aweme/v1/web/search/item/?${B}&search_channel=aweme_video_web&keyword=${encodeURIComponent(keyword)}&sort_type=${sort}&offset=${offset}&count=${offset ? 10 : 20}&search_id=${sid}`);
        const nil = d.search_nil_info?.search_nil_type;
        if (d.__blocked || nil === 'verify_check') return { blocked: true, got: out.length, items: out };
        if (nil === 'service_empty' && !seen) return { throttled: true, items: [] };
        const items = (d.data || []).map(x => x.aweme_info).filter(Boolean);
        seen += items.length;
        out.push(...items.filter(a => !since || a.create_time >= since).map(brief));
        if (!d.has_more || !items.length) break;
        offset = d.cursor; sid = d.log_pb?.impr_id || sid; await sleep(1300);
      }
      return { keyword, sort, days, scanned: seen, items: out.slice(0, count) };
    },
    async posts(secUid, pages = 3) {
      const out = []; let cur = 0;
      for (let p = 0; p < pages; p++) {
        const d = await get(`/aweme/v1/web/aweme/post/?${B}&sec_user_id=${secUid}&max_cursor=${cur}&count=18&publish_video_strategy_type=2`);
        if (d.__blocked) return { blocked: true, got: out.length, items: out };
        const list = d.aweme_list || [];
        out.push(...list.map(brief));
        if (!d.has_more || !list.length) break;
        cur = d.max_cursor; await sleep(1300);
      }
      return { sec_uid: secUid, items: out };
    },
  };
  return 'ok: window.__dy ready';
})()
```

调用：`__dy.detail('<作品ID>')`、`__dy.comments('<作品ID>', 60)`、`__dy.search('<关键词>', {count:20, days:7, maxPages:3})`、`__dy.posts('<sec_uid>', 3)`。作品ID是链接 `www.douyin.com/video/<作品ID>` 里那串数字；分享口令里的 `v.douyin.com/xxx` 用 `curl -sI` 看 Location 能拿到。

## 1. 发视频（creator.douyin.com）

CLI 不能发了；它在的时候，单次上传请求 120 秒超时写死，慢网也传不完。网页端上传是 2026-12-04 实发过的路，2026-12-05 又把整套表单走到「发布」之前复验了一遍。**默认停在点「发布」之前**，把清单给用户看，用户说发才发。

## 剧本：打开视频上传页并确认已登录

起点 `creator.douyin.com/creator-micro/content/upload`，2026-12-05 实测。断言没过，多半是跳到了扫码登录页，用 `ask`。最后一步会报告有没有「你还有上次未发布的视频」：有的话先问用户要不要继续那份草稿，别替他放弃。

```act
[
  {"do": "navigate", "url": "https://creator.douyin.com/creator-micro/content/upload"},
  {"do": "wait", "for": "text", "value": "上传视频", "timeout": 20000},
  {"do": "assert", "cond": {"urlContains": "creator-micro/content/upload"}},
  {"do": "read", "contains": "未发布的视频"}
]
```

接着：

1. **传视频**：`upload` 工具 `selector:"input[type=file]"`（页面上只有一个，不会弹系统文件框）。2026-12-05 一个 1MB 的测试片约 2 秒后跳到 `/creator-micro/content/publish?enter_from=publish_page`。表单出来不等于视频传完，大文件要等上传进度走完再发布。
2. **标题**：`input[placeholder*="标题"]`，原生 value setter 加 `input` 事件，计数器会跟着变（2026-12-05 实测）。上限 30 字，英文字母也按 1 字算。
3. **简介**：`.zone-container.editor-kit-container`。空框时 focus 后派发一次 `ClipboardEvent('paste')`，`clipboardData` 里放 text/plain，多段换行能保留（2026-12-05 实测）。替换已有内容：真实点击编辑器 → 真实 `Meta+a`（Windows 用 Ctrl）→ 真实 `Backspace` → 回读为空 → 再 paste。`selectAllChildren` 加 `insertText` 会让编辑器内部模型失步，出现文字重复。
4. **话题**：paste 进去的 `#xxx` 只是纯文本，不生效。每个话题：真实点击「#添加话题」→ 确认光标前一个字符是 `#` → `execCommand('insertText', 关键词)` → 每 300ms 找一次联想项，最多 6 秒：取文本精确匹配 `^#关键词\s*[\d.]+[亿万]?$` 的**最小**一个 `[class*=tag-hash]` 元素，点它。验收看简介 DOM 里话题在 `[data-mention]` 里、蓝底。流程在 2026-10 到 12 月多次实发里用过。2026-12-02 一次观察：第 6 个话题选不成实体，按 5 个以内排。2026-10-30 一次观察：有的话题会被识别成平台活动（`data-mention="activity"`），发布后照样带 hashtag_id。
5. **封面（必填）**：点竖封面「选择封面」（取元素中心坐标真实点击）打开弹窗。上传口是 `.semi-upload` 里文字含「点击上传文件或拖拽文件到这里」的那个 `input.semi-upload-hidden-input`（在「上传封面」方块下；2026-12-05 只有它一个命中）；弹窗里另一个 `.semi-upload` 是「生成参考图」，投错了封面不会变。先给它打个 data 标记再 `upload(selector)`，然后 JS `click()` 弹窗里的「完成」。横封面会自动同步竖封面；要用自己的 4:3 图，弹窗里点「设置横封面」再投一次。等表单上「封面检测」走完。（2026-12-05 实测：JS 点「完成」生效，横封面已同步）
6. **其他**：「自主声明」是单选（内容由AI生成／个人观点／含营销推广信息……），AI生成和营销推广只能二选一，商单先问用户。定时发布的可选范围以表单提示为准（2026-10-15 页面写的是「2 小时后及 14 天内」，此前一天曾设成过不到 2 小时的），输入框按**浏览器本地时区**解释，本机不在北京时间要换算（2026-10-31、12-02）。2026-10-14 发布页全文没找到「原创」二字，没有原创声明入口。2026-12-02 一个「0元入驻」账号要先缴创作者保证金，网页端才能挂购物车（手机端从橱窗能挂）；缴费交给用户本人。
7. **给用户看的清单**：文件名和时长、标题、简介全文、话题是否都变蓝、横竖封面、自主声明、可见范围、定时时间。用户说发，才真实点击「发布」（请求 `POST /web/api/media/aweme/create_v2/`），页面跳到 `content/manage`。
8. **发完核对**：`work_list`（见 §4，必须带 `scene=star_atlas&device_platform=android&aid=1128`，不带的话定时作品查不到，会被误判成没发）按标题找，别取第一条：未到点的定时作品排在最前面。核 `text_extra` 每个话题有 `hashtag_id`；下载 `Cover.url_list[0]` 看图，确认封面对。刚发出是审核中（`status.self_see=true`），几分钟后变 false。
9. **没发、要离开表单**：离开后上传页会问「你还有上次未发布的视频，是否继续编辑？」。确定是自己这次演练留下的才点「放弃」，不确定就问用户。2026-12-05 从表单页 navigate 走时工具报了 32 秒超时，其实已经跳过去了，先看一眼地址再决定要不要重试。

已发布作品：每条最多改 5 次（换封面、改标题）。定时中的作品不能单独改标题（返回 -5）。改可见范围、删除、换封面的细节见文末。

## 2. 下载视频

1. `__dy.detail('<作品ID>')` 拿 `play_url`。它选的是 URL 里不含 `media-video-` 的那一档，是带音轨的合流 mp4。
2. `fetch` 工具：`url: play_url, binary: true, savePath: "<绝对路径>.mp4"`，走默认的扩展通道。2026-12-05 实测一条 39 秒的视频 6.2MB，一次存好，ffprobe 有 h264＋aac。**别加 `via:"page"`**：CDN 是跨域的，页面通道直接报 `Failed to fetch`。同一天另一次下载（同一条视频、另一个 CDN 节点）扩展通道 32 秒超时、文件没落地：超时后先看文件在不在，不在就别重试同一调用，改走下面的 curl。
3. 不用浏览器也行：`curl -L -e https://www.douyin.com/ -o out.mp4 "<play_url>"`。
4. `play_url` 带时效，拿到尽快下。下载失败、文件只有几 KB，回页面重新取一次 detail。
5. 只拿到纯视频流（URL 带 `media-video-hvc1/avc1`）时，音频在 `video.bit_rate_audio[0].audio_meta.url_list.main_url`，用 `ffmpeg -c copy` 合并。图文作品没有视频，图在 `images`。

边界：只下用户要分析的那几条。不批量搬运，不二次发布别人的作品。

## 3. 看懂视频（逐字稿、前3秒、剪辑、配乐）

浏览器只负责拿到文件（§2），理解交给能直接看视频、听声音的模型。推荐豆包 Seed 2.1 lite（火山方舟，模型 ID `doubao-seed-2-1-lite-260915`），一次调用同时看画面、听口播，中文转写准。

- 需要用户**自己的**火山方舟 API Key（console.volcengine.com/ark 创建，在「开通管理」里开通这个模型），按量计费。用户没有就讲清楚，别替他注册，也别用别人的 key。
- 现成脚本：huashu-douyin-kit 的 `scripts/understand.py`（https://github.com/alchaincyf/huashu-douyin-kit），`--mode transcript` 出逐字稿（只送音频，按 5 分钟切段并行），`--mode breakdown` 拆前3秒、分段结构、画面手法、字幕花字、配乐、结尾，`--prompt` 自定义问题。
- 自己写调用：`POST https://ark.cn-beijing.volces.com/api/v3/chat/completions`，`messages[0].content` 放 `{"type":"video_url","video_url":{"url":"data:video/mp4;base64,<…>","fps":1}}` 和一段文字提示。超过 40MB 先压到 480p；超过 5 分钟把 fps 降到 0.5 或 0.2，画面细节会粗一些，要告诉用户。
- 2026-12-05 实测（huashu-douyin-kit）：25 秒口播视频转写约 7 秒、逐字稿和原声一致；拆解约 43 秒、约 1.3 万 token，字幕颜色位置、录屏还是真人、几秒一切、有没有配乐都对得上。
- 自己作品的文稿，CLI `video text` 更省事，不用下载。

边界：视频会发到火山方舟。用户自己的、涉及隐私的视频，先问再送。模型写的是它看到听到的，不是事实核查，引用视频里的数字要标明出处。

## 4. 读数据

**别人的作品**：`__dy.detail` 给点赞、评论、收藏、分享、作者粉丝数。www 接口的 `play_count` 是 0（2026-10-20 调研），别人的播放量拿不到。

**自己的作品**（creator.douyin.com 页面里）：

- 作品列表：`/janus/douyin/creator/pc/work_list?status=0&count=12&max_cursor=0&scene=star_atlas&device_platform=android&aid=1128`。`aweme_list[].statistics.play_count` 是真实播放量，同时有 digg／comment／collect／share／forward。2026-12-05 实测 12 条约 1.8 秒。
  - 翻页手动取游标：`max_cursor` 从 0 开始，换成上一页返回的 `max_cursor`，`has_more` 为假就停。
  - 列表头部是置顶作品和未到点的定时作品，要「最近 N 条」先按 `create_time` 重排。
  - `status.private_status=1` 是仅自己可见；`aweme_type=43` 是文章。
- 单条作品详情页 `/creator-micro/work-management/work-detail/<作品ID>`：总览有完播率、2秒跳出率；「流量分析」有 5 秒完播率、平均播放时长、流量来源，`read_text` 读。（2026-10-21）
- 逐秒留存：`/janus/douyin/creator/data/realtime/analysis/data_center?user_id=&item_id=<作品ID>&analysis_type=1`，`analysis_trend.current_item` 是 `{key:"00:05", value:留存比例}`；`analysis_type=7` 是每秒离开占比。2秒跳出率 = 1 − 第2秒留存。（2026-10-21）
  - 采样间隔不一定是 1 秒：一条 3 分 32 秒的作品返回 107 个点，`key` 是 `00:00`、`00:02`、`00:04`……每 2 秒一个，对齐时间轴前先看间隔。（2026-12-07）
  - 同一返回里还有 `analysis_trend.similar_author`：格式和点数与 `current_item` 相同，按名字看是同类作者的留存曲线，可以直接叠在一起对比。顶层 `valley_list` 形如 `{"<类型>": [{start:"2", end:"4"}]}`，start／end 是秒数（字符串），标出流失低谷；`valley_related_items` 与它同键，内容没细看。（2026-12-07）
- 观众画像：详情页切「观众分析」，页面会发 `/janus/douyin/creator/data/fans/item/portrait?...&item_id=` 和 `/fans/item/others?...&item_id=`，从 performance 取 URL 原样 fetch。性别年龄在页面上是图表，只能走接口。`others` 里的 `audience_prefer_similar_authors` 是「观众还看谁」。（2026-10-30）
- 封面点击率：数据中心 → 投稿作品 →「投稿列表」，接口 `POST /dp/douyin/v1/creator/item/item_summary`。很多作品显示「-」，小样本会出 100%，只当参考。（2026-10-21）
- 账号总览：`/web/api/media/user/info/` 的 `follower_count`、`total_favorited`、`aweme_count`。

## 5. 评论

**读别人作品的评论**（www）：`__dy.comments('<作品ID>', 60)`，按赞数排好。2026-12-05 实测 2 页 40 条约 5.6 秒。楼中楼：`/aweme/v1/web/comment/list/reply/?device_platform=webapp&aid=6383&channel=channel_pc_web&item_id=<作品ID>&comment_id=<评论ID>&cursor=0&count=20&item_type=0`，同样在页面里用 XHR 发。这个接口的 `total` 含楼中楼，别当一级评论数。

**抓自己作品的全部评论**（creator，2026-11-01 实测）：在 `creator.douyin.com` 页面里用 fetch 调评论管理的读接口。**不带 msToken、a_bogus 也返回 status_code 0**：

- 主评论：`/web/api/third_party/aweme/api/comment/read/aweme/v1/web/comment/list/select/?aweme_id=&cursor=0&count=20&comment_select_options=0&sort_options=0&channel_id=618&app_id=2906&aid=2906&device_platform=webapp`
  - `total` 是主评论数，不含回复；用 `has_more`、`cursor` 翻页。
- 回复：`.../comment/list/reply/?item_id=&comment_id=&cursor=0&count=20&<同样的尾参>`
  - 用每条主评论的 `reply_comment_total` 求和，核对回复数。
  - `reply_to_reply_id` 不为 0，表示回复的是另一条回复。
- 后台标签页里别在 eval 里循环翻页，会被限速到每分钟几步（2026-11-05）。主评论用 `fetch` 工具：url 去掉 `cursor`，`pages:{param:"cursor", from:0, step:20, max:<ceil(total/20)>}` 加 `savePath` 一次翻完；max 按 total 算，给多了会一直翻空页。回复用一次 eval 里 `Promise.all` 并发发完。

**回自己作品的评论**（creator，2026-12-05 起持续实发）：在 creator.douyin.com 任一页里用页面的 `XMLHttpRequest` 发，会自动带签名：

```
POST /aweme/janus/creator/comment/aweme/v1/web/comment/multi_publish/?aweme_id=<作品ID>&text=<urlencode正文>&reply_to_comment_ids=<评论ID>&channel_id=618&aid=2906&device_platform=webapp
Content-Type: application/json
body：{"aweme_id":"<作品ID>","text":"<正文>","reply_to_comment_ids":"<评论ID>","channel_id":618}
```

返回 `comments[0].comment.cid` 就是成功。返回 `code:4` 先核 `aweme_id` 是不是这条评论所在的作品（文章和视频别填混）。正文太长会报「评论字数超出限制」，控制在约 100 字内。UI 路径也行：`/creator-micro/interactive/comment` 找到评论，真实点击「回复」，填正文，点「发送」，提示「回复成功」后用上面的回复读接口回读。评论管理列表有时没同步到最新（2026-12-05 一次观察），找不到就按评论ID直接用上面的接口回。

**发一级评论**（www，2026-12-05 实测）：作品所在的 www.douyin.com 页面里 `POST /aweme/v1/web/comment/publish`，`application/x-www-form-urlencoded`，字段 `aweme_id`、`text`、`text_extra`（没有 @ 和话题就传 `[]`）。2026-12-05 在网页和创作者中心都没找到置顶评论的入口。

边界：评论是用户在对外说话。每条正文先给用户看，用户同意才发。不去别人作品下批量评论、刷评、营销。

## 6. 搜索

- `__dy.search('<关键词>', {count:20, sort:1, days:7, maxPages:3})`。`sort` 0 综合、1 最多点赞、2 最新。2026-12-05 实测一页 20 条约 5 秒；按「最多点赞」返回的顺序并不严格按赞数，要排名就自己按 `stats.digg` 再排一次。
- 接口的发布时间筛选不生效，`days` 是脚本按 `create_time` 在本地过滤的，「最近7天＋按赞」能留下的条数少，要多翻几页。
- 翻页：首页 `count=20`，之后 `count=10`，`offset` 用上一页的 `cursor`，`search_id` 用第一页的 `log_pb.impr_id`。单个排序最多翻出约 82 条（按赞）或约 420 条（综合）。（2026-10-20）
- **限流**：2026-12-05 连搜约 6 次后开始返回空结果（`search_nil_type: service_empty`），搜索页也搜不出东西。一个会话搜 3 到 5 个词，返回 `throttled` 就停，半小时以后再搜。
- 话题页 `www.douyin.com/hashtag/<话题ID>` 比搜索全，话题ID在作品 `text_extra[].hashtag_id`。
- 找人：搜索页 `search/<昵称>?type=user`，页面自己发的 `aweme/v1/web/discover/search/` 里 `user_list[].user_info` 有 `sec_uid`、粉丝数。

## 7. 对标账号

1. 拿 `sec_uid`：主页链接 `www.douyin.com/user/<sec_uid>`；分享口令里的 `v.douyin.com/xxx` 用 `curl -sI` 看 Location 里的 `/share/user/<sec_uid>`；或任一作品 detail 的 `author.sec_uid`。
2. `__dy.posts('<sec_uid>', 5)`，一页 18 条。2026-12-05 实测 2 页 37 条约 12 秒，没触发验证码。头部有置顶作品（`is_top=1`），算「近期表现」时先剔掉或按 `create_time` 排。
3. 粉丝、获赞：主页 `read_text` 里「粉丝 … 获赞」那一段，或作品 detail 的 `author.followers`。
4. 别人的播放量、完播率、观众画像都拿不到，只有四项互动。

## 8. 私信（只读）

## 剧本：打开创作者中心私信列表

2026-12-05 实测，页面要十几秒才加载完。之后 `read_text` 读会话名、日期、最后一条消息。

```act
[
  {"do": "navigate", "url": "https://creator.douyin.com/creator-micro/data/following/chat"},
  {"do": "wait", "for": "text", "value": "陌生人私信", "timeout": 25000}
]
```

- 分「全部／朋友私信／陌生人私信／群消息」四个 tab。部分消息只显示「你收到一条新类型消息，请打开抖音app查看」，网页读不到（2026-12-05 仍是这样）。
- 别人主页上的「私信」按钮是给对方发私信用的，读自己的私信不要点它。
- 边界：私信内容只给用户本人看，不写进经验、不外传。这里只整理了读，没整理回私信的做法。

## 附：已发布作品的管理（creator.douyin.com）

依据 2026-09-18 到 12-02 的本机实测。会改动线上作品，只在用户授权范围内做。

**换封面**

- 编辑页 `/creator-micro/content/post/video?mid=<作品ID>&enter_from=edit_item`。页面上有竖封面、横封面两个 `[class*=coverControl]`，按文字「竖封面」「横封面」定位，别写死索引。
- 编辑页可能同时存在视频、横封面、竖封面等多个`input[type=file]`。指定当前封面编辑器里的selector，上传口同 §1 第 5 步。
- 已发布作品的编辑页里，弹窗底部的抽帧条要十几到几十秒才加载完，加载完会把刚上传的图覆盖回视频帧。弹窗打开后先等约 20 秒再上传，上传后截图确认预览是新图，再点「完成」。
- 临时标记的元素可能因重渲染失效。上传后核对预览及缩略图URL的路径部分，签名query变化不能证明封面已变。
- 封面弹层里的「完成」只更新当前表单，要页面底部「提交修改」或「发布」才提交服务器。uri 变了不等于换成功：要在约 60 秒后下载 work_list 的 `Cover.url_list[0]`、`horizontal_cover.url_list[0]` 逐张看图。
- 提交前对比标题、简介、定时时间等非目标字段。修改已定时作品后会重新进入「审核中」，不要当作无影响的保存。
- 重提后编辑链接里的`iid`可能变化，旧链接会打开空白新建表单。从内容管理进入，先核对表单内容，不能只凭URL判断目标。
- 封面弹层的检测与右侧「发文助手」是不同区域；读取结果时限定容器，避免把另一处的「检测通过」误归给目标封面。补边、模糊背景的图可能被判「边框面积过大」，按目标比例重新构图。
- 截图默认可能缩放，点击坐标优先来自当前元素的`getBoundingClientRect()`。异步刷新后重新获取snapshot，避免复用失效ref。
- 审核中若没有编辑入口，查询当前审核状态，不连续重提。
- 图文作品不能单独换封面，只能从帖子已有图片里选。

**改可见范围、删除**

- 卡片「设置权限」→ 选「仅自己可见」→「保存」，接口 `POST /web/api/media/aweme/update/`，body 里 `visibility_type=1` 是仅自己可见。回读 `private_status=1`。
- 「删除作品」→ 弹窗「确定」要取坐标真实点击才发出 `POST /web/api/media/aweme/delete/`。删除不可逆，必须用户明确点名。

**文章**（`aweme_type=43`）

- 入口：上传页「发布文章」→「我要发文」或「一键导入」（只收 docx/txt/md，导入弹窗里有常驻的 file input）。正文是 tiptap，`document.querySelector('.tiptap').editor` 可以 getJSON／setContent。
- 正文插图、封面、头图的上传按钮是点击时临时建 file input 再 `.click()`，直接点会弹系统文件框。先 eval 改写 `HTMLInputElement.prototype.click`：type=file 时挂到 body、打 data 标记、不调原生 click；再点按钮，`upload(selector)` 塞文件。
- 「其他平台水印」提示会在导入后十几秒到几分钟内分批出现，自己画的终端风格配图也可能被误判；发布前再查一次 `[class*=watermarkTip]`。
- 文章发布后不能编辑，只有设置权限、置顶、删除。
