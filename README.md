# Capital Harness

一个支持离线研究、公开行情回放和多币种持续模拟的现货实验。每个实例有 100 虚拟 USDT，交易、推理、实验和日常运行共用这笔本金。当可支配资金付不起最低诊断任务，而且没有待结事项或可回收资产时，实例永久终止。

**真实支出上限为 0。** 程序不连接交易账户，不要求交易密钥，不支持充值、提现或实盘。只有显式启动 paper 才使用公开行情，持续轮询需要 --watch。常规回放的 Pi 复盘使用内置模拟供应商。自主研究默认使用进化搜索，也可显式选择本机模型。用它可以检查经济账和调度逻辑，不能据此判断真实模型能否盈利。

## v0.3 长期组合模拟

安装依赖后可运行下列 100 天回放。paper 不带 --dir 时只读 Binance 公共现货行情。默认 BTC 和 ETH 共用一笔 100 虚拟 USDT，支持从 BTC、ETH、SOL、BNB 中选择 2–4 项。

```sh
npm run paper -- runs/adaptive.sqlite --start 2024-01-01 --days 100
npm run paper -- runs/control.sqlite --start 2024-01-01 --days 100 --baseline
npm run contrast -- runs/adaptive.sqlite runs/control.sqlite
```

[长期运行、权限边界与配对结果](docs/portfolio.md) · [systemd 服务模板](deploy/capital-paper.service)

单独运行 `npm run paper -- runs/live.sqlite --days 365 --symbols BTC,ETH --watch` 可从当日 UTC 零点开始在前台轮询。到期或终止后不会自动创建后继实例。研究器通过受限因子程序改进模拟入场过滤器，在后续行情上先验证，再参与模拟决策。它不使用外部大模型。两段公开行情配对回放均未证明自主研究能提高扣费后收益。

## v0.2 自主研究与策略进化

安装依赖后运行以下命令。默认示例有 1,100 个合成行情日，研究本身占一个虚拟预算日。

```sh
npm run evolve -- --rounds 12 --out runs/search
node src/cli.ts verify runs/search/research.sqlite
```

每轮先写入假设和候选策略，再由独立 Python 解释器回测。研究器能探索趋势、突破和均值回归，组合入场条件，根据手续费敏感度及回撤修改参数。上一轮的失败也会影响下一次研究方向。结果见 `evolution.json`，其中 `trials` 记录各代规则、父版本、分窗成绩和压力测试，`confirmation.failed` 列出否决原因。搜索得分仅用于排序，不能当成账户收益。

也可以使用自己的 4 小时行情，并让**本机已安装的 Ollama 模型**代替默认搜索器提出假设。将下例模型名换成本机标签。执行前请确认 Ollama 已禁用云端推理，且模型支持结构化 JSON。程序不会下载权重或启动服务。

```sh
npm run evolve -- history.csv --rounds 8 --ollama qwen3:8b --out runs/local-study
```

- 默认无网络。仅 `evolve --ollama` 向 127.0.0.1 的 11434 端口请求生成，传入市场摘要、最佳和最近三次候选的反馈、余额和续航。服务必须由操作者信任。用返回用量和模拟价表扣费，不能据此推断本地电费或真实推理成本。
- 回测要至少 33 个完整日历月，包括 12 个月预热、至少四个季度用于搜索、一个季度只做一次胜者确认和最后 6 个月留出。数据不足就返回 `INSUFFICIENT_DATA`。不同实例可重复使用同一数据，请勿将反复查看过的样本称为独立验证。
- 模型可以返回 WAIT，拒绝非法或重复策略。模型超时保留费用预留并停止本轮，检查报告的 pending 和本地日志后通过 settle 核账。每次搜索最多 24 轮，每个研究步骤 0.001 虚拟 USDT，推理另行预留并据用量结算。
- 长期回放中的 D/E/F 在历史满足条件后的合格复盘时段，逐次运行默认进化搜索。短回放仍保留 v0.1 的固定假设管线。独立 evolve 命令只做研究，不会把候选导入交易组。
- 进化范围限于策略和研究选择，模型不能改动系统代码、训练权重、授权、资金或风控。通过筛选的候选至多登记为 SHADOW_ONLY，不自动执行或替换基线。

