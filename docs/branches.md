# 分支部署、内容同步与发布流程

站点是「一个仓库、一次部署、多个分支页面」，并且由同一套流水线统一完成三件事：

1. **GitHub Pages**：主站 `/music-wiki/` 与已登记开发分支预览 `/music-wiki/dev/<slug>/` 原子部署；
2. **OpenViking 同步**：调用带 HMAC-SHA256 签名的 OpenViking 内容同步 Webhook；
3. **I-score 页面同步**：把 `dist/wiki-data/<slug>.json` 打包签名后推送到 I-score `/v1/wiki/sync`。

主站和每个已登记开发分支的预览在**同一次 Pages 部署**中发布，所以任何一次部署都会同时刷新所有页面。

| 页面 | 地址 | 构建来源 |
| --- | --- | --- |
| 主站 | `/music-wiki/` | `main` 的代码 + `main` 的 `content/` |
| 开发预览 | `/music-wiki/dev/<slug>/` | `main` 的代码 + 该分支的 `content/` |
| Wiki 数据 | `/music-wiki/wiki-data/<slug>.json`、`/music-wiki/wiki-data/registry.json` | 每次构建实时生成的 bundle 与分支登记表 |

「代码」指 `.vitepress/`、`scripts/`、`package.json`、`toolchains.json` 等构建相关文件。开发分支
只提供 `content/`（以及可选的 `provenance/`），主题、构建脚本和工具链统一取自 `main`，预览不会和主站跑偏。

本文档不属于站点正文（站点只发布 `content/`），位于仓库 `docs/` 目录。

## 触发方式与统一流水线

- **`push`**：不维护分支白名单。任意分支只要改到 `content/**`、`provenance/**`、`branches.json`、
  `.vitepress/**`、`scripts/**`、`toolchains.json`、`package.json`、`pnpm-lock.yaml` 或
  `.github/workflows/**`，都会触发流水线。
- **`pull_request`（目标 `main`）**：只做完整校验、构建和生成 wiki bundle；不部署 Pages，也不发送同步
  Webhook。
- **`workflow_dispatch`**：支持可选输入
  - `branch`：指定要构建/同步的分支（默认当前选择的 ref）；
  - `skip_pages`：正常构建并同步，但不部署 GitHub Pages；
  - `sync_only`：只对指定分支做内容校验、生成 bundle 并执行同步，不部署 Pages。

流水线开头的 `plan` 作业会从 `main` 读取 `branches.json`，决定本次走哪条路径：

| 情况 | 行为 |
| --- | --- |
| 已登记分支（`main` 或 `branches.json` 中任一条目）的 push / 手动运行 | 完整构建主站 + 所有已登记开发分支；生成 `dist/wiki-data/<slug>.json` 与 `dist/wiki-data/registry.json`；原子部署 Pages；按触发分支执行 OpenViking 与 I-score 同步 |
| 未登记分支改动 `content/**` | 仍执行内容校验和 wiki-bundle 生成并上传 `wiki-bundle-<slug>` artifact，但**跳过 Pages 部署与同步**；运行摘要会明确说明原因。因为不会请求 `github-pages` 环境，`github-pages` 的分支保护策略不会让 CI 报错红灯 |
| Pull Request | 只构建和校验（含生成并校验 wiki bundle），不部署、不同步 |
| `workflow_dispatch` 且 `sync_only=true` | 只校验并生成指定分支 bundle，然后执行同步，不部署 |

### 三个核心产物与同步任务

- `build-site.yml` 每次被调用（即使 `site-dist` 缓存命中）都会重新生成当前 commit 的
  `dist/wiki-data/<slug>.json`，并上传 `wiki-bundle-<slug>` artifact；主站构建还会生成
  `dist/wiki-data/registry.json` 并上传 `wiki-registry` artifact。
- 部署作业会把 `wiki-registry` 与所有 `wiki-bundle-*` artifact 收集到站点根目录的 `dist/wiki-data/`，
  再整站上传 Pages，保证 `/music-wiki/wiki-data/<slug>.json` 和
  `/music-wiki/wiki-data/registry.json` 可用。
- `sync-openviking` 作业使用 `OV_SYNC_WEBHOOK_URL` 与 `OV_SYNC_WEBHOOK_SECRET` 对请求体做
  HMAC-SHA256 签名，期望 HTTP `202`；失败时进行 3 次指数退避重试。它独立于 Pages 部署，失败不会阻塞页面发布。
