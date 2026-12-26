# magpie-peak-warden

Magpie 网关中间件：在路由端逐事件清理脏流式输出、校验工具调用、统计慢速座位并在路由时绕行。

零依赖、纯标准 JS（moejs 兼容），不整段缓冲、不并行克隆、不额外调用 witness/referee 模型。

- 仓库：https://github.com/SHAWNSVAN/magpie-peak-warden
- 版本：`0.1.1`（未发布 npm，`package.json` 标记 `private: true`）
- 设计来源：借鉴 [`dsh-peak-warden`](https://github.com/mamka-sobaki/dsh-peak-warden) 的流隔离/守卫思路，按 Magpie 逐事件网关接缝重写

## 功能

覆盖四种 Agent 协议，流式和非流式都生效：

- `chat` — Chat Completions
- `anthropic` — Anthropic Messages
- `responses` — OpenAI Responses
- `gemini` — Gemini

四类脏数据处理：

1. **流式文本净化**
   - 跨 SSE 事件检测并截断 DSML/控制标签泄漏；尾部持有窗最多 24 个码点 / 96 UTF-8 字节。
   - 删除非法控制字符/替换字符；超过 `garbledLimit` 判定乱码并截断。
   - 检测正文和 reasoning 中的复读/退化循环（重复句子、6/8/12-word n-gram）；默认只记录日志 `loop`，不截断正文、不改 finish，只有配置 `loopMode: "truncate"` 才硬截断。
   - 检测 `silent_stop`、`truncated`（`max_tokens`）、`bad_finish`、`finish_error`、`incomplete`。
   - 纯文本截断优先改成协议的非 stop finish_reason（例如 `content_filter` / `length` / `max_tokens`）；协议结束帧无法表达时在截断点追加固定标记 `[magpie-peak-warden: truncated]`。不会把截断伪装成正常结束。
2. **工具调用结构校验**
   - 累积流式 tool_call 片段，检查 JSON 合法性、工具名是否存在于请求定义、必填参数是否齐全；支持 Responses `namespace` 工具，以及请求 `additional_tools` / `tool_search_output` 输入项里的工具定义。
   - 合法调用原样放行；坏调用停止放行后续事件并丢弃结束帧（流中断），不修复参数。
3. **非流式回复清洗**
   - 可清洗的 DSML/控制字符会改写；无法修正的复读、坏工具调用、异常结束只写摘要日志，不改写整段成功回复。
4. **慢速/压力统计与座位策略**
   - 只计可见输出 token（排除 reasoning/thinking）；无法区分 reasoning 时跳过该请求的慢速判定。
   - TPS 低于 `minTps`、按模型 + 账号独立连续计数；达到 `slowConsecutive` 后在 `slowBlockMs` 内记为慢速。
   - 导出策略 `peak-warden`：把慢/冷座位排后，不拒绝请求、不切换模型。
   - 始终生效；高峰/压力指标只记日志。

## 安装与启用

Magpie 通过 `plugin add` 加载网关中间件（本地目录路径已实测；也支持 Magpie 的 git/npm 插件形式）：

```bash
# 本地目录
magpie plugin add ./magpie-peak-warden

# 或 GitHub 仓库
magpie plugin add https://github.com/SHAWNSVAN/magpie-peak-warden.git
```

确认已加载：

```bash
magpie plugin list --json
```

加载成功后应看到网关钩子 `onRequest`、`onEvent`、`onResponse`、`onUsage` 和策略 `peak-warden`。默认对所有 Agent、供应商、模型生效，可用选项排除。

## 配置

在 Magpie 插件配置的 `magpie.options` 中覆盖默认值：

```json
{
  "magpie": {
    "gateway": "./magpie-peak-warden.gateway.js",
    "options": {
      "excludeProviders": [],
      "excludeModels": [],
      "minTps": 20,
      "slowConsecutive": 4,
      "slowBlockMs": 600000,
      "garbledLimit": 2,
      "loopMode": "log"
    }
  }
}
```

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `excludeProviders` | `[]` | 排除的供应商 ID 列表；空表示全部生效 |
| `excludeModels` | `[]` | 排除的模型 ID 列表；空表示全部生效 |
| `minTps` | `20` | 低于该可见输出 TPS 记为慢速 |
| `slowConsecutive` | `4` | 同一模型 + 账号连续慢速次数达到该值后进入冷却/慢速 |
| `slowBlockMs` | `600000` | 慢速冷却时长（毫秒，默认 10 分钟） |
| `garbledLimit` | `2` | 非法控制/替换字符容忍次数，超过即判定乱码并截断 |
| `loopMode` | `"log"` | 复读循环处理：`"log"` 只记录不改输出；`"truncate"` 恢复硬截断并改写非 stop 结束信号 |
| `pressureWindowMs` | `600000` | 压力统计滚动窗口（高级选项，代码默认 10 分钟） |

## 日志

所有日志均为单行摘要，不包含回复正文、prompt 或密钥。例如：

```text
[peak-warden] code=dsml_leak model=mock/dsml provider=- account=- status=truncated
[peak-warden] code=anthropic_tail_truncated model=mock/tail provider=- account=- status=truncated
[peak-warden] code=tool_unknown model=mock/bad-tool provider=- account=- status=interrupted
[peak-warden] code=skipped model=clean provider=mock account=- status=200 tps=- streak=0 ...
```

常见 code：

- 流式文本/结束：`dsml_leak`、`loop`、`silent_stop`、`truncated`、`bad_finish`、`finish_error`、`incomplete`、`anthropic_tail_truncated`
- 工具校验：`tool_bad_json`、`tool_unknown`、`tool_missing_required`
- 非流式：`nonstream_dsml_leak` 以及对应的 loop/silent/tool 摘要
- 用量/慢速：`slow_tps`、`fast_tps`、`slow_blocked`、`skipped`

## 已知限制与 Magpie 未做事项（可转 Pi 候选）

### 因 Magpie `onEvent` 接缝做不到 / 未做

- **已发出的字节无法撤回**：已输出的前缀、已展示的复读、已流出的坏工具参数无法收回，只能删除/停止当前和后续事件并记日志。
- **Anthropic 流末半截标签的精确性妥协**：持有窗后半截可能是 DSML 前缀时，若直到 `content_block_stop` 都没有后续同 index delta，只能扣下该后缀并把正常 `end_turn` 改成 `message_delta` 的 `max_tokens`（日志 `anthropic_tail_truncated`），不能同时释放尾段并保留标准关闭帧。代价是极少数干净文本若恰好以 `<DS` 这类前缀结尾会被截断并标记。
- **坏工具流的中断信号有宿主限制**：插件丢弃 finish 帧，但 Magpie 仍可能发送 `data: [DONE]`（`[DONE]` 绕过钩子），且已经流出的 tool_call 片段无法撤回；不能保证所有客户端都不执行。
- **多文本块流的全局截断 nit**：当前全局 `markEnded` 在一个文本块截断后可能抑制同一响应后续的干净块正文，属于已知残余边界。
- **协议边界残余 nit**：Responses `.done`/多 item 尾段形状、Gemini `releasedParts` 顺序、重复工具定义的 schema/null/首字段 key 语义对齐仍有边角未覆盖。
- **非流式不可修复项只记录**：复读循环、坏工具调用、异常结束不改写整段成功回复；没有自动续跑、重试或降级。
- **没有整段缓冲 / 供应商故障切换**：网关中间件不修改请求目标，不做模型或供应商自动 fallback。

### 上游 `dsh-peak-warden` 有、但 Magpie 侧明确未做

- **高峰时段/风暴自动激活**：`peakHours`、`peakTimezoneOffsetHours`、`forcePeak`、`pressureThreshold`、`autoEscalateOnAnomaly`；当前始终启用，只把压力指标写日志。
- **Hedged requests / quorum 并行克隆**：`single-model-hedge`、`quorum`、`candidateModels`、`lanesPerRound`、`adaptiveHedge`/`hedgeDelayMs`、`maxRounds`、竞争取消、`PEAK_NO_CLEAN_CANDIDATE` 等。
- **独立 Witness / Referee 模型校验**：`witnessFinalText`、`decision-first` / `llm-only`、`decisionModels`/`decisionBaseUrl`/`OPENCODE_CONSOLE_TOKEN`、`refereeModels`/reasoning effort。
- **硬故障模型隔离/熔断**：上游 `quarantineMs` 的模型隔离与 `slowCooldownMs` 冷却；当前只有慢座位统计/排后，没有硬守卫隔离。
- **请求级错误透传语义**：如 `IMAGE_OFFLOAD_REQUIRED`、`CONTEXT_WINDOW_EXCEEDED` 等原样透传，不隔离、不重试、不替换为统一错误；当前没有对应错误分类逻辑。
- **状态/遥测/UI/日志轮转**：上游状态查询、journal 轮转、客户端状态展示；当前只有 `console.log` 摘要。
- **工具参数修复**：当前只校验并中断坏调用，不修复 JSON；需要修复时使用独立插件（社区 `fix-tool-args`）。
- **供应商 `fetch` 整段缓冲 / 自动账号故障切换**：明确未做。

> Pi 侧建议优先考虑：消息/轮次完成后清洗或提交前校验（可完整保留干净尾段、撤回/替换坏工具调用、自动续跑空回复），其次再评估高峰调度、隔离熔断、witness/referee 等更重的 harness 能力。

## 测试

需要 Node.js 18+，零依赖：

```bash
npm test
```

当前 76 项测试全部通过。E1 还使用本机 Magpie v0.1.7032 真实网关（隔离临时配置 + 本地 mock OpenAI 上游）验证过：干净 Chat 流不变、跨 chunk DSML 截断且无泄漏、Anthropic 尾段保留 `content_block_stop` 并标记 `max_tokens`、坏工具调用无 finish 帧、日志无正文和密钥。
