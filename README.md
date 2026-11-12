# open-token

**多 harness 的免费模型路由层** — 把 `dsh-our-free-model` 里值得学的那套架构，用我们自己的、可审计的方式重建。

- 创建日期：2026-11-11
- 状态：**MVP 骨架（可运行）**
- 上游研究来源：`Ebony-Vinyl/dsh-our-free-model`（MIT）— **只借鉴设计，不复制其账号池与凭据逻辑**

## 要解决什么

不同 harness（OpenClaw / Cline / Continue / Aider / 自研 Agent）各自实现模型接入，
导致「换 harness 就要重配模型」。本项目把这件事收敛成三层：

1. **Adapter seam** —— 唯一允许接触宿主内核的接口，缺失即降级
2. **Catalog** —— 模型目录 + 按本机出口实测可用性
3. **Gateway** —— 一个 OpenAI 兼容本地端点，任何 SDK 都能接

## 明确不做（安全边界）

| 不做 | 原因 |
|---|---|
| 第三方账号池 / 积分领取 | 违反对方 ToS，且要持有你的 cookie / password / refresh_token |
| 自更新 + 热重载 + 远程公告 feed | 等于给作者一条远程执行通道 |
| 保存任何明文凭据 | 只用环境变量 `OPENROUTER_API_KEY` |

详见 [docs/scope.md](docs/scope.md)。

## 运行

```bash
export OPENROUTER_API_KEY=sk-or-...      # 唯一凭据，来自环境变量
node src/gateway.js                      # 默认 127.0.0.1:8799

curl -s localhost:8799/v1/models | head
curl -s localhost:8799/v1/chat/completions -H 'Content-Type: application/json' \
  -d '{"model":"deepseek/deepseek-v3.2","messages":[{"role":"user","content":"hi"}]}'
```

任何 OpenAI 兼容客户端把 base_url 指向 `http://127.0.0.1:8799/v1` 即可。

## 结构

```
src/
  adapter/seam.js   宿主适配缝（唯一接触内核的地方）
  channel.js        SSE → async iterable 的背压安全通道
  catalog.js        模型目录 + 免费模型筛选 + 可用性探测
  gateway.js        OpenAI 兼容端点（HTTP，零依赖）
docs/
  architecture.md    架构与五个可复用模式
  scope.md           范围与安全边界
  upstream-review.md 上游代码审查结论（2026-11-10）
  harness-adapters.md 多 harness 接入指南（OpenClaw / dsh / Cline / Continue / Aider）
```

## 许可证

本项目代码：MIT。
上游 `dsh-our-free-model` 亦为 MIT；本仓库**未复制其源码**，仅基于公开代码的架构分析独立实现。
