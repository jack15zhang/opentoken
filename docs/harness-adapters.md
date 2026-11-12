# 多 harness 接入指南

**一句话**：`open-token` 对外只有一个身份——**OpenAI 兼容端点**。任何能改 `base_url` 的
客户端都能接上；不能改的，走 `src/adapter/seam.js` 这层适配缝。

- 写于：2026-11-12
- 适用版本：`open-token` 0.1.0
- 状态标记：✅ 本机实跑验证 ｜ 🟡 按官方配置格式编写，未在本机跑通 ｜ ⚪ 设计就绪，未实现

---

## 0. 共同前提：先把网关跑起来

```bash
cd ~/projects/open-token
export OPENROUTER_API_KEY=sk-or-...      # 唯一凭据，只从环境变量读
node src/gateway.js                      # 默认 http://127.0.0.1:8799
```

启动后自检：

```bash
curl -s localhost:8799/healthz
# {"ok":true,"key":"set","key_suffix":"…e5fa","allowlist":"all","catalog_age_ms":null,"upstream":"openrouter"}

curl -s 'localhost:8799/v1/models' | head -c 400      # 只列免费模型
curl -s 'localhost:8799/v1/models?all=1' | head -c 400 # 列全部（含付费）
```

`key:"missing"` 说明环境变量没进来——此时 `/v1/chat/completions` 一律 401，
但 `/healthz` 和 `/v1/models` 仍然可用（这两个不需要密钥）。

### 可调环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `OPENROUTER_API_KEY` | — | **必填**（对话需要）；目录接口不需要 |
| `HOST` | `127.0.0.1` | 只监听回环，**不要改成 0.0.0.0** |
| `PORT` | `8799` | 与其它服务冲突时改这里，下文所有 URL 跟着改 |
| `MODELS` | 空（= 全部） | 逗号分隔的模型白名单，如 `a/b:free,c/d:free`；不在名单内返回 403 |

---

## 1. 对外契约（所有 harness 共享）

| 方法 路径 | 行为 |
|---|---|
| `GET /healthz` | 健康 + 配置状态（key 只回 `…last4`）。不校验密钥 |
| `GET /v1/models` | 免费模型列表；`?all=1` 返回全部（过滤掉 `:batch` 变体） |
| `POST /v1/chat/completions` | 转发到 OpenRouter；`stream:true` 时**原样透传 SSE** |

返回的 model 对象是标准 OpenAI 形状：

```json
{ "id": "…:free", "object": "model", "created": 0, "owned_by": "openrouter",
  "context_length": 1048576, "pricing": { "prompt": 0, "completion": 0 } }
```

**错误码语义**（照实透传，不伪造成功）：

| 状态 | 含义 |
|---|---|
| `400` | 请求体不是 JSON / 缺 `model` 字段 |
| `401` | 网关没配 `OPENROUTER_API_KEY` |
| `403` | 模型不在 `MODELS` 白名单 |
| `413` | 请求体超过 8 MiB |
| `502` | 上游不可达或超时（上游整体超时 300 s） |
| `4xx/5xx` | OpenRouter 的状态码与错误体**原样透传**（如 402 余额不足、429 限流） |

**没有的东西**（别去找）：`/v1/embeddings`、`/v1/completions`、`/v1/audio/*`、
`/v1/images/*`。本项目只做 chat completions。tool calling 与多模态走**透传**，
能否用取决于上游那个免费模型本身。

**没有鉴权**：网关不校验调用方。这是刻意的——它只监听回环。任何时候都不要把
8799 暴露到公网，也不要在前面挂一个无鉴权的反代。

---

## 2. OpenClaw ✅/🟡

仓库内已有 Provider 插件：`packages/openclaw-plugin/`（薄适配器，指向本网关）。

```bash
# 本地验证（不安装）
cd packages/openclaw-plugin
node -e "JSON.parse(require('fs').readFileSync('openclaw.plugin.json','utf8'));console.log('manifest ok')"
node --experimental-strip-types --check src/index.ts && echo "ts syntax ok"

# 安装（会写 OpenClaw 配置，属生产变更，需明确同意）
openclaw plugins install ./packages/openclaw-plugin
openclaw models list | grep open-token
```

