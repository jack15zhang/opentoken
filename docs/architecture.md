# 架构：从上游提炼的五个可复用模式

来源：对 `Ebony-Vinyl/dsh-our-free-model` v2.8.3 的只读代码审查（2026-11-10）。
本文件只记录**模式**，不复制实现；每条都标注了它在我们的项目里怎么落地。

---

## 模式 1：Adapter Seam（适配缝）

**上游做法**：整个插件对宿主内核的依赖被压缩到一个文件、一个函数。

```ts
// 上游 adapter/dsh-llm.d.ts —— 允许自己"知道"的全部内核内容
declare module '@deepseek-ai/dsh-llm' {
  export function attributionHeaders(): Record<string, string> | undefined
}
```

并在 `adapter/kernel.js` 里做**缺失即降级**：拿不到就用字面 User-Agent，绝不让插件启动失败。
再用 `scripts/catalog-test.mjs` 强制"adapter 层外不许 import `@deepseek-ai/*`"。

**为什么好**：换 harness 只改一处；内核升级不会连锁破坏；依赖面小到可以人工审查。

**我们的落地**：`src/adapter/seam.js` 只导出 `createSeam({ attribution })`，
宿主不适配时返回空实现，路由层完全不感知宿主。

---

## 模式 2：能力可选注入（graceful degradation）

**上游做法**：一切通过结构化 `ctx` 取得，`inject` 只声明"没有就活不下去"的那一项；
没有 web server 就没有面板，没有 attachments 就把图片降级为文本投影。

**我们的落地**：`seam.capabilities` 是**可选集合**，缺 `logger` 就用 no-op，
缺 `attribution` 就用默认 UA。任何可选能力缺失只降低功能，不阻断请求。

---

## 模式 3：SSE → async iterable 的背压安全通道

**上游做法**：`src/channel.js`，20 行，单生产者/单消费者。
`push` 永不阻塞生产者（无人消费时入队），`next` 挂起消费者而非轮询（空闲零成本）。

**我们的落地**：`src/channel.js` 独立实现同一语义，供流式转发使用。

---

## 模式 4：双协议面（OpenAI + Anthropic）

**上游做法**：对外既有 OpenAI 兼容 `/v1/chat/completions`（`index.js` 的 forward listener），
也有 `src/anthropic.js`（37 KB）做 Anthropic Messages 格式适配。

**为什么好**：一次实现，所有主流客户端可用；不必为每个 harness 写插件。

**我们的落地**：MVP 先只做 OpenAI 面（覆盖绝大多数客户端）；
Anthropic 面留作 Phase 2，接口位置在 `src/gateway.js` 的 route 表。

---

## 模式 5：边缘网关的四道闸

**上游做法**（`worker/wrangler.toml`）：

| 闸 | 配置 |
|---|---|
| 模型白名单 | `MODELS = "deepseek-ai/deepseek-v4.1-flash,..."`，空串=放行全部 |
| 防重放 | `CLOCK_SKEW_SECONDS = "600"` 签名时间窗 |
| 请求体上限 | `MAX_BODY_BYTES = "8388608"`（8 MiB） |
| 限流 | 可选 Workers rate-limit binding，缺失则跳过 |

密钥走 `wrangler secret`（`UPSTREAM_URL` / `UPSTREAM_API_KEY` / `SIGNING_SECRETS`），不入库。

**我们的落地**：MVP 在 `gateway.js` 内实现前三道（白名单、体积上限、显式超时）；
限流与签名留到需要暴露到公网时再加——**先不暴露**。

---

## 反面教材（我们不照搬的部分）

1. **账号池 + 积分领取**：上游 2.0 起接入 10 个第三方产品账号渠道，
   源码中 `cookie` / `password` / `refresh_token` 分别命中 17 / 13 / 7 次，
   并在 `src/subscriptions.js` 引用 `auth.openai.com`（OpenAI 订阅登录）。
   这要求用户把真实账号交给插件。
2. **自更新 + 热重载 + 远程公告 feed**：作者推 JSON 即可让插件下载并运行新代码。
   上游自己在 manifest 里留了 `distribution=managed` 开关来关掉这三项——说明作者知道风险。
3. **静态不可验证的上游**：`eac-login.js` / `chan-relay.js` / `catalog.js` / `eac-user.js`
   四个模块内**没有任何硬编码域名**（仅 `localhost`），端点由配置下发，
   因此无法静态确认提示词最终去向。
