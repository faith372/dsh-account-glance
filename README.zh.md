# dsh-account-glance

[English](README.md) | 中文

<p align="center">
  <img src="assets/card.png" alt="双栏账户卡片的浅色和深色预览，谷时为青绿色背景，峰时为暖橙色背景" width="624">
  <br>
  <sub>浅色与深色主题下的谷时和峰时卡片。图中金额与用量均为示例。</sub>
</p>

卡片位于 DSH Web GUI 侧栏底部「个人账户 / 设置」的正上方。整张卡片的背景随计费时段切换，谷时为青绿色，峰时为暖橙色。

| 区域 | 内容 |
| --- | --- |
| 左侧 | **DeepSeek 账户余额**。宿主使用 API Key 查询 `/user/balance`。悬停在金额上可查看来源，点击账户名旁的刷新按钮可重新查询。 |
| 右侧 | **当前费率和切换倒计时**。按北京时间计算，悬停可查看时段说明。 |
| 底部 | **今日估算消费**、Token 用量和调用次数。 |

计价只看**模型**，不看模型供应商 / 路由：`ali`、`vstec`、`deepseek-official` 上同一个模型按同一张表。模型 id 含 `deepseek`（不区分大小写）就用 DeepSeek 公开的 CNY 价表——flash 及一般 DeepSeek 模型走 flash 行，含 `v4-pro` 的走 v4-pro 行；`qwen`、`kimi`、`gpt` 等非 DeepSeek 模型不计价。

倒计时采用 DeepSeek 官方错峰规则（北京时间，全年 UTC+8）：**高峰** 为周一至周五 `09:00-12:00`、`14:00-18:00`，原价；**其余全部时段**（夜间、周末）以及**中国法定节假日的整天**按 **5 折** 计。flash 档为输入未命中 1 / 2、缓存命中 0.02 / 0.04、输出 4 / 8 元每百万 tokens（谷 / 峰）。倒计时在最后 1 分钟改为按秒显示。

> 这是按模型套 DeepSeek 官方刊例价的估算；第三方供应商（如百炼、vstec 中转）实际可能按自己的时段或活动计费，以账单为准。

## 安装

需要 **DSH 0.2.0-rc.1 或更高**。v1.6.4 同时声明支持宿主提供的 React 18.2+ 和 19，适配 DSH 0.4.x 的版本检查。不依赖其它插件，无额外依赖，也没有构建步骤。

```bash
git clone https://github.com/faith372/dsh-account-glance.git
dsh plugin --profile desktop add link:./dsh-account-glance
```

「插件」页的**添加插件**对话框也支持直接填仓库地址。手动安装：源码放到 `<profile>\plugins\dsh-account-glance\`，把包同时加进 profile 的 `dependencies` 与 `dsh.profile.bundles`，再链接进 `node_modules`（或跑一次 `pnpm install`）。**不要**自己往 `cordis.patch.yml` 里再插一次 `account-glance`——那一行由本包自带。

**从 1.5.x 升级到 1.6.2**：新增按模型计价的今日估算金额，并把「今日」账本里升级前记成 0 的金额用今天的会话日志回填。重启一次 DSH（或在「插件」页把这一行关掉再打开）并刷新一次页面即可；回填只读，不改历史日期。从更早版本升级是同一个动作——宿主半区是 1.4.0 引入的。

## 打开与关闭

侧栏**「插件」**图标 → **已安装** → **dsh-account-glance**：卡片开关管整个组合包，行开关管本卡。即时生效，不必重启或刷新；关掉后 dsh-usage 自己的速览卡自动回来。

## 数据从哪来

两个数据源都在本插件自己的宿主半区里，通过仅回环可访问的路由（`api/dsh-account-glance/overview`、`.../refresh`）提供给页面，API Key 永不进入浏览器。

- **余额**：`GET https://api.deepseek.com/user/balance`，Key 按「pi-ai 记录 → 配置的 env 引用 → 环境变量」顺序解析。没有探测值时回退到 `account` Remote（设置 → 账号与余额）。`baseURL` 指向转售商的 route 会显示为「不支持余额」，而不是拿官方端点去探；探测失败会保留上一个好数字并标出错误。
- **今日用量**：折叠 session 事件流，落在 `<DSH_HOME>/account-glance/ledger.json`（原子写、保留 180 天），**按北京日期分桶**。实时折叠用 `assistant/message` 自带的发生时间（缺失才用到达时间），跨天 / 峰谷边界不会因事件延迟而记错。
- **消费金额（估算）**按每条调用发生时的模型与时刻计价，**与供应商 / 路由无关**：
  - 模型 id 含 `deepseek`（如 `deepseek-v4.1-flash-1214`、`deepseek-v4.1-flash-1017`、`deepseek-v4.1-flash`、`deepseek-v4-pro-0813`）时，用 DeepSeek 公开的 CNY 价表：含 `v4-pro` 的用 v4-pro 行，其余 DeepSeek 模型用 flash 行；
  - `qwen`、`kimi`、`gpt` 等非 DeepSeek 模型照常统计 tokens 与调用次数，金额为 0。混合账本只累加已计价模型的金额，是估算而不是官方账单：不含活动优惠、代金券或套餐，以实际账单为准；
  - 卡片上金额前有 `≈`（有未计价调用时为 `≥`，或整行显示「未计价」）。