## 从一次实验开始

需要 Linux、Node.js 24+、npm、Python 3.10+ 和系统库 `libseccomp.so.2`（Debian/Ubuntu 的 `libseccomp2`）。Python 计算只使用标准库。安装 npm 包需要访问注册表，demo、默认 evolve 和使用本地文件的实验可离线进行。无需配置环境变量。

```sh
npm ci --ignore-scripts
npm run check
npm test
npm run demo -- --out runs/example
```

打开 `runs/example/report.html`。选择 E 组查看其三账户，点击图例叠加 D 或 C 组，再在「每日账本」筛选有推理或风控记录的日期。表格行可以展开原始事件，导出按钮下载当前分组和筛选条件下的 CSV。报告内嵌数据和脚本，无需服务器。

![90 天合成行情的离线报告](docs/report.png)

默认运行 90 个虚拟 UTC 日，使用种子 42 的**合成行情**。每次实验使用全新的实例 ID 和输出目录。重复运行可省略 `--out` 自动生成目录。程序拒绝覆盖既有清单、账本及报告。

### 实验组和主要比较

| 组 | 交易规则 | 研究调度 |
| --- | --- | --- |
| A | 仅持 USDT | 无 |
| B | 起始目标 20% BTC，受风控约束 | 无 |
| C | 20/60 均线 | 无 |
| D | 同 C | 每日复盘，隐藏显式续航、档位及相关额度 |
| E | 同 C | 可见续航，信号变化、成交、回撤状态变化或每周检查时复盘，其余直接等待 |
| F | 同 C | 可见续航，按 D 的频率复盘 |

每组使用独立数据库。所有组都支付已发生的固定费，默认每天 0.01 USDT。D、E、F 使用相同的工具和费率，预算或数据不足时均可跳过任务。研究结果不会替换交易规则。先看 E−D 和最大回撤，再看 E−C 判断额外研究费用是否值得。E−F 和 F−D 分别帮助检查节流和显示信息的影响。D 仍能看到余额。

### 常用命令

下列 `node src/cli.ts` 也可写成 `npm run harness --`。所有账本路径均由操作者提供，程序不自动启动下一代。

```sh
# 加速生命周期，包含固定损益、调用超时、重复账单和死亡
node src/cli.ts lifecycle --out runs/life
node src/cli.ts verify runs/life/lifecycle.sqlite

# 同一市场输入重放，或改用本地 CSV
node src/cli.ts replay runs/example/market.parquet --out runs/replay
node src/cli.ts replay examples/day-01.csv --out runs/csv

# 单项压力、限仓消融、全套压力矩阵
npm run demo -- --days 90 --seed 42 --scenario jump --fixed 0.01
npm run demo -- --ablation
node src/cli.ts matrix --days 24 --out runs/stress

# 用至少 30 个日历月的本地行情做候选研究
node src/cli.ts study runs/example/market.parquet
```

- `lifecycle` 只用固定账单。为了在 10 天内触发耗尽，测试固定费提高到 9.4977/日，净交易收益合计 5，每日实扣推理费 0.002。期末应为 `DEAD`，C = 0.003，R = 10。普通实验不使用这个费率。
- `matrix` 分别执行 `mixed`、`bull`、`bear`、`flat`、`jump`、`missing`、`fees`、`blocked`，再在 mixed 环境固定限仓上限为 40% 进行消融。各子目录保留完整报告。汇总死亡比例只描述这 8 条路径，不能解释为市场死亡概率。
- `study` 是独立研究评估器。上面的 90 天示例会如实返回 `INSUFFICIENT_DATA`。它与 Pi 提交的研究共用滚动算法，独立调用不会向任何运行实例写账。
- 只有传入相同价格、规则、费率、调度、种子和截止日的实验才应比较。实例 ID、签名、事件哈希按实例不同。不要把合成结果解释成历史或前瞻收益。