环境变量：`OPEN_TOKEN_BASE_URL`（默认 `http://127.0.0.1:8799/v1`）。

**当前状态**：manifest 与 TS 语法已验证 ✅；**插件尚未安装**，未端到端跑通 🟡。
Provider 插件 API 是 experimental，升级 OpenClaw 需 pin 版本。

---

## 3. dsh ⚪

dsh 是上游 `dsh-our-free-model` 的目标宿主。两条路：

### 路 A：dsh 支持自定义 base_url（推荐先试）

在 dsh 的模型/provider 配置里把 base URL 指向 `http://127.0.0.1:8799/v1`，
模型名从 `/v1/models` 里挑。这条路不需要任何项目代码改动——因为网关就是标准 OpenAI 形状。

### 路 B：走适配缝（需要 dsh 的 provider 扩展点）

`src/adapter/seam.js` 是**全项目唯一**允许知道"宿主是谁"的文件。宿主注入能力，缺了就降级：

```js
import { createSeam } from 'open-token/src/adapter/seam.js'

const seam = createSeam({
  // 可选：宿主提供的归属头；拿不到就用默认 UA，不会启动失败
  attribution: () => dshCtx.attributionHeaders?.(),
  logger: (m) => dshCtx.log?.(m),
})

seam.capabilities   // { attribution: bool, logger: bool, redact: bool }
seam.userAgent()    // 出站 User-Agent，缺省 'open-token/0.1'
```

**状态**：seam 已实现 ✅（含 capability 降级与日志脱敏），
**dsh 侧的插件实现没有写** ⚪。原因：没有 dsh 的 provider 扩展点文档，
凭空实现等于猜接口。要推进得先拿到 dsh 的插件接口定义。

---

## 4. Cline 🟡

VS Code 扩展。它支持 "OpenAI Compatible" provider，这是最干净的一档。

在 Cline 设置里：

| 字段 | 填什么 |
|---|---|
| API Provider | **OpenAI Compatible** |
| Base URL | `http://127.0.0.1:8799/v1` |
| API Key | 任意非空串（如 `dummy`）——网关不校验，但扩展通常强制要求非空 |
| Model ID | 从 `curl -s localhost:8799/v1/models` 里挑，**原样**填（如 `thinkingmachines/inkling-2-small:free`） |

注意事项：

- Model ID 必须与 `/v1/models` 返回的 `id` **完全一致**，包括 `:free` 后缀。
- 不要勾选需要流式的"实验性"选项之外的东西；流式本身是支持的（SSE 透传）。
- 扩展若自带"上下文窗口"估算，可能与网关返回的 `context_length` 不一致——以网关为准。
- 它可能去调 `/v1/models` 拉列表；如果扩展要求"模型列表接口"路径可配，填 `/v1/models`。

**状态**：配置格式按 Cline 的 OpenAI Compatible 选项编写，**未在本机 VS Code 里跑通** 🟡。

---

## 5. Continue 🟡

VS Code / JetBrains 通用。改 `~/.continue/config.yaml`（旧版本是 `config.json`）：

```yaml
models:
  - name: open-token free
    provider: openai
    model: thinkingmachines/inkling-2-small:free
    apiBase: http://127.0.0.1:8799/v1
    apiKey: dummy            # 网关不校验
    roles: [chat, edit, apply]
    defaultCompletionOptions:
      contextLength: 1048576 # 与 /v1/models 的 context_length 对齐（可选）
```

注意事项：

- `provider: openai` + `apiBase` 是关键组合；`apiBase` 末尾**不要**再加 `/chat/completions`。
- Continue 的 `roles` 决定这个模型被用在哪些场景（补全 / 对话 / 编辑）。免费模型各有强项，
  建议**分开配两条**：一条 `[chat]`，一条 `[edit, apply]`。
- 自动补全（autocomplete）是另一套 `tabAutocompleteModel` 配置，且要求 FIM 支持——
  多数免费模型不支持 FIM，别指望开箱可用。