- **升级回填**：插件启动时用 `sessionQuery` 只读今天的会话日志（只扫描今天有写入的会话），按每条 `assistant/message` 的发生时刻重新折叠今天的账本，因此升级前已记成 `cost: 0` 的今日金额会自动补上；回填幂等，只替换今天，不改历史。若个别会话日志暂时读不到，可读的桶仍先重算，读不到的那个桶保留账本原值；`usage.today.backfill.complete` 会随 overview 下发（悬停金额可看到提示），并在 2s / 5s / 15s 后自动重试，恢复可读后再补齐。
- **模型价目覆盖**（可选）：在 `<DSH_HOME>/account-glance/pricing.json` 里按模型 id 覆盖或新增 CNY 单价，无需改包，仍然只看模型、不看供应商。`models` 下每个模型可写 `cacheHit` / `inputMiss` / `output`，值为非负数（峰谷同价）或 `{ "offPeak": 1, "peak": 2 }` 形式，缺的字段沿用内置价行。例如把 `deepseek-v4.1-flash-1214` 的输出价改成 12 元每百万 tokens：

  ```json
  {
    "models": {
      "deepseek-v4.1-flash-1214": { "output": 12 }
    }
  }
  ```

  模型 id 精确匹配（不区分是否含 `deepseek`，因此也能给非 DeepSeek 模型单独定价）；文件在下次启动 / 重载时读取。文件不是合法 JSON 或没有任何可用字段时整份忽略并沿用内置表，不会把账算坏。
- **读取重试**：页面读 overview 失败（例如插件热重载后宿主半区还没挂载）时会在 2s / 5s / 15s 自动短重试，成功即恢复，不用等 60 秒轮询；之后仍按 60 秒节奏刷新。
- **节假日**：官方把中国法定节假日整天按谷时计费。内置表含 2026 年官方数据与 2027 年推算数据；新年份不必等发版，只需在数据目录里放一个文件：

  ```json
  { "holidays": ["2027-01-01", "2027-02-05"] }
  ```

  写到 `<DSH_HOME>/account-glance/holidays.json`，宿主启动时并入内置表（用 `{ "replace": true, "holidays": [...] }` 则替换内置表——此时文件里必须列出你需要的全部日期，包括包里已有的年份）。宿主读入后会把生效日历随 overview 下发给卡片，因此徽标与账本的成本列始终一致。
- `@linxin666/dsh-usage` 是**可选**的：装了也不会冲突——本卡仍然优先读自己的路由，它的速览卡继续被隐藏，设置页与用量统计照常可用。

探测本身是只读的账户查询：不带 prompt、不产生 token、不扣额度。

## 验证

```bash
npm test    # 等价于 node test/verify.mjs && node test/host-verify.mjs
```

两套都离线运行。客户端套件执行交付产物 `lib/client.js`（座位与节奏、探测值压过 `account` 钱包、回退调用的身份字段、DeepSeek 官方峰谷的 8 个边界场景（含法定节假日）、15 秒超时、刷新按钮、短重试恢复、部分回填提示、各降级路径、回退读 dsh-usage）；宿主套件覆盖时钟与价表——内置节假日表、2027 推算日期、`holidays.json` 的追加/替换/畸形三种形态、按模型匹配、flash / v4-pro 价行、同一模型跨供应商同价、`pricing.json` 覆盖与非法输入、事件时间与跨天桶、部分回填的标记与重试——外加账本、凭证解析与探测形态、异源防护、session 折叠、今日回填、路由栅栏、重启后的持久化与入口注册。

## 已知限制

- 隐藏 dsh-usage 速览卡依赖它自己的 `data-dsh-plugin="usage"` / `data-dsh-part="foot-card"` 属性；它改名则两张卡会同时出现（功能不受影响）。
- 余额属于当前 Key 所属的 DeepSeek 账户，换 Key 就会换数字。
- 金额是**估算**：只看模型名（含 `deepseek` 的模型按 DeepSeek 官方价表计价；`qwen`、`kimi`、`gpt` 等其它模型只有 tokens 与调用次数）。同一个 DeepSeek 模型在任何供应商 / 路由上同价，不反映第三方中转或百炼自己的折扣 / 时段；按公开刊例价（未含活动优惠 / 套餐）计算，可能和实际账单有差。
- 时段固定使用 DeepSeek 官方错峰规则（含中国法定节假日全天谷时），不跟随第三方供应商自己的忙闲时段。
- `pricing.json` 的键是模型 id 精确匹配（不支持通配符）；改完文件要重启或重载插件才生效。
- 同时装了 dsh-usage 时两份账本各自统计（本卡按北京日期分桶，它按宿主本地日期分桶），数字可能略有差异。
- 内置表里 2026 年是官方原文（国办发明电〔2025〕7号），**2027 年是推算值**（法定节日按农历计算、调休按 2025/2026 口径），官方通知发布后可能有出入；改包或用 `holidays.json` 按 profile 修正均可（见上）。
- 侧栏折叠为 56px 轨时卡片隐藏（与外壳自己的底部区域一致）。

## 许可证

MIT；例外是 `lib/host/*` 与 `lib/index.js`，改编自 [`@linxin666/dsh-usage`](https://github.com/zhu1090093659/dsh-web) v0.4.4（Apache-2.0）。见 [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) 与 [`LICENSE-APACHE`](LICENSE-APACHE)。