- `sync-iscore` 作业把 `wiki-bundle-<slug>` gzip + base64 打包，按
  [I-score 内容 HTTP v1 契约](https://github.com/OpenCadenza/I-score/blob/main/docs/contracts/wiki/content-http-v1.md)
  构造 JSON，并对实际发送的字节计算 `X-Iscore-Wiki-Signature-256: sha256=<hex>`，同时发送
  `X-Iscore-Wiki-Delivery`。期望 HTTP `200`/`202`，同样做 3 次指数退避重试。
- 原有的独立 `sync-openviking.yml` 已收敛进统一流水线并删除，避免重复触发两次同步。

### 仓库 Secrets（只列变量名，值只配置在仓库设置里）

在 GitHub 仓库 **Settings → Secrets and variables → Actions** 中配置；不要把任何值写进仓库文件。

| Secret 名称 | 用途 |
| --- | --- |
| `OV_SYNC_WEBHOOK_URL` | OpenViking 内容同步 Webhook 地址 |
| `OV_SYNC_WEBHOOK_SECRET` | OpenViking Webhook 的 HMAC-SHA256 密钥 |
| `ISCORE_WIKI_SYNC_URL` | I-score `/v1/wiki/sync` 地址 |
| `ISCORE_WIKI_SYNC_SECRET` | I-score Webhook 的 HMAC-SHA256 密钥 |

未配置对应 URL 或 Secret 时，同步作业会优雅跳过并在运行摘要中提醒，不会无故把流水线挂成红灯。

## 改动分布总览

| 要做的事 | 在哪改 | 为什么 |
| --- | --- | --- |
| 把分支加进顶栏下拉框并允许发布/同步 | **main** 的 `branches.json` | 下拉框、部署矩阵、`registry.json` 和同步判断都读这一份清单 |
| 允许分支推送触发页面部署与同步 | 无需改 workflow 分支列表 | `deploy.yml` 监听任意分支，`plan` 按 `branches.json` 自动判断是否已登记 |
| 允许已登记开发分支部署到 Pages | **仓库设置**里的 `github-pages` 环境 | 环境默认只放行 `main`；未登记分支不会走到 deploy，不受此限制 |
| 同步统一 workflow 文件到新分支 | **新分支** 的 `.github/workflows/deploy.yml` 与 `build-site.yml` | `push` 事件执行的是被推分支里那份 workflow |
| 写内容 | **新分支** 的 `content/` | 预览构建时替换主站的 `content/` |

## 一、在 main 上登记分支

编辑仓库根目录的 `branches.json`，追加一条：

```json
{
  "label": "agent开发分支2",
  "branch": "feature/foo",
  "slug": "feature-foo"
}
```

| 字段 | 含义 | 约束 |
| --- | --- | --- |
| `label` | 下拉框里显示的名字，也会写进 `registry.json` 和 wiki bundle | 必填，可中文 |
| `branch` | 真实分支名 | 必填，可以带 `/` |
| `slug` | 网址路径段与 `wiki-data/<slug>.json` 文件名 | 小写字母、数字、连字符；不能重复；`main` 条目留空 |
| `knowledgeProfile` | 可选，I-score 使用的知识档案；缺省使用 `slug`，显式 `null` 表示无档案 | 可选 |

顶栏下拉框按清单顺序渲染，当前所在分支会自动选中；改 `label` 就是改下拉框文字。主站条目（`slug`
为空）必须保留一条。改完提交并推送 `main` 即可，**不需要**再改 `.github/workflows/deploy.yml` 的
分支列表。

## 二、在新分支上做的最小同步步骤

### 1. 同步统一 workflow 文件（只需一次）

`push` 事件执行的是**被推分支自己的** `.github/workflows/deploy.yml` 和
`.github/workflows/build-site.yml`。在分支上执行：

```bash
git checkout main -- .github/workflows/deploy.yml .github/workflows/build-site.yml
git commit -m "ci: sync unified wiki workflows"
```

如果分支是从包含新流水线的 `main` 新建的，这一步可以省略。分支不需要复制 `branches.json`：`plan`
固定从 `main` 读取清单，构建时站点配置也取自 `main`。

### 2. 在分支里只写 content

预览只取该分支的 `content/`（以及可选的 `provenance/`），其余目录（`.vitepress/`、`scripts/`、
`package.json` 等）即使改了也不会体现。需要新主题、新脚本时，先合进 `main`，预览会随之下次部署生效。

## 三、仓库设置（一次性）

`github-pages` 环境有部署分支策略，默认只允许 `main`。已登记的新分支如果要在 Pages 上发布预览，
需要放行，否则部署作业会被环境拒绝。未登记分支在 `plan` 阶段就跳过 Pages 部署，不会触发这个错误。

```bash
gh api -X POST /repos/OpenCadenza/music-wiki/environments/github-pages/deployment-branch-policies \
  -f name=feature/foo -f type=branch
```

查看当前放行列表：

```bash
gh api /repos/OpenCadenza/music-wiki/environments/github-pages/deployment-branch-policies \
  --jq '.branch_policies[].name'
```

## 四、验证

```bash
gh run list --branch feature/foo --limit 3      # 是否触发
gh run view <run-id>                            # 作业：Plan workflow / Build ... / Publish GitHub Pages / Sync ...
```

成功后的检查点：

1. `/music-wiki/dev/feature-foo/` 可访问，标题带「（开发预览）」，页面带 `noindex`；
2. 页面里的链接、谱例资源都在 `/music-wiki/dev/feature-foo/` 前缀下；
3. 顶栏下拉框多出「agent开发分支2」，并且当前页正确选中它；
4. 主站 `/music-wiki/` 仍然正常，下拉框仍选中「主分支」；
5. `/music-wiki/wiki-data/feature-foo.json` 与 `/music-wiki/wiki-data/registry.json` 已更新；
6. 运行摘要里的 `Sync OpenViking` 与 `Sync I-score wiki content` 状态符合预期（未配置 secret 时会显示跳过）。

常见问题：

| 现象 | 原因 |
| --- | --- |
| 推送后完全没有运行 | 分支里没有新版 workflow 文件，或改动不在 `push.paths` 列表内 |
| 页面 404 | `slug` 写错，或 `branches.json` 不在 `main` 的最新提交里 |
| 下拉框没有新条目 | 只改了分支，没有改 `main` 的 `branches.json` |
| 分支推送只有校验和 bundle、没有发布 | 分支尚未登记进 `main` 的 `branches.json`；运行摘要会提示。登记后重新推送即可 |
| 已登记分支的 deploy 作业 0 步失败 | `github-pages` 环境的部署分支策略没放行该分支 |
| 改完 branches.json，下拉框仍是旧列表 | 站点构建缓存 key 未把 branches.json 计入哈希（build-site.yml 的 site-dist 缓存）——v2 起已计入；仍复现则确认此次部署真的重建了 main（看 Actions 里 Build 作业是缓存命中还是冷构建） |
| 预览内容没变化 | 分支变了但这次部署没有重建它；检查 `gh run` 里该分支作业是否走了缓存（缓存命中说明内容哈希未变）；即使缓存命中，wiki bundle 也会按当前 commit 重新生成 |
| 同步作业显示 skipped | 对应的 URL/Secret 未配置，按设计优雅跳过；在仓库 Secrets 中配置后重跑即可 |

## 五、约束与维护

- 每次部署是整站发布：主站、所有已登记开发预览和 `wiki-data/` 一起更新，不会出现「只更新一个页面」。
- 未改动的分支复用上次构建产物（按内容哈希缓存），不会被重新编译；但缓存命中时仍会产出当前
  `dist/wiki-data/<slug>.json` 与 `wiki-bundle-<slug>` artifact。
- 单个开发分支构建失败不会阻塞主站；该分支的预览保持上次成功的内容，部署摘要里会有告警。
- 未登记分支只校验和生成 bundle，不会触碰 Pages 环境，也不会发送同步 Webhook。
- 开发分支不要合并进 `main` 来发布；满足发布标准后，由维护者挑选通过的 `content/` 改动。
- 删除分支时，同时删掉 `branches.json` 里的条目；预览页和 `wiki-data/<slug>.json` 会在下一次部署后消失。
- 分支数量没有硬上限，但每个已登记分支占一个构建作业；同时保留太多分支会拉长每次部署时间。

## 六、完整示例

把 `feature/foo` 发布为「agent开发分支2」，地址 `/music-wiki/dev/feature-foo/`：

```bash
# 1. main：登记清单（不需要再改 workflow 的分支列表）
git switch main
# 编辑 branches.json，追加 {"label":"agent开发分支2","branch":"feature/foo","slug":"feature-foo"}
git commit -am "Register feature/foo as a development preview"
git push origin main

# 2. 放行环境（维护者，仅已登记预览分支部署 Pages 时需要）
gh api -X POST /repos/OpenCadenza/music-wiki/environments/github-pages/deployment-branch-policies \
  -f name=feature/foo -f type=branch

# 3. 新分支：同步一次统一 workflow 后再写内容
git switch feature/foo
git checkout main -- .github/workflows/deploy.yml .github/workflows/build-site.yml
git commit -m "ci: sync unified wiki workflows"
git push origin feature/foo
```
