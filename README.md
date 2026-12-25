# 音乐知识库

面向音乐创作 Agent 与人工协作者的作曲知识库。正文用真实乐谱讲清"一个创作问题该怎么落到音符上"，
谱例在 CI 中编译为可缩放乐谱、可播放 MP3 和可下载源码。

- 在线站点：<https://opencadenza.github.io/music-wiki/>
- 开发预览：<https://opencadenza.github.io/music-wiki/dev/scholar-agent-dev/>（`scholar-agent-dev` 的 `content/`，随主站同一次部署发布）
- 协作仓库：<https://github.com/OpenCadenza/music-wiki>
- 内容镜像：`viking://resources/music-wiki/`

## 写一篇文章要满足什么

先看这张表。细节在后续各节，判定由 `pnpm validate` 与 CI 执行。

| 项 | 要求 |
| --- | --- |
| 目录 | 每个公开目录有 `index.md`，且写实质导论 |
| 选题 | 一篇回答一个创作问题，可以取多部作品的片段 |
| 论断 | 落到具体小节与音名，"常用低音支撑"这类说法不可执行 |
| 谱例 | 真实作品，通常 8–20 小节；不接受原创教学模型或仿写 |
| 编码 | `\version "2.26.0"` 恰好一次，`\language "english"`，代码块自包含 |
| 标题 | 代码围栏属性 `title="作曲家 作品号 乐章"` + `location="mm.起–止"` |
| 速度 | 写 `\tempo`，照抄来源乐章 |
| 乐器 | 每个 `\new Staff` 写标准 General MIDI 乐器名的 `midiInstrument` |
| 复用 | 同一段谱例全库只出现一次，别处用链接 |
| 来源 | 书目与许可写进 `provenance/<与 content 相同的路径>.md`；正文可自由引用并指出出处 |

## 协作方式

线上知识库以 `content/` 为唯一维护对象，团队通过 fork 和 Pull Request 协作。

1. Fork `OpenCadenza/music-wiki`，在自己的仓库中建立分支。
2. 在分支中只修改 `content/`，不要动生成目录或构建产物。
3. 向 `OpenCadenza/music-wiki:main` 提交 Pull Request。
4. PR 会运行完整构建检查，但不会部署。
5. 维护者评审并合入。
6. 合入 `main` 后自动重新构建并部署 GitHub Pages；主站与开发预览在同一次部署中一起发布。

正常流程不需要手动触发 Actions，`workflow_dispatch` 只用于服务异常时重跑。首次贡献者的
工作流可能需要维护者批准；若 `github-pages` 环境配置了审批规则，部署会停在等待审批。
建议维护者要求所有 `content/` 修改通过 PR，并启用分支保护。

## 仓库结构

| 路径 | 作用 |
| --- | --- |
| `content/` | 公开知识正文，唯一通过 PR 维护的目录 |
| `provenance/` | 按文章登记来源、版本与许可，结构与 `content/` 一致 |
| `.vitepress/` | 站点配置、主题与播放器组件 |
| `.github/workflows/deploy.yml` | PR 检查、`main` 与各开发分支的部署编排 |
| `.github/workflows/build-site.yml` | 复用构建：主站与开发预览共用同一条流水线 |
| `branches.json` | 顶栏分支下拉与部署矩阵的唯一来源清单 |
| `docs/` | 仓库维护文档，不发布到站点（如 [docs/branches.md](docs/branches.md)） |
| `public/` | 站点公共静态资源；生成的 SVG、MIDI、MP3 与 manifest 不提交 |

本地开发、工具链安装与单机发布步骤由团队文档库（`OpenCadenza/opencadenza-dev-doc`）维护，
不属于公共协作说明。

## 部署与分支

站点是「一个仓库、一次部署、多个分支页面」：

| 页面 | 地址 | 构建来源 |
| --- | --- | --- |
| 主站 | `/music-wiki/` | `main` 的代码 + `main` 的 `content/` |
| 开发预览 | `/music-wiki/dev/<slug>/` | `main` 的代码 + 该分支的 `content/` |

顶栏的分支下拉框和部署矩阵都读仓库根目录的 `branches.json`：**在清单里加一条，下拉框就多一个
选项**，该分支也同时被纳入部署。新增一个开发分支，改动分三处：

**在 `main` 上改（维护者）**

1. 登记下拉框条目：`branches.json` 追加
   `{ "label": "agent开发分支2", "branch": "feature/foo", "slug": "feature-foo" }`。
   `label` 是下拉框显示名，`slug` 是网址段（小写字母、数字、连字符），`branch` 是真实分支名。
   `branches.json` 同时决定 Pages 部署、`wiki-data/registry.json` 与内容同步；不需要修改 workflow 的分支列表。
2. 提交并推送 `main`。

**在新分支上改（分支作者）**

