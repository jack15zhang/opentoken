# 范围与安全边界

## 目标（In scope）

1. **一个本地多协议端点**：`/v1/models`、`/v1/chat/completions`、`/v1/responses`、`/v1/messages`、`/v1/messages/count_tokens`，零依赖 Node HTTP。
2. **多车道模型目录 + 可用性探测**：OpenRouter（自带 Key）、OpenCode 公共免密车道、Kilo `isFree` 免费池；只列免费模型，记录本机出口实测结果与车道断路窗口。
3. **宿主适配缝**：把「与 harness 内核耦合的部分」压缩到单文件，缺失即降级。
4. **可审计**：所有对外请求的域名、凭据来源、写入路径都能一眼看清。

## 明确不做（Out of scope，且永不添加）

| 项 | 理由 |
|---|---|
| 第三方账号池（LobsterAI / Qoder / TRAE / Cline / Gemini…） | 需要持有他人账号的 cookie / password / refresh_token；违反对方 ToS |
| 积分领取 / 自动注册 | 同上，且属于滥用免费额度 |
| 自更新 / 热重载 / 远程公告 feed | 让远端可以推送并在本机自动执行代码；运维改用 OpenClaw 受管机制 |
| 明文存储任何 key | 只读环境变量；不落盘、不进日志、不回显 |
| 代理他人流量（中继池） | 无法确认提示词去向；公共车道只直连官方公开端点 |

## 凭据策略

- OpenRouter 唯一来源：进程环境变量 `OPENROUTER_API_KEY`
- OpenCode / Kilo 公共免费车道不需要用户 Key；OpenCode 使用公开的 `Bearer public`，Kilo 不发送鉴权头
- 项目代码**不读取** `~/.config`、`~/.codex`、`~/.openclaw` 下的任何密钥文件
- 日志中 key 一律掩码为 `…last4`
- 如需轮换：由使用者在自己的终端操作，不经过本服务
- 状态文件只保存模型可用性、冷却窗口和车道断路窗口；不保存凭据、提示词或回复

## 判定"免费"的口径

- OpenRouter：`pricing.prompt == 0 && pricing.completion == 0`，缺失或无效价格不当成免费。
- OpenCode：按上游固定版本 `isFreeLane` 规则筛选（`big-pickle` 等固定例外 + `-free`/`_free` 后缀）。
- Kilo：只取 listing 中 `isFree: true` 的行；同时保留 `mayTrainOnYourPrompts` 供调用方判断隐私风险。
- 目录带抓取缓存时间；不把目录候选当作已实测可用名单。

## 失败姿态

- 目录抓取失败 → 返回缓存（若有）并标记 stale；无缓存则 503
- 上游 402/429 → 原样透传状态码与错误体（协议入口转为对应错误信封），不伪造成功
- OpenRouter 未配置 key → OpenRouter 车道聊天返回 401；公共免费车道不受影响
- OpenCode 真实 429 → 车道级断路：无 `Retry-After` 默认 6 小时，有值封顶 30 分钟；`FreeTierError` 为独立车道锁；手动探测可显式绕过窗口
- Kilo 429 → 按模型冷却，不锁整个车道
