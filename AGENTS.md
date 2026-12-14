# Dispatch Agent 项目开发约定

## 1. 核心目录与按任务读文档路由表

| 目录 | 职责 |
|---|---|
| `code/miniprogram/` | 微信小程序源码（五标签主界面与页面）；共用业务规则位于 `code/miniprogram/core/` |
| `code/server/` | TypeScript 工作区 API、Agent 运行时（`agent/`）、`/admin` 后台（`admin/`）与 SQL 迁移（`migrations/`） |
| `tests/` | 小程序业务与页面事件模拟测试（`tests/*.test.cjs`）及服务端集成/离线测试（`tests/server/*.test.cjs`） |
| `scripts/` | 增量构建（`build.cjs` / `build-server.cjs`）、L0 静态与棘轮门禁（`check-static.cjs` / `ratchet-baseline.json`）、只读环境自检（`doctor.cjs`）、文档断链校验与 Git 钩子初始化（`setup-hooks.cjs`） |
| `docs/` | 受追踪的需求、架构、联调、部署与阶段验收文档 |

| 当前任务 | 必读文档（按需查阅，不靠记忆猜测） |
|---|---|
| 任何改动开工前 | [开发任务](docs/开发任务.md)（当前分支、验收证据、现行任务与[远端与试用基线](docs/开发任务.md#远端与试用)） |
| 确认交付范围与既有业务口径 | [MVP 实施顺序](docs/Dispatch%20Agent%20开发里程碑.md#mvp-实施顺序) · [开发 PRD](docs/PRD.md) · [S5 方案](docs/S5方案.md) |
| 查实际架构与 Agent 分层 | [技术方案](docs/技术方案.md)（含 [Agent 四层架构映射](docs/技术方案.md#9-agent-四层架构映射与控制层边界)） |
| 查对话录单、现场核对与熟客记忆 | [A1 对话录单](docs/A1对话录单.md) · [A2 送货现场对话](docs/A2送货现场对话.md) · [A3 记忆底座](docs/A3记忆底座.md) · [A3 对话接入](docs/A3对话接入记忆.md) |
| 本地联调、PG 测试、货品导入、`/admin` 与错题回放 | [S5 本地联调](docs/S5本地联调.md) · [README](README.md) |
| 单机云部署与真机试用 | [S5 试用部署](docs/S5试用部署.md) · [S5 微信试用](docs/S5微信试用.md) |
| 小程序与 `/admin` 视觉及交互规范 | [前端设计规范](docs/前端设计规范.md)（小程序与 `/admin` 唯一设计规范） |

## 2. 当前工程与构建产物边界

- **四套构建命令**：
  - `npm run build`：默认构建当前配送 MVP（`build:s6` 为兼容别名）；
  - `npm run build:s4`：构建 S4 本地模拟原型；
  - `npm run build:s5`：构建含对账与收款入口的 S5 工作区；
  - `npm run build:server`：编译服务端 TypeScript 至 `code/server-dist/`。
- **构建产物禁手改**：`code/dist/`（微信开发者工具运行目录）与 `code/server-dist/` 均为构建产物且受 `.gitignore` 排除，**严禁直接手改或提交**。
- **默认留存口径**：各小程序构建共用 `code/dist/`（默认增量构建，传 `--clean` 全清重建）；`npm run check` 会先跑 L0 静态与棘轮检查、编译双端并校验 S4 / S5 / 配送 MVP 三套清单，跑完后 `code/dist/` 必须留存配送 MVP。

## 3. 业务与架构硬红线

- **账目与幂等**：金额统一使用整数分；预览不产生正式单；确认与重复请求必须幂等一致。
- **草稿与正式单隔离**：正式单保存确认时快照，修改草稿后旧预览失效；Agent 仅可读取业务数据、修改草稿和生成预览，正式操作必须由配送员确认。
- **迁移只增不改**：已在试用库执行的 `code/server/migrations/001`～`014` 严禁修改或删除，只能通过新增迁移演进。
- **异常诚实反馈**：保存失败必须向用户如实说明，不能显示已成功；读取异常保留原数据，重置需用户明确操作。未决定的收款、账号隔离、模型或识别规则不得自行写成已确认需求。
- **小程序包体与依赖红线（7.4 / G7-A）**：纯服务端重模块（`code/server/catalog-core/catalog.ts`、`pinyin.ts`）已迁出小程序目录并由 `tsconfig.json` `rootDir` 编译期隔离，页面严禁放回、跨界或传递引入重模块，轻工具走零依赖模块（如 `core/units.ts`），防止包体暴涨与真机白屏。
- **WXSS 语法红线（6.9）**：微信小程序 WXSS 禁用通配符 `*`（由静态守卫强制校验）。
- **配价、核价与称谓红线（6.5～7.4）**：自动配价优先级严格为 `原话报价 > 显式熟客价 > 历史成交价 > 库内挂牌价`；跨层/独立单位不符、同名多款、库外新货与下架商品拦截留空，改计价单位清空旧价；配送员端界面与回执统一称谓为「订单本 / 本趟订单」。
- **`/admin` 后台安全红线（6.8）**：默认仅允许本机回环访问（仅显式配置 `DISPATCH_ADMIN_ORIGINS` 时放行 Tailscale 私密白名单）；未设 ≥16 位 `DISPATCH_ADMIN_TOKEN` 返回 `404`；正式单据严格只读、零外部 CDN、错题导出保持脱敏且不含账号/凭证/原图。

## 4. 高风险目录与禁改清单

### 高风险模块（改动须严格评审并补全量回归）

| 路径 | 风险说明 |
|---|---|
| `code/server/migrations/` | 已执行迁移 `001`～`014` 不可改删；新迁移须经隔离 PG 与 RLS 校验 |
| `code/server/catalog.ts` | 三层单位适配、跨软槽位匹配与原话核价守卫；严禁未经立项继续堆叠核价正则 |
| `code/server/agent/edit.ts` | 草稿写入、图文归属校验、冲突分流与控制层裁决核心 |
| `code/server/activation.ts` | 一次性开通码核销、停用踢会话与并发锁序 |
| `code/server/admin/quality.ts` | 错题本冻结、脱敏白名单与防泄漏导出 |
| `code/miniprogram/pages/workspace/trip-view.ts` | 取货/送货/历史共享视图层，严防误引入重模块引发三页白屏 |

### 禁改与只读清单

- `docs/项目指挥台.md`：由负责人与项目总指挥维护，保持本地未追踪；执行工位（OpenCode / Codex）对该文件只读，严禁修改、删除或纳入 Git 追踪。
- 草稿 PR #19 及分支 `codex/s5-ledger-closeout`：保留为独立账务扩展草稿，严禁触碰。
- `.gitignore` 排除依赖、构建产物、本地配置、密钥、日志及本地评测目录，对外提交前必须核查暂存文件。

### Git 与交付

- 采用 `main` 和短期功能分支（文档与初始化同样走分支与 PR），不强推 `main`；默认从干净 `main` 切分支，依赖未合并改动时从对应分支继续并在 PR 写明依赖与合并顺序。
- PR 记录实际执行的页面验收及待验证场景，并链接对应阶段验收记录；合并依照当前任务授权及阶段验收情况。
- 根目录 `AGENTS.md` 只记录项目约定，全局规则由当前生效的全局指令维护；根目录 `CLAUDE.md` 仅作兼容链接（`@AGENTS.md`）。

## 5. 测试四层分层与验收口径

### L0 / L1 开发中快测（秒级反馈）

```bash
# 新克隆或新工作树首次启用本地 Git 钩子（pre-commit / commit-msg / pre-push）
npm run setup:hooks
# 只读环境与工作树自检（Node、钩子、dist、8787 端口、隔离 PG）
npm run doctor
# L0：≤3 秒零编译静态检查（WXSS、重模块依赖、不可变迁移、棘轮基线、文档断链）
npm run check:static
# L1：增量构建 + 定向小程序单测（code/dist 已最新时可直接 npm run test:fast）
npm run build && node --test tests/<目标文件>.test.cjs
# L1：服务端离线单测（无需 PG，含 retry.test.cjs / logger.test.cjs；数据库用例需配隔离 PG）
npm run test:server:unit
```

### L2 / L3 提交前全量门禁

```bash
# L2 默认必跑（含 L0、双端增量编译、S4/S5/配送 MVP 三套清单校验、小程序全量测试，留存配送 MVP）
npm run check
# 改动服务端接口、迁移、事务、货品匹配或 Agent 链路时追加（隔离 PostgreSQL 17）
npm run test:server
npm run eval:cases
```

- 隔离 PostgreSQL 实例配置见 [S5 本地联调](docs/S5本地联调.md#5-运行集成检查)。
- 页面交互改动须从正常入口验证；自动测试覆盖金额、确认、重试、传递依赖与静态样式守卫。
- 验收汇报须分别报告 5 项结果（未执行项明示待验证）：TypeScript 编译与构建、页面事件模拟、数据库集成、微信开发者工具、真机结果。
