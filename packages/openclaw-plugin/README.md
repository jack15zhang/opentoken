# openclaw-plugin-open-token

OpenClaw **Provider 插件**（薄适配器），把 `open-token` 的免费模型路由层接进 OpenClaw。

## 它做什么 / 不做什么

| 做 | 不做 |
|---|---|
| 注册 provider `open-token` | ❌ 不实现模型排序、回退决策（在网关里） |
| 指向网关 `baseUrl`（默认 `http://127.0.0.1:8799/v1`） | ❌ 不存储、不读取、不打印任何 key |
| 把 `/v1/models` 映射成 OpenClaw 模型条目 | ❌ 不做账号池、不自动更新、不热重载 |
| 网关不可达时退化为 OpenRouter 公共目录的免费模型 | ❌ 不改动你的 `openclaw.json` |

**设计原则**：适配器永远薄，逻辑永远只有一份（在 `open-token/src/`）。

## 前置

1. `open-token` 网关已就绪（可选，但推荐）：

   ```bash
   cd ../..            # → open-token/
   export OPENROUTER_API_KEY=*** 
   node src/gateway.js        # http://127.0.0.1:8799
   ```

2. 环境变量：

   | 变量 | 必填 | 默认 | 说明 |
   |---|---|---|---|
   | `OPENROUTER_API_KEY` | ✅ | — | 网关与 OpenClaw 共用；插件本身只透传 |
   | `OPEN_TOKEN_BASE_URL` | ❌ | `http://127.0.0.1:8799/v1` | 指向自建网关或任意 OpenAI 兼容端点 |

## 本地验证（不安装）

```bash
# 1) manifest 是合法 JSON
node -e "JSON.parse(require('fs').readFileSync('openclaw.plugin.json','utf8'));console.log('manifest ok')"

# 2) 入口语法（纯 JS，无需编译器）
node --check src/index.js && echo "js syntax ok"
```

> 入口是 `src/index.js` 而不是 `.ts`：本地路径安装强制要求已编译的运行时输出
> （`./src/index.js` 或 `./dist/index.js`），TypeScript 源入口只在源码检出场景可用。
> 本项目零依赖、不带编译器，所以直接写 JS。`package.json` 必须声明
> `openclaw.extensions`，否则安装会被拒。

## 安装（需要你明确同意，会写入 OpenClaw 配置）

```bash
openclaw plugins install ./packages/openclaw-plugin --force   # 本地路径必须 --force
openclaw plugins list | grep open-token
```

安装后 `openclaw models list` 应能看到 `open-token/*` 条目。

## 已知限制（如实记录）

- Provider 插件 API 目前是 **experimental**：OpenClaw 升级可能需要跟着改，需 pin 宿主版本。
- `catalog.run` 里读取 key 用的是 `process.env.OPENROUTER_API_KEY`（与 manifest 的 `envVars` 一致）。
  若要改用 OpenClaw 的凭据存储，应替换为 SDK 的 api-key 解析助手——**待与已安装 SDK 的类型定义对齐后确认**。
- 模型能力字段（`reasoning` / `input`）目前统一按保守值声明；免费模型的实际能力因上游而异。