3. 同步统一构建配置：`git checkout main -- .github/workflows/deploy.yml .github/workflows/build-site.yml`。
   `push` 事件执行的是**被推分支自己那份 workflow**，不同步就不会按新逻辑运行。
4. 只改 `content/`（可选 `provenance/`）；主题、脚本、工具链统一取自 `main`，预览不会和主站跑偏。
5. 推送分支；部署完成后预览页更新，顶栏下拉框出现新条目。未登记分支推送仍会校验并生成 wiki bundle，
   但跳过 Pages 部署与同步（详情与 Secrets 变量名见 [docs/branches.md](docs/branches.md)）。

**仓库设置（一次性，维护者）**

6. `github-pages` 环境的部署分支策略默认只放行 `main`，需追加新分支，否则会出现 build 成功、
   deploy 作业 0 步直接失败：

   ```bash
   gh api -X POST /repos/OpenCadenza/music-wiki/environments/github-pages/deployment-branch-policies \
     -f name=feature/foo -f type=branch
   ```

完整字段约束、验证步骤与常见故障见 [docs/branches.md](docs/branches.md)。维护约定：未改动的
分支复用上次构建产物，不会被重新构建；单个分支失败不影响主站发布；删除分支时要同步删掉
`branches.json` 里的条目。

## 目录与选题

**目录页写内容，不写清单。** `index.md` 是该分支的实质导论：讲这个作曲家、这个体裁在音乐上
是什么、有哪些值得追的问题。不写文件列表、检索方法、来源或证据边界——检索由 OpenViking
与站点侧边栏承担。

**按选题组织，不按作品拆分。** 一篇回答一个创作问题。一个选题可以取多部作品的片段，
同一部作品的不同片段也可以出现在多个选题里。"一部作品一篇"会把知识库写成编年史。

**论断要落到小节。** 每句技术判断都应能指到"第 N 小节、哪个声部、哪个音"。做不到这一点的
句子，多半是评论而不是知识。

**来源写进 `provenance/`，正文可以自由引用。** 书目信息（版本、页码、URL、许可、文件位置）
登记在 `provenance/<与 content 相同的路径>.md`；正文该点名就点名、该指出处就指出处，只是不把
整份参考文献表搬进正文。站点在每篇文章末尾提供「来源与许可」入口。

**链接可以多，索引不要建。** 相对链接必须指向实际存在的文件；讨论 Op.106 的赋格时可以直接
链到讲赋格的那篇。但不要维护索引页、ID 表或别名表——那是检索层的事。

## 谱例要求

### 版本与语言

每个 `lilypond` 或 `ly` 代码块必须且只能声明一次：

```lilypond
\version "2.26.0"
```

- 代码块必须自包含：不 `\include` 外部文件，`\score` 内完成全部排版。
- 统一写 `\language "english"`，音名用 `ef`、`bf`、`cs`，不要混入 `ees`、`bes`。
- 旧编码迁移先运行 `convert-ly`、复核差异再重新编译，不能只改版本字符串。
- 编译失败的谱例会阻止 PR 检查，也不会进入正式站点。

### 标题与定位（必填）

标题和位置写在代码围栏的第一行：

````markdown
```lilypond title="贝多芬 Op.2 No.1 第一乐章" location="mm.1–10"
\version "2.26.0"
\language "english"
...
```
````

字段约定：

- `title`：作曲家、作品号和乐章，例如 `贝多芬 Op.2 No.1 第一乐章`。
- `location`：速度标记、排练号或小节范围，例如 `Grave，mm.1–10`。
- `id`：可选稳定标识。需要外部链接或跨文章引用时使用：

````markdown
```lilypond title="贝多芬 Op.2 No.1 第一乐章" location="mm.1–10" id="beethoven-op2no1-i-mm1-10"
...
```
````

属性值使用双引号，不支持未转义的双引号、未知字段或重复字段。`id` 只允许小写字母、
数字、点、下划线和连字符，并以字母或数字开头。未写 `id` 时继续按文件路径和块序号
生成默认 ID。

构建器直接读取围栏属性，不再依赖标题行与代码块之间的空行或 Markdown 段落。VitePress
把 `title` 和 `location` 作为乐谱卡片的两级标题渲染，`title` 使用正常字重强调，
`location` 使用次级文字样式；标题在页面中只显示一次。

迁移说明：`content/` 已全部迁移为围栏属性。构建器仍兼容旧的加粗标题行写法，但
`pnpm validate` 会对这类代码块输出迁移提示；新建或修改谱例时一律使用围栏属性，
不要新增加粗标题行。两种写法同时存在会直接报错。

### 速度标记（必填）

代码块里必须写出原谱的速度标记：

```lilypond
\tempo 4 = 190
```

不写的话 LilyPond 默认 60，播放会明显偏慢。速度值照抄来源乐谱的 `\tempo`。

### 乐器（必填）

