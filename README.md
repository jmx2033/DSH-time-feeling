# dsh-time-feeling（时间感）

> DSH Host 插件：每个**轮次**开始时向模型上下文注入一条带本地时区时间的**时间锚点**，
> 并随会话日志持久化。模型因此能排列事件先后、换算「昨天」「半小时前」这类相对时间。

## 它解决什么

DSH 的模型上下文默认不含「现在几点」，由此产生两类故障：

1. **跨对话时间顺序失真**：对话 A 里已完成的事，到对话 B 里被模型误判为「还没做」；
2. **相对时间无法推算**：「昨天那个改动」「半小时前的报错」没有绝对时间线可映射。

锚点消息给每个轮次一个明确的时间参照点，且以 `user/message` 落在会话日志里，
后续轮次、会话恢复、fork 之后都能从历史中读到它。

## 注入效果（模型可见文本）

```text
[时间锚点] 本轮对话的开始时刻：2026-10-25T12:13:49+08:00（本地时区）。
请以此作为事件先后顺序的依据；相对时间表述请换算为该锚点的相对量。
```

格式为 `YYYY-MM-DDTHH:mm:ss±HH:mm`：日期时间取**运行 dsh 的宿主机器本地时区**，
偏移量带真实夏令时/非整点时区（如 `+05:45`），不用 UTC 的 `Z` 后缀。

## 实现要点（已对照 dsh 0.2.1-rc.2 源码）

- **接缝**：监听 `agent/pre-step`（waterfall），只在 `step === 1` 时介入——这是每个
  轮次的第一次、也是唯一一次消息决策点，因此天然「每 turn 恰好一次」，轮内后续
  step 原样放行。
- **持久化**：决策里新增的 `user` 消息会被 agent loop 以 `user/message` 追加进会话
  日志。模型可见即已记录，不新增事件类型、不改 Session 格式、不需要格式迁移。
- **为什么不 `agent.inject()`**：`inject()` 写入的是 `next-step` 队列且**不唤醒驱动**
  （源码：`inject → send(input, "next-step", false)`）。而 `turn/start` 提交之后、
  首个 `pre-step` 之前没有可靠的注入窗口；在 `turn/start` 上注入只能保证「之后某个
  step」可见，不能保证**本轮首个请求**可见。`agent/pre-step` 直接改写本轮首步的
  `messages`，语义最强且没有时机竞态。
- **不 import 任何宿主包**：只用 `node:crypto` / `node:util` 级别的内置能力与相对
  路径，插件包无需声明 dsh 包的依赖。
- **只读事件、可逆注册**：`ctx.on()` 随插件卸载自动撤销，不写手动清理。

## 压缩后的时间线锚点（v0.2.0）

上下文压缩（compaction）会把 surface 上的历史——包括每轮锚点——替换成一份按
「Turn N」组织、**不记录日期**的摘要。压缩发生在跨日长会话里时，模型会把摘要里的
全部历史当成「最近」：10-23 到 11-09 的事被统一说成「今天完成了什么」。

本插件监听持久事件 `compaction/end`，在压缩完成后的**下一个轮次首步**补注一条
`[时间线锚点]`：

```text
[时间线锚点] 本会话自 2026-10-23 起（跨 27 个自然日），已发生 11 次上下文压缩，最近一次在 2026-11-10T11:27:44+08:00。
压缩摘要按“Turn N”组织且不记录日期：摘要中的历史并非都发生在今天或昨天，跨日事件不要合并为同一天；需要早期事件的确切日期时请向用户确认，不要推断。
本消息由 time-feeling 插件在上下文压缩后补注，无需回复。
```

- 会话首日从 `agent.session.snapshotEvents()[0].time` 推导（官方 time-context 同样
  按 `agent.session` 取数）；拿不到时省略首日句，只报压缩次数与时间。
- 压缩计数是进程内的：DSH 重启后从零计（跨度句不受影响）。
- 每次压缩只补注一次；`compaction/prune`（单条 shadow）不触发。
- 与每轮锚点同一轮出现，顺序：用户消息 → 时间线锚点 → 时间锚点。
- 跨会话的时间失真（昨晚的事在 A 会话、今早的在 B 会话）锚点管不了，仍需交接文档
  或记忆类插件。

