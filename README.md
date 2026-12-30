# dsh-shyr-workbench（散户YR工作台）· v1.5.58

> DeepSeek Harness 插件：按「散户乙」思路做 A 股研究——全市场扫描、池子打分、可买Top40、选股篮、执行计划（三档）、持仓跟踪与风险提醒。
> **研究工具，不构成投资建议。数据来自公开来源，可能延迟或有误。**

## 安装

### 方式 A：npm（推荐，发布后）

在 DSH 仓库目录或任意 profile：

```bash
# 在 DSH profile 的 node_modules 里安装
npm install dsh-shyr-workbench@1.5.58
# 或 pnpm
pnpm add dsh-shyr-workbench@1.5.58
```

然后在 DSH 的「插件管理器」里启用 `dsh-shyr-workbench`（或 `pnpm dsh plugin --profile <profile> add dsh-shyr-workbench`）。

### 方式 B：本地 tgz

```bash
pnpm dsh plugin --profile web add D:\path\dsh-shyr-workbench-1.5.58.tgz
```

或在 DSH 插件管理器里安装 `file:D:/path/dsh-shyr-workbench-1.5.58.tgz`。

安装后**刷新页面**（Ctrl+R），左侧插件栏会出现红金 YR 图标，点击打开 **YR工作台**。

## 功能（v1.5.58）

| 页签 | 能力 |
|---|---|
| **池子** | 全部池 / 研究池 / 现金牛 / 扫描池；搜索、细分/地区筛选、排序；表头全选入篮；研究池/现金牛可移除（红色 ✕） |
| **个股** | 12 项指标 + 四条件灯 + 触发价 + 口径说明 + 异常提示（TTM 与年报差异、亏损、PB 分位缺失） |
| **可买Top40** | A 研究池 10 + B 现金牛 10 + D 龙头 10 + E 进取 10；档位列（一档/二档/重仓/等待−X%）；勾选入篮；导出 Excel |
| **行动单** | 每月 E 策略行动：买/卖/换马/无操作；数据/E/现金/持有的硬检查；模拟盘归因；记录本月模拟收盘 |
| **执行** | 计划列表 + 三档价 + 状态；E 下单硬闸门；按档买入（自动记入跟踪）；PDCA 日志 |
| **跟踪** | 持仓、成本、盈亏、仓位、交易记录；组合净值曲线（股票市值+现金）+ 4 个参考指数；表单式回执 |
| **风险** | 组合风险预算（回撤/现金/仓位/单票）；到价/超仓/风险提示；不自动弹窗 |
| **选股篮** | 跨池勾选、来源分组、全选/取消、移除、导出 Excel、加入执行 |

工具与命令（给模型用）：`shyr_pool` `shyr_stock` `shyr_analyze` `shyr_add` `shyr_selected` `shyr_plan` `shyr_report` `shyr_selftest` `shyr_final` `shyr_fill` `shyr_slowscan` ；命令：`/shyr-rescan` `/shyr-slowscan` `/shyr-package` `/shyr-report` `/shyr-analyze` `/shyr-add` `/shyr-remove` `/shyr-params` `/shyr-rescore` `/shyr-trades` `/shyr-trade-delete` `/shyr-plan*` `/shyr-pdca*` `/shyr-export*` `/shyr-open` `/shyr-select-*`。

## 数据

- 默认目录：`~/.dsh/shyr-workbench`（可用 `DSH_SHYR_DIR` 覆盖）
- 首次使用会用内置 `data/pool.csv`、`data/pool-cashcow.csv`、`data/watchlist.json` 播种（示例数据，可自行替换）
- 数据来源：新浪（全市场行情）、腾讯（批量报价）、东财（财务/分红/负债/地区）、通达信本地日线（PB 分位）、TDX 行业
- **慢扫全市场**：新浪 100 条/页、3 秒/页、约 6–7 分钟、5,581 只（实测页级 100%）
- 数据体检：覆盖率、缓存文件日期、异常标红

## 关键规则

- 五维打分（生存/生意/回报/估值/成长）100 分；分层：可买 / 观察 / 剔除
- 三条线：**现金牛线**（股息≥2%）/ **研究股线**（股息<2%）/ **出池线**（全池兜底）
- 建仓档位：比值 = PB ÷ 股息率；**比值 ≤1.0 一档、≤0.7 二档、≤0.3 重仓**
- 口径：ROE 最新用年报、TTM 仅展示；PB 用最新季 BPS；股息用最近年度；ROE 5y 用年报均值

## GitHub 仓库

- 仓库：https://github.com/Ally314/dsh-shyr-workbench
- Issues：https://github.com/Ally314/dsh-shyr-workbench/issues
- 标签发布：1.5.58 后由 GitHub Actions 触发 npm 发布（需要仓库 Secret NPM_TOKEN）

## 开发

```bash
node --check lib/index.js
node --check lib/client.js
node --check lib/m1.js
```

版本号在 `package.json`；改动记录见 `CHANGELOG.md`。

## 发布与维护

- 推送分支 / 打 tag * 会自动跑 GitHub Actions（语法检查 + 打包）
- npm 发布默认关闭；要启用 tag 自动发布，在仓库 Variables 设置 `NPM_PUBLISH=true`，并在 Secrets 配置 `NPM_TOKEN`
- 版本规则见 CHANGELOG.md：破坏性改动升 major，新功能升 minor，修复升 patch

## 许可证

MIT