每个 `\new Staff` 都要声明 MIDI 乐器，`midiInstrument` 必须使用标准 General MIDI 乐器名：

```lilypond
\new Staff = "up" {
  \set Staff.midiInstrument = "violin"
  ...
}
```

构建脚本按乐器名解析 General MIDI 程序号，名字就是唯一的权威值；`pnpm validate` 会拒绝
非标准名称。非标准乐器请取最接近的标准名称（例如民族乐器取音色相近的管弦乐器），
不要自造名字。

乐器名要写 LilyPond 认可的写法（与 LilyPond `scm/lily/midi.scm` 的 128 个 GM 名称一致）：
钢琴 `"acoustic grand"`（**不是** `"acoustic grand piano"`），小提琴 `"violin"`，
中提琴 `"viola"`，大提琴 `"cello"`，圆号 `"french horn"`，竖琴 `"orchestral harp"`。
名字写错会有 `no such MIDI instrument` 警告，并静默退回钢琴。

移调乐器的 `\transposition` 也按 `\language "english"` 的音名写：B♭ 调写 `\transposition bf`、
E♭ 调写 `ef`、D 调写 `d`。写成 `bes` 会在 english 下报 `Expecting pitch, found bes`。

### 长度与截取

通常 8–20 小节，以能完整呈现一个乐思为准；只截论证需要的声部，不整乐章搬运。
作品、乐章、小节定位写在正文里，属于音乐信息，应当写清。

### 不重复

同一段乐谱只出现一次，放在最详细讨论它的文章里。别处引用时用链接指向那份谱例所在的段落，
不要复制代码块。构建校验会把完全重复的代码块判为错误——这既是规矩也是技术约束：
谱例按代码哈希查 manifest，重复会串号。

### 找不到谱例时

不要因为拿不到乐谱就放弃选题。正文照常用普通文本写清作品、乐章与小节范围，例如：

```markdown
> 谱例待补：贝多芬 Op.106 第一乐章 mm.1–16。
```

占位不要写成 `lilypond` 围栏——构建会把围栏当作谱例编译。文章的分析与论点不依赖谱例是否
已经落地。

### 播放行为

同一页面只允许一首谱例音频播放：开始或重播任意一首时，页面内其余播放器会暂停。

## 提交纪律

生成的 SVG、MIDI、MP3、manifest、缓存和工具链文件一律不提交。`.tools/` 与
`public/notation/` 由构建生成，丢失后可重建；GitHub 也会拒绝大于 100 MiB 的普通文件。
不要手工修改 `.publication.json`。

## 合并前检查

PR 自动执行，任一失败都不应合入：

- 内容校验：每个目录有 `index.md`、内容目录无 `README.md`、`index.md` 有一级标题、
  无重复谱例、相对链接可达、`provenance/README.md` 存在。
- 全部 LilyPond 与 ABC 谱例编译，谱例数量由内容动态决定。
- SVG、MIDI、MP3 与 manifest 完整性检查。
- VitePress 构建与代表性页面冒烟测试。

合入 `main` 后会再次执行相同检查并部署站点。

## 许可

来源与许可按文章登记在 `provenance/`，结构与 `content/` 一致，总述见 `provenance/README.md`。
每篇文章末尾提供入口；`content/` 内不重复登记书目与许可。构建通过只证明代码可编译，
不证明音乐学内容或版权判断正确——谱例的截取范围与许可需要人工复核。

## 横向主调织体案例库的 YAML

`content/texture/` 中每个形式页使用 `kind: form` 和 `schema_version: 1`。用 `topic_name`、`question` 分别保存形式名和写作问题，页首的 `title` 和正文 H1 都写成「形式名｜具体写作问题」。`form_id` 是稳定标识，`category` 可填 `texture` 或 `dance`，`aliases` 可列中文别名和外文名。

- `accent` 描述形式的重拍、典型强调和分组。舞曲可补 `typical_meters`、`downbeat_beat` 和 `emphasis_beats`，拍位从 1 起算。`pattern` 记录该形式的音序、交替或复击单位、步态等专属属性。
- `cases[]` 的每条记录保存 `id`、`question`、`composer`、`work`、可选 `section`、`measures.start`、`measures.end`、`meter`、`tempo`、`observed_accent` 和 `feel`。小节从 1 起算，首尾均含。速度的 `source` 用 `score` 表示底本数字，用 `playback` 表示为试听设置的速度。
- `tension.level` 用 `low`、`medium` 或 `high`，`tension.evidence` 用小节和拍位说明发音密度、速度、错位或留空。听感另写在 `feel`。`notation.format` 和 `notation.id` 定位对应的 LilyPond 或 ABC 围栏，`cases[].id` 用于站内直达。
- 库页筛选以此处的 YAML 为数据源。拍号、作品和紧张度等案例条件落在同一条 `cases[]` 记录上。