## 与官方 `@deepseek-ai/dsh-time-context` 的关系

本插件与官方 time-context 用的是同一个接缝（`agent/pre-step`），但粒度不同：

| | 官方 time-context | 本插件 time-feeling |
|---|---|---|
| 注入频率 | 每个 **step** 一次（默认 10 分钟节流） | 每个 **turn** 一次 |
| 文本 | `Time sampled while preparing turn N, step M: ...` | `[时间锚点] 本轮对话的开始时刻：...` |
| 附带信息 | 距上一条消息的时长、浏览器时区策略行 | 事件排序与相对时间换算提示 |
| 时间格式 | `...+08:00[Asia/Shanghai]` | `...+08:00` |

两者可以并存：模型会同时看到「每步采样」与「每轮锚点」，不冲突，但上下文里会多出
一类时间信息。若只想保留本插件，可在 agent preset 里禁用 `time-context` 行。

## 配置

`cordis.patch.yml` 中的 `config`：

| 键 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `enabled` | boolean | `true` | 总开关 |
| `timeZone` | string | 宿主本地时区 | 覆盖时区，IANA 名（`Asia/Shanghai`）或 `UTC`；别名会被 Intl 归一 |
| `template` | string | 见上方默认文本 | 自定义锚点文本，**必须**含 `{time}` 占位符；可用 `{zone}` |
| `note` | string | 无 | 追加在锚点末尾的额外说明（如「时间以服务端为准」） |

```yaml
- insert:
    - id: time-feeling
      name: '@local/dsh-time-feeling'
      config:
        enabled: true
        # timeZone: Asia/Shanghai
        # note: 相对时间一律以本条锚点为基准。
```

配置在插件激活期校验：非法时区、类型错误、模板缺 `{time}` 会让该行加载失败并报错，
而不是在某个轮次里静默出错。

## 安装

把本目录作为 bundle 安装到当前 profile：

```text
plugin_manager action="install_bundle" target="D:\DeepSeek Harness\resources\dsh-time-feeling"
```

安装后 bundle 自身的 `cordis.patch.yml`（`insert: time-feeling`）参与组合，profile 用户层
的 `cordis.patch.yml` 不会被改写；卸载用 `remove_bundle`。

## 验证

1. 发一条新消息，检查会话日志里该轮 `user/message` 中出现一条以 `[时间锚点]` 开头的
   用户消息；
2. 一轮内多次工具调用，确认只有一条锚点（`step === 1` 那次）；
3. 关闭并重开会话继续对话：历史锚点仍在，且不会因恢复而重新注入；
4. 观察注入后的事件流：不出现「注入 → 触发 → 再注入」的连环反应。

本地纯函数测试（不依赖宿主）：

```text
node test/time.test.mjs
node test/message.test.mjs
node test/plugin.test.mjs
```

## 已知取舍

- **长 turn 内锚点停留在轮次起点**：一个持续两小时的 turn，模型看到的仍是轮次开始
  时刻。需要 turn 内实时感知时，应叠加 step 级刷新，而不是推翻每轮方案。
- **时钟可信度**：时间取自宿主机器本地时钟；机器时区/时钟错误会原样传给模型。
  时钟回拨（NTP 校准、手动改时间）会让锚点非单调，提示词已按「参照锚点」措辞。
- **对所有 agent 生效（含 subagent）**：插件装在 profile 层，根上下文注册的
  `agent/pre-step` 监听会收到所有活着的 agent 的事件，因此子代理同样每轮获得锚点。
  这是宿主级注册的自然结果（Cordis 的作用域只过滤 agent 级注册，不向上收缩根注册）。
- **锚点会进入压缩与快照视野**：每个 turn 约 60–90 token；压缩后锚点按普通历史消息
  处理，跨日长会话依赖 v0.2.0 的压缩后时间线锚点补注（见上文）。
- **空轮次不注入**：本轮没有任何模型可见输入时（`decision.messages` 为空）不注入，
  避免把本该立即结束的轮次变成一次无意义的模型请求。
