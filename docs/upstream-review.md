# 上游审查结论：`Ebony-Vinyl/dsh-our-free-model`

审查日期：2026-11-10 · 方法：只读拉取 GitHub 公开源码（未安装、未执行）

## 仓库事实

| 项 | 值 |
|---|---|
| 版本 | 2.8.3 |
| 许可 | MIT |
| 创建 | 2026-09-24 |
| 最后推送 | 2026-11-10 |
| 热度 | 68,631 stars · 1,848 forks · Trendshift 日榜/JS 周榜第 1 |
| 体积 | 241 MB |
| 形态 | **dsh（DeepSeek Harness）插件**，非 OpenClaw 技能（无 `SKILL.md` / `skill.json`） |

## 工程评价：偏正面

- `catalog/dsh-plugin.json`：manifest v0.15，`facets.host.entry=index.js`，`apiVersion=v1alpha1`
- `cordis.patch.yml`：一行 `insert` 挂载 Host 半身，浏览器半身由 `dsh.client` 声明
- 供应链自证齐全：`catalog/integrity.json`、`catalog/provenance.json`
- 代码规模真实：`src/` 62 文件；`adapter.js` 53KB、`anthropic.js` 37KB、`catalog.js` 37KB、`core.js` 36KB、`aggregate.js` 35KB
- 内核依赖被压缩到单函数（见 `architecture.md` 模式 1）

## 风险（按严重度）

### 1. 凭据集中化 —— 高

源码关键词命中：

| 关键词 | 次数 | 含义 |
|---|---:|---|
| `eac` | 196 | EAC 协付是主线 |
| `Gemini` | 91 | 渠道实现最重 |
| `cookie` | 17 | 操作登录态 |
| `password` | 13 | 存在口令处理路径 |
| `credit` | 10 | 积分/额度计算 |
| `refresh_token` | 7 | 持有长效令牌 |

`package.json` 自述 2.0 起接入 **10 个第三方账号渠道**（LobsterAI、Qoder、TRAE、Cline、Loomy、
Raccoon、MiniMax、ZCode、Gemini 等）。

`src/subscriptions.js` 中出现 **`auth.openai.com`** —— 意味着可接入 OpenAI 订阅账号登录态。

### 2. 远程代码执行通道 —— 高

`index.js` 头注释明确写了三项自有分发机制：

> "a remote announcement feed the repository owner publishes by pushing a JSON document,
> an in-app self-updater that verifies and installs new releases from the same repository,
> and a self hot-reload that swaps the running plugin for the code now on disk"

即：作者推一条 JSON → 插件下载 → 校验 → 安装 → 热重载。配合上面的凭据集中，风险叠加。

上游自己也提供了 `distribution=managed` 来关闭这三项，说明这是**已知**风险面。

### 3. 上游端点静态不可验证 —— 中

对 `src/eac-login.js`、`src/chan-relay.js`、`src/catalog.js`、`src/eac-user.js` 做域名扫描：
**零个硬编码域名**（仅 `localhost`）。端点由配置/目录下发，因此无法静态确认提示词最终去向。

`worker/wrangler.toml` 中 `UPSTREAM_API_KEY` 的存在说明背后有共享中继凭据。

## 结论

| 用途 | 判断 |
|---|---|
| 学习架构 | ✅ 值得（seam / ctx 降级 / SSE channel / manifest 自证） |
| 装进 OpenClaw 或 dsh 使用 | ❌ 不建议 |
| 用自己的 OpenAI / Gemini / Claude 账号喂它 | ❌ 绝对不要 |
| 完全隔离容器 + 一次性假账号 | ⚠️ 可行，但须先 `distribution=managed` 关掉自更新与 feed |

本项目即基于"只学架构、不碰账号池"的结论建立。