**状态**：按 Continue 现行 `config.yaml` 结构编写，**未在本机跑通** 🟡；字段名请以你本地
Continue 版本的 schema 为准（版本间有重命名）。

---

## 6. Aider 🟡

Aider 用 OpenAI 兼容协议，但**会按模型名做能力推断**——这是最容易翻车的地方。

```bash
export OPENAI_API_BASE=http://127.0.0.1:8799/v1
export OPENAI_API_KEY=dummy                     # 网关不校验，但 aider 要求非空
aider --model openai/thinkingmachines/inkling-2-small:free
```

注意事项：

- `--model` 前缀 `openai/` 是让 aider 走 OpenAI 兼容通道；后面接 `/v1/models` 的原始 id。
- 未收录的模型名可能触发 "Unknown model" 之类的告警。能跑就忽略；要压掉告警，
  可在 `.aider.conf.yml` 里固定 `weak-model` 与 `editor-model`，避免它去自动挑别的模型。
- Aider 的 repo map / edit format 依赖模型的 tool-calling 或 diff 遵循能力。
  **免费模型在这块差异极大**，先在单个小文件上试，别直接怼大仓库。
- 不支持 FIM 的模型无法用 aider 的补全模式，只能用 chat/architect 模式。

**状态**：命令按 aider 的 OpenAI 兼容用法编写，**未在本机跑通** 🟡。

---

## 7. 能力矩阵

| harness | 接入方式 | 改动量 | 状态 |
|---|---|---|---|
| OpenClaw | 仓库内 Provider 插件 | 安装插件 | 🟡 未安装 |
| dsh | 自定义 base_url / 适配缝 | 无（走 base_url）或写 dsh 插件 | ⚪ 未实现 |
| Cline | OpenAI Compatible | 设置里填 4 个字段 | 🟡 未跑通 |
| Continue | `config.yaml` 的 `provider: openai` | 一段 YAML | 🟡 未跑通 |
| Aider | `OPENAI_API_BASE` + `--model openai/…` | 两个环境变量 | 🟡 未跑通 |
| 自研 Agent | 任意 OpenAI SDK | 换 `base_url` 一行 | ✅ 契约稳定 |

---

## 8. 排错对照表

| 现象 | 原因 | 处置 |
|---|---|---|
| `key:"missing"`，对话 401 | `OPENROUTER_API_KEY` 没进进程环境 | 在**启动网关的那个 shell** 里 export，重启网关 |
| 403 `模型 … 不在白名单内` | 设了 `MODELS` 但没包含该模型 | 加进 `MODELS` 或清空该变量 |
| 402 | OpenRouter 账户/键额度不足 | 查 `/api/v1/key` 的 `limit_remaining` 与 `/api/v1/credits` |
| 429 | 上游免费额度限流 | 降低并发；免费模型限流很紧 |
| 502 且日志有 `error` | 上游不可达 / 超过 300 s | 查网络与出口；长任务换更小的模型 |
| 客户端连不上 | 端口不是 8799 或只监听回环（跨机访问必然失败） | 同机访问；**不要**为了跨机把 HOST 改 0.0.0.0 |
| 流式卡住 | 客户端把 SSE 当普通 JSON 解析 | 关掉客户端流式选项对比验证 |
| 模型列表为空 | 上游目录抓取失败（5 min TTL 缓存） | `curl localhost:8799/v1/models?all=1` 看上游是否可达 |

---

## 9. 尚未验证的部分（如实记录）

本文档中**只有第 0 节的命令和 OpenClaw 插件的本地校验是本机实跑过的**。
Cline / Continue / Aider 的配置片段是按各自官方格式写的，**没有在本机对应的客户端里
端到端跑过一次**。第一次接入若失败，优先怀疑两处：

1. **模型 id 写错**（漏了 `:free`，或用了 `:batch` 变体——目录接口会过滤掉 batch）
2. **API Key 必须非空**（很多客户端在 Key 为空时直接不发请求，哪怕服务端不校验）

补齐状态的办法：每接通一家，把该行状态改成 ✅ 并记上日期。
