# magpie-peak-warden

Magpie 网关中间件：在路由端逐事件清理脏流式输出、校验工具调用、统计慢速座位并在路由时绕行。

零依赖、纯标准 JS（moejs 兼容），不整段缓冲、不并行克隆、不额外调用 witness/referee 模型。

- npm 包：`@shawn-svan/magpie-peak-warden`（当前版本 `0.1.1`，公开发布）
- 仓库：https://github.com/SHAWNSVAN/magpie-peak-warden
- 网关入口：`magpie-peak-warden.gateway.js`（package.json 的 `magpie.gateway` 指向它）
- 运行环境：Node.js 18+
- 设计来源：借鉴 [`dsh-peak-warden`](https://github.com/mamka-sobaki/dsh-peak-warden) 的流隔离/守卫思路，按 Magpie 逐事件网关接缝重写

## 功能

覆盖四种 Agent 协议，流式和非流式都生效：

- `chat` — Chat Completions
- `anthropic` — Anthropic Messages
- `responses` — OpenAI Responses
- `gemini` — Gemini

四类脏数据处理：

1. **流式文本净化**
   - 单一匹配器 + 有状态候选扫描：跨 SSE 事件检测并截断 DSML/控制标签泄漏。标记文法为 `<` + 至多 32 个空白 + 可选 `/` + 至多 32 个零宽 + 可选 `|`/`｜` + 至多 32 个空白 + 目标词，目标词字母之间也允许插零宽字符。
   - 尾部最多持有 199 个码点等待标记成型；超过上界的候选直接判死并原样放行，不会无限持有。
   - 删除非法控制字符/替换字符；超过 `garbledLimit` 判定乱码并截断。
   - 检测正文和 reasoning 中的复读/退化循环（重复句子、6/8/12-word n-gram）；默认只记录日志 `loop`，不截断正文、不改 finish，只有配置 `loopMode: "truncate"` 才硬截断。
   - 检测 `silent_stop`、`truncated`（`max_tokens`）、`bad_finish`、`finish_error`、`incomplete`。
   - 纯文本截断优先改成协议的非 stop finish_reason（例如 `content_filter` / `length` / `max_tokens`）；协议结束帧无法表达时在截断点追加固定标记 `[magpie-peak-warden: truncated]`。不会把截断伪装成正常结束。
2. **工具调用结构校验**
   - 累积流式 tool_call 片段，检查 JSON 合法性、工具名是否存在于请求定义、必填参数是否齐全；支持 Responses `namespace` 工具，以及请求 `additional_tools` / `tool_search_output` 输入项里的工具定义。
   - 合法调用原样放行；坏调用停止放行后续事件并丢弃结束帧（流中断），不修复参数。
   - **截断流不校验工具调用**：流已被切断（`length` / `max_tokens` / `incomplete` / `failed` / `MAX_TOKENS`）时一律放行终止帧，优先保活；代价是截断流里的坏调用也会被放行。
3. **非流式回复清洗**
   - 可清洗的 DSML/控制字符会改写；无法修正的复读、坏工具调用、异常结束只写摘要日志，不改写整段成功回复。
   - 清洗与诊断解耦：即使存在不可修复诊断，泄漏清洗照常执行。
   - 合法终止值不算异常：chat `content_filter`、anthropic `refusal` / `pause_turn` / `model_context_window_exceeded`、gemini `SAFETY` / `RECITATION` / `PROHIBITED_CONTENT` / `SPII` / `BLOCKLIST` / `LANGUAGE`、responses `cancelled`。
   - Responses 结束快照保留工具调用 item（`function_call` / `custom_tool_call` / `mcp_call`），只重建文本 item。
4. **慢速/压力统计与座位策略**
   - 只计可见输出 token（排除 reasoning/thinking）；无法区分 reasoning 时跳过该请求的慢速判定。
   - TPS 低于 `minTps`、按模型 + 账号独立连续计数；达到 `slowConsecutive` 后在 `slowBlockMs` 内记为慢速。
   - 导出策略 `peak-warden`：把慢/冷座位排后，不拒绝请求、不切换模型；只有仍在冷却期（`blockedUntil` 未到期）内的座位才被降权。
   - 始终生效；高峰/压力指标只记日志。

## 安装与启用

### npm

```bash
npm install @shawn-svan/magpie-peak-warden
```

### Magpie 插件

Magpie 通过 `plugin add` 加载网关中间件（本地目录路径已实测；也支持 Magpie 的 git/npm 插件形式）：

```bash
# 本地目录
magpie plugin add ./magpie-peak-warden

# 或 GitHub 仓库
magpie plugin add https://github.com/SHAWNSVAN/magpie-peak-warden.git

# 或 npm 包
magpie plugin add @shawn-svan/magpie-peak-warden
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

## 本版本已知残余

- **非流式 `stop` + 工具调用仍记 `bad_finish`**：与流式路径不一致，非流式尚未按同事件终止信号区分。
- **responses `cancelled` 与 `incomplete_details.reason:content_filter` 可能并存**：两种状态语义未收敛。
- **慢速座位状态表无淘汰**：`usage-guard` 的座位状态长期驻留，条目数随模型 + 账号组合增长。

## 上游 `dsh-peak-warden` 有、但 Magpie 侧明确未做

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

当前 **113 项**测试全部通过（`node --test`）。

## 版本与发布

| 版本 | git 标签 | 说明 |
| --- | --- | --- |
| `0.1.1` | `v0.1.1` | 当前版本：非流式清洗与诊断解耦、Responses 快照保留工具调用、协议状态判定、统一匹配器与有状态扫描、慢速座位只按冷却期降权，并以 `@shawn-svan/magpie-peak-warden` 公开发布 |

- 未加 scope 的旧包名 `magpie-peak-warden` 已被作者从 npm 撤回，不再提供；请只用 `@shawn-svan/magpie-peak-warden`。
- npm 包名、版本与 git 标签三者对应：`npm view @shawn-svan/magpie-peak-warden version` 应与本 README、`package.json` 和 `v*` 标签一致。

## 验证范围（2027-01-01 核验）

- 本版本 5 项修复由仓库内 113 项单元/行为测试 + 独立验收复核覆盖（含四协议同族变体，以及与修复前基线的同形状对照）。
- **未核验**：本次修复没有在真实 Magpie 网关（v0.1.7032）上做联调，守卫在真实网关接缝上的实际行为未被观测。真实网关联调验证过的是本版本之前的守卫行为。