## 用自己的行情

输入为单一 BTC/USDT 的 4 小时**已收盘**序列，UTC 时间从 00:00 开始，每天恰好六行，升序且无重复。支持普通逗号分隔的 UTF-8 CSV（无需引号），或相同列名、十进制字符串列的 Parquet。

```csv
utc,close,bid,ask,volume
2024-01-01T00:00:00Z,40000,39988,40012,0.05
```

`close` 为估值价，`bid`、`ask` 为当时可成交报价，`volume` 为该报价可成交的 BTC 上限。无报价时保留估值价并将买卖价和量都置 0，禁止补造成交。缺整根 K 线会拒绝导入。只提供 `utc,close` 或 `utc,close,volume` 时，估算双侧各 3 个基点价差并向外取整，缺省量为 1 BTC。完整文件见 [第一天](examples/day-01.csv) 和 [含断档的第二天](examples/day-02.csv)。建议同时运行双倍费用和缺价压力情景。

### 手动逐日模拟

```sh
node src/cli.ts forward runs/manual.sqlite examples/day-01.csv --days 90
node src/cli.ts forward runs/manual.sqlite examples/day-02.csv
node src/cli.ts status runs/manual.sqlite
node src/cli.ts stop runs/manual.sqlite
node src/cli.ts verify runs/manual.sqlite
```

`forward` 每次只提交 E 组下一完整 UTC 日，输出当日日报 JSON，不轮询行情。首次创建时冻结参数。后续从 SQLite 恢复历史收盘价，拒绝错序、重复日期和策略或模型版本变化。中途崩溃导致非完整日时停止自动推进，需要核账。程序不会整天重发订单。

`stop` 是人工终止。仅在操作者完成回撤复核后使用 `review-risk BOOK`，它重设风控参考峰值但保留历史最大回撤。超时未决用 `settle BOOK CALL_ID AMOUNT` 记录已确认账单。终态后可以用 `refund BOOK RECEIPT AMOUNT` 记录唯一退款，用 `resolve BOOK ORDER_ID QTY PRICE` 确认原 UNKNOWN 单最终成交量和价格（0 0 表示撤销）。这些操作只处理模拟账目，无法重启实例。导出的报告是当时快照，迟到事项以最新 `status` 为准。

## 产物和审计

| 文件 | 用途 |
| --- | --- |
| `manifest.json`，`market.parquet` | 运行前冻结的配置、代码与数据哈希、种子、费表、提示词和行情 |
| `A.sqlite` … `F.sqlite` | SQLite WAL 主库，含哈希链事件、逐事件快照、复式分录、预留、账单、订单、成交、研究记录 |
| `*.sqlite.registry.sqlite` | 独立终态登记、交接报告和只追加的迟到事项 |
| `daily.jsonl`，`report.json`，`report.html` | 六组逐日明细、指标与离线交互报告 |
| `*-terminal.json` | 截止时的资产、未决事项、策略和配置标识、最后事件哈希和交接状态 |

`verify` 逐事件校验链、快照变化与分录，重算成交库存、费用及成本基础，核对未结订单、预留和账单合计。关闭连接后备份数据库。恢复旧主库时必须保留**最新**的独立登记库。登记缺失或不匹配时拒绝打开，旧主库遇到已登记终态会隔离并只显示终态。两份数据库同时倒退、文件系统管理员篡改或跨库掉电不属于单机机制的保证范围。

详见 [实现说明和验收索引](docs/design.md)。浏览器回归测试可选，需要 Python Playwright 和 `/usr/bin/chromium`，使用 `python3 tests/report_smoke.py runs/example/report.html`。
