# OpenClaw 移植目标与功能对照

目标：将 Ebony-Vinyl/dsh-our-free-model 从 dsh 移植到 OpenClaw。以用户可见行为和测试验收为准，不以复制宿主代码为准。open-token 已从最小接入推进到多免费车道、组合路由和三种线协议，并部署到本机网关与 OpenClaw 插件；仍不是完整移植版。

基线：[上游 f1445642](https://github.com/Ebony-Vinyl/dsh-our-free-model/tree/f1445642d010f7b262e1b6347259a759df068de1) · [功能说明](https://github.com/Ebony-Vinyl/dsh-our-free-model/blob/f1445642d010f7b262e1b6347259a759df068de1/docs/features.md)。后续更新基线需明确记录版本和行为变化。

| 功能面 | 上游能力 | open-token 当前状态 / 验收差距 |
|---|---|---|
| 发现与选型 | 免费车道和 Kilo 免费池；探测、状态显示、选模型 | 已接入并部署 OpenRouter、OpenCode 公共免密目录、Kilo `isFree` 免费池；支持车道命名空间、能力/隐私字段、状态持久化、OpenCode 车道断路。`/v1/models` 支持 `region=1` 暴露地区受限项、`sort=name|lane|availability`；`npm run probe` 输出首包/总耗时与 tokens/sec。完整选择器 UI 仍未对齐 |
| 聚合与自带凭据 | 多提供方注册、发现、测试、Base URL 覆盖 | 仍只有 OpenRouter 自带 Key 车道；77 家提供商注册表、发现/测试/Base URL、本地模型与订阅未实现 |
| 路由与恢复 | `combo:<name>`、正文输出前失效降级、受限的自动恢复 | 已实现 fallback / round-robin / smart / usage / pace、嵌套组合、正文前降级、已输出正文不重放；纯思考同模型受限恢复待做 |
| 协议和网关 | Chat Completions、Responses、Anthropic Messages；本地客户端接入 | 三种网关入口已实现并部署（JSON/SSE、工具调用、thinking、本地 `count_tokens`）；OpenCode 按 listing 的 `recommended_api` 选择 Chat/Responses/Messages/systemone 出站并转回 Chat |
| 推理与上下文 | 推理档位、预算、工具输出压缩、可选 Headroom | 工具输出压缩已实现（默认开启，报错原样保留）；推理档位只透传 `reasoning_effort`/Responses `reasoning.effort`，预算、Anthropic thinking 映射和 Headroom 未完成 |
| 用量与操作界面 | 模型选择器、路由配置、用量看板、逐请求日志与设置 | OpenClaw 模型列表可用；其余缺失。使用受支持的 OpenClaw 界面和机制，不照搬 dsh 私有接口 |
| 扩展与运维 | 扩展中心、签名校验、公告、更新与回滚 | 未实现；默认沿用 OpenClaw 的受管安装、更新和审批，不引入独立后台远程更新 |
| 账号、订阅和 EAC | 外部账号渠道、积分、EAC、订阅及本地模型工作台 | 非默认迁移范围；官方授权且本人持有的凭据可单独评估；不迁移自动注册、账号池、刷积分、绕额度或提取其他应用登录态 |

## 第一阶段：模型选择器（已部署）

依据：上游 [免费车道说明](https://github.com/Ebony-Vinyl/dsh-our-free-model/blob/f1445642d010f7b262e1b6347259a759df068de1/docs/features.md#免费车道)、[被动状态更新](https://github.com/Ebony-Vinyl/dsh-our-free-model/blob/f1445642d010f7b262e1b6347259a759df068de1/src/core.js#L417-L441)、[成员判断](https://github.com/Ebony-Vinyl/dsh-our-free-model/blob/f1445642d010f7b262e1b6347259a759df068de1/src/core.js#L795-L813)及 [选择器测试](https://github.com/Ebony-Vinyl/dsh-our-free-model/blob/f1445642d010f7b262e1b6347259a759df068de1/scripts/picker-test.mjs#L83-L112)。

- 拉目录不触发推理；自然调用记录状态。`npm run probe -- <model-id>` 对明确零价的目录项发一次短请求，不自动重试。
- 未测试、429、5xx 或没有答复都不是下架理由；临时故障不覆盖此前有效判定。确认不可路由才隐藏，复测成功恢复；全部被明确判为不可路由时保留清单。列表可见并不等于已实测成功。
- 429 模型留在目录，冷却期间由本机拒绝重复请求，不打上游。OpenRouter/Kilo 按模型冷却（`Retry-After`，最长 24 小时，缺省 60 秒）；OpenCode 另按上游规则开全车道窗口（默认 6 小时，有值封顶 30 分钟）。
- 后续已补齐多车道与持久化（见下一节）。仍有差异：地区受限项暂仅通过 `?all=1` 可见，未注册到独立选择器路由；探测要求实际正文或工具增量，不把空响应判为成功；保留目录原排序，手动测速尚未实现。

## 第二阶段：免密车道、组合路由与协议桥接（已部署到本机）

### 离线通过（29/29）

- **车道目录**：`openrouter/` 保留原 id；OpenCode 加 `opencode/`、Kilo 加 `kilo/` 前缀；OpenRouter 与保留前缀冲突时改加 `openrouter/`。OpenCode 按上游 f1445642 的 `isFreeLane` 规则筛选；Kilo 按 `isFree:true` 筛选。目录刷新只发 GET，不触发推理。
- **OpenCode 车道断路**：真实 429 按出口开窗；无 `Retry-After` 默认 6 小时，有值封顶 30 分钟，与上游 `laneWindowFor` 一致。`403 FreeTierError` 是独立车道锁。断路窗口内本地直接返回 429 `lane_cooldown`，不发上游；手动探测可显式放行并在成功后清窗。
- **持久化**：模型状态和车道断路窗口写入 `~/.local/state/open-token/state.json`（可用 `OPEN_TOKEN_STATE_FILE` 覆盖；空值关闭），0600 权限、原子替换，不含凭据或对话。测试覆盖重启后继续拒绝，直到手动探测恢复。
- **组合路由**：`combo:<name>` 虚拟模型，支持 `fallback` 与 `round-robin`（含 stickyLimit）、嵌套组合、成员缺失丢弃、容量取交集、`combo` 不被 picker 隐藏。SSE 候选在出现正文/工具调用增量前失败会整段丢弃并换下一环；思考增量不算正文；一旦输出已提交，后续错误只按正常流结束，不跨模型重放。
- **协议入口**：新增 `POST /v1/responses`、`POST /v1/messages`、`POST /v1/messages/count_tokens`。覆盖文本、工具调用、thinking、图像块基本转换、JSON 与 SSE 事件、错误信封和本地 token 估算。所有入口复用同一个 Chat 转发器，因此也继承车道断路、组合路由和状态记录。
- **出站协议**：OpenCode 模型按 listing 的 `recommended_api` 走 `responses`、`messages` 或 `systemone` 端点；请求由 Chat 转换过去，响应再转回 Chat，流式客户端收到合成 Chat SSE。`systemone` 走 `/inference/systemone/v1/systemone` 决策协议（`{model,state,questions}` → `{answers,usage}`，形状依据 `@ai-sdk/typesafe-ai` 3.0.52），由固定意图选择题包装回 Chat；属于服务端可达，不等价于原生 Chat 模型。
- **视图与测速**：`/v1/models` 新增 `region=1` 与 `sort=name|lane|availability`；`npm run probe` 输出 `firstEventMs`、`elapsedMs`、`outputTokens`、`tokensPerSec`。
- **工具压缩**：请求发出前压缩 `role:"tool"` 的长输出，折叠重复行、截断超长行；报错结果原样保留，`OPEN_TOKEN_COMPRESS_TOOL_OUTPUT=0` 可关闭。
- **自动短名单**：`open-token:auto` 读取 `~/.config/open-token/shortlist.json`，默认保留 **8** 个候选，并尽量保证每个可用车道至少 2 个；按可用状态、模型参数和实测延迟排序。某个模型 429/不可用时在正文前切到下一环。`npm run shortlist` 做全量重排，`refresh-members` 每 6 小时增量复测；连续失败 3 次淘汰，组合全部失败时触发一次 10 分钟防抖的增量刷新。旧 `combo:auto` 仍可解析，但列表只展示新名字。

### 真实联通（隔离端口 + 部署后运行实例）

- 目录：40 个免费候选 = OpenRouter 16 + OpenCode 11 + Kilo 13；只列目录，未逐个推理。
- Kilo `kilo/kilo-auto/free`：Chat Completions 200；经本地 `/v1/messages` 流式返回 200（`message_start`…`message_stop`，`stop_reason=max_tokens`）；经 `/v1/responses` 返回 200（此次短输出只有 reasoning，`status=incomplete`）。
- OpenCode `opencode/deepseek-v4.1-flash-free`：首次 429 `FreeUsageLimitError`；第二次被本地车道断路直接拒绝 `lane_cooldown`，未再打上游。此次出口没有取得免费额度，不能把该车道当作当前可调用。
- OpenRouter 车道沿用此前已上线验证（Muse Ember 通过）；本次新增渠道不改变线上 8799 实例。
- 部署后：`opentoken-gw` 重启为新版，8799 返回 40 个候选且带 `availability`；OpenClaw 插件 generation 4 已加载，`models list` 列出全部 40 个模型；通过 OpenClaw 调用 `open-token/kilo/kilo-auto/free` 返回 `OK`（上游路由 `reflection/beam-contributor`）；已部署 `/v1/responses` 200、`/v1/messages/count_tokens` 200。
- 续部署 `6799a27` 后：当前目录 39 个免费候选（OpenRouter 16 / OpenCode 11 / Kilo 12，Kilo 上游少一个）；`/v1/models?sort=name` 与 `region=1` 正常；OpenClaw 通过 `open-token/kilo/upstage/solar-mini-4-5-free` 返回 `OK`；`npm run probe` 输出首包/总耗时与 tokens/sec；`kilo/kilo-auto/free` 当次自动路由超时，已改用其他 Kilo 免费模型复测。
- `open-token:auto` 实测：当前 Kilo 全部返回 429 `PROMOTION_MODEL_LIMIT_REACHED`，短名单刷新为 8 个 OpenRouter 模型；网关 `open-token:auto` 返回 200，OpenClaw 调用 `open-token/open-token:auto` 返回 `OK`（上游路由 `meta/muse-ember-1.1:free`）。

### 仍未对齐

- OpenCode `systemone` 线协议已实现（决策端点 + Chat 包装），但没有原生决策题结构；Responses / Messages / systemone 出站均按 listing 的 `recommended_api` 转换。
- 组合策略 smart / usage / pace 已实现（依赖调用方传入的配额/用量读数，用量计数为进程内）；纯思考 EOF/空停的同模型受限恢复；用户取消与流截断的更细粒度验收。
- 完整选择器 UI、逐项探测记录；地区视图/排序/手动测速已有命令行与小范围接口。
- 插件已改为 no-auth provider（公共免费车道不需要 OpenClaw 保存 Key），并已安装启用。

## 移植进度清单（2026-12-14）

### 已上线并实测

- [x] OpenClaw Provider 插件已安装并能发现模型；独立本机网关可响应模型目录和 Chat Completions。
- [x] OpenClaw → open-token → OpenRouter 实际对话通过：Muse Ember 返回 `OK`。两条 GLM 免费路由测试均为 429；目录中的 16 个候选不是逐个实测通过的名单。
- [x] 部署 `0c61c09` 后：OpenClaw → open-token → Kilo 免费池实际对话返回 `OK`；8799 目录 40 个候选；`/v1/responses` 与 `/v1/messages/count_tokens` 部署后返回 200。

### 已实现并部署

- [x] OpenRouter 零价判定、目录刷新不触发推理、手动单模型探测、429/临时故障/404/恢复与全批兜底。
- [x] OpenCode / Kilo 免密目录与路由、车道断路（6h 默认 / 30m 封顶）、FreeTierError 车道锁、状态持久化、重启恢复。
- [x] `combo:<name>` fallback / round-robin、正文前降级、已输出不重放、SSE 思考/错误边界与测试。
- [x] `/v1/responses`、`/v1/messages`、`/v1/messages/count_tokens`，JSON/SSE、工具调用、thinking、基础多模态与错误信封。
- [x] OpenCode `responses`/`messages` 出站协议、`/v1/models` 地区与排序视图、`probe` 延迟/吞吐指标、工具输出压缩；离线 29/29 通过。
- [x] `open-token:auto` 自动短名单、`npm run shortlist` 候选测试与刷新；离线 40/40 通过。
- [x] `smart`/`usage`/`pace` 组合策略与 `systemone` 出站转换；离线 43/43 通过（含 systemone 端点包装、smart 排序用例）。
- [x] 隔离端口实测 `opencode/jev-1.13-free`：Chat 200 `action (100%)`、流式 SSE、`/v1/messages`、`/v1/responses` 均返回 200。
- [x] 隔离端口真实目录（40 候选）、Kilo Chat/Anthropic/Responses 联通；OpenCode 429 断路与本地拒绝验证。
- [x] 提交 `0c61c09` 已推送到 GitHub `main`；8799 网关已重启为新版；OpenClaw 插件 generation 4 已安装并加载。
- [x] 提交 `6799a27` 已推送；8799 已重启；当前 39 个候选、地区/排序视图、probe 指标与工具压缩已生效。

### 剩余工作（按依赖顺序）

- [ ] **P0 剩余**：完整选择器 UI、逐项探测记录、正常/404/断网/恢复的更完整实测。
- [ ] **P1 剩余**：纯思考 EOF/空停同模型受限恢复、用户取消与流截断细粒度验收、完整多模态/工具兼容回归。
- [ ] **P2 渠道、推理与上下文**：对齐官方授权的自带 Key 渠道、提供方发现/测试及 Base URL 设置；评估本地模型和订阅接入；补推理档位/输出预算/Anthropic thinking 映射；工具输出压缩已完成，可选本地 Headroom 未做。
- [ ] **P3 OpenClaw 界面与运维**：迁移模型选择器、渠道与路由设置、用量看板、日志、网关鉴权和客户端接入；评估受管插件扩展、签名校验、公告、更新与回滚的 OpenClaw 等效实现。
- [ ] **全程验收**：按固定上游版本建立对照测试；完成真实上游调用、跨宿主兼容验证、第三方许可证与来源核对、打包/安装/升级/回滚检查。分别记录「离线通过」「真实联通」「已部署」。

### 必须单独记录的差异

账号渠道、订阅与 EAC 只评估官方授权且用户自己持有的凭据。自动注册、账号池、刷积分、绕额度、提取其他应用登录态不按原样迁移。上游独立远程自更新不直接搬入网关，优先用 OpenClaw 的受管机制实现等效运维。存在这些差异时不得宣称 100% 同款。

## 验收顺序

1. 钉住上游选型源码与测试，列出候选来源、探测请求、成功判据、状态、排序和失效恢复。区分目录中的候选、已探测、可调用三种状态。不能从一次 429 推断永久不可用。
2. 先用固定测试夹具验证排序、过期、限流和恢复；再对许可的上游做有限次数的实测。不为追求同一份列表而硬编码失败结果或绕过配额。
3. 接着对齐协议、组合路由和界面；每项分别记录「离线通过」「真实联通」「已部署」。未证实、未实现或有意不迁移的条目不得标作等价。

本文件只记录目标、基线和验收，不修改 `docs/scope.md` 的现行约束，也不授权发布或生产部署。
