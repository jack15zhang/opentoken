# open-token

**多 harness 的免费模型路由层** — 把 `dsh-our-free-model` 里值得学的那套架构，用我们自己的、可审计的方式重建。

- 创建日期：2026-11-11
- 状态：**多免费车道 + 自动短名单/组合路由（fallback/round-robin/smart/usage/pace）+ 三协议/出站协议转换（responses/messages/systemone）+ 工具压缩（43/43 测试通过，已部署本机 8799 与 OpenClaw 插件）**
- 上游研究来源：`Ebony-Vinyl/dsh-our-free-model`（MIT）— **只借鉴设计，不复制其账号池与凭据逻辑**

## 要解决什么

不同 harness（OpenClaw / Cline / Continue / Aider / 自研 Agent）各自实现模型接入，
导致「换 harness 就要重配模型」。本项目把这件事收敛成三层：

1. **Adapter seam** —— 唯一允许接触宿主内核的接口，缺失即降级
2. **Catalog** —— 模型目录 + 按本机出口实测可用性
3. **Gateway** —— 本地 OpenAI Chat Completions / Responses / Anthropic Messages 端点，任何 SDK 都能接

## 明确不做（安全边界）

| 不做 | 原因 |
|---|---|
| 第三方账号池 / 积分领取 | 违反对方 ToS，且要持有你的 cookie / password / refresh_token |
| 自更新 + 热重载 + 远程公告 feed | 等于给作者一条远程执行通道 |
| 保存任何明文凭据 | OpenRouter 只用环境变量 `OPENROUTER_API_KEY`；OpenCode / Kilo 公共免费车道不需要用户 Key |

详见 [docs/scope.md](docs/scope.md)。

## 运行

```bash
export OPENROUTER_API_KEY=sk-or-...      # 仅 OpenRouter 车道需要；公共免费车道可省略
node src/gateway.js                      # 默认 127.0.0.1:8799

curl -s localhost:8799/v1/models | head
curl -s localhost:8799/v1/chat/completions -H 'Content-Type: application/json' \
  -d '{"model":"kilo/kilo-auto/free","messages":[{"role":"user","content":"hi"}]}'
```

OpenAI 兼容客户端把 base_url 指向 `http://127.0.0.1:8799/v1`；Anthropic 客户端使用
`http://127.0.0.1:8799`（`/v1/messages`）。完整功能差距见
[docs/upstream-parity.md](docs/upstream-parity.md)。

### 作为用户服务常驻

```bash
scripts/install-gateway-unit.sh     # 写入 ~/.config/systemd/user/opentoken-gw.service 并启动
systemctl --user status opentoken-gw
journalctl --user -u opentoken-gw -f
```

`scripts/start-gateway.sh` 在 `OPENROUTER_API_KEY` 未设置时，从 OpenClaw 的 agent
认证库（默认 `~/.openclaw/agents/coordinator/agent/openclaw-agent.sqlite`，可用
`OPEN_TOKEN_AUTH_DB` / `OPEN_TOKEN_AUTH_PROFILE` 覆盖）临时复制一份并读取 OpenRouter key，
用完立即 shred；key 不进入 unit 文件、不落盘到仓库。需要重启后仍自动运行，执行一次
`loginctl enable-linger $USER`。

`/v1/models` 会为短名单里测得延迟的模型附带 `latency_ms`，客户端可据此自行排序；
网关自己的降级顺序仍是"模型参数优先，延迟作同延迟次序"。

## 结构

```
src/
  adapter/seam.js   宿主适配缝（唯一接触内核的地方）
  channel.js        SSE → async iterable 的背压安全通道
  catalog.js        模型目录 + 免费模型筛选 + 可用性探测
  availability.js   模型状态、SSE 判定
  breakers.js       免费车道断路器
  combos.js         combo:<name> 组合路由（fallback / round-robin / smart / usage / pace）
  shortlist.js      open-token:auto 自动短名单
  compress.js       工具输出压缩
  protocols.js      Chat <-> Responses / Anthropic 转换（gateway.js 内另有 OpenCode systemone 决策封装）
  gateway.js        本地网关端点（HTTP，零依赖）
docs/
  architecture.md    架构与五个可复用模式
  scope.md           范围与安全边界
  upstream-review.md 上游代码审查结论（2026-11-10）
  harness-adapters.md 多 harness 接入指南（OpenClaw / dsh / Cline / Continue / Aider）
```

## 许可证

本项目代码：MIT。
上游 `dsh-our-free-model` 亦为 MIT；本仓库**未复制其源码**，仅基于公开代码的架构分析独立实现。
