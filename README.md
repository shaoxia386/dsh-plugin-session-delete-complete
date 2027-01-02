# dsh-plugin-session-delete-complete

把 DeepSeek Harness（DSH）里消失的「删除会话」补回来，并且**删彻底**。

DSH 0.3.0 的会话菜单只剩「归档」，`sessionPersistence` 没有 delete，注册表「移除工作区」的文案也写着「会话记录会保留」。
这个插件补上删除，并把删除做完整：日志、投影缓存、工作区记账、归档/置顶集合一次清干净。

English summary: restore a real *delete* for DSH sessions — log directory, projection cache, workspace bookkeeping, archive/pin sets — with a pre-delete digest preview and a per-workspace batch panel. On DSH 0.4.0+ it delegates to the kernel's own `WorkspaceRegistry.deleteSession` transaction; on 0.3.x it keeps the original stop-first manual pipeline.

## 三个入口

1. **会话「…」菜单 → 删除会话**：先弹**预览**——标题、大小、消息条数、会一并删除的关联会话数量，
   下面是「最近的提问（最多 8 条，每条压成一行）」+「最后一段回复（三行截断）」。预览只为认脸，不搬正文。
2. **工作区菜单 → 清理会话…**：按工作区列出磁盘上的会话（标题、大小、创建时间、`+N 关联` 徽标），可全选/勾选，一次删一批。
3. **启动清扫**：挂载 5 秒后，把「`session-` 前缀、日志目录已不在、又不在运行」的记账从 `sessionIds`、
   `archivedSessionIds`、`pinnedSessionIds` 里摘掉（清历史遗留）。

## 它做什么

- **DSH 0.4.0+：交给内核的正式删除事务**。`WorkspaceRegistry.deleteSession(id)` 现在是官方能力：
  - 删除集按 `parentSession` 级联 `origin === 'subagent'` 与 `origin === 'side'` 的后代（普通分叉、rewind 不跟）；
  - 通过 `workspace/session-stop` 停止运行中的会话，经 `SessionPersistence.reserveDeletion(id)` 取得跨进程写锁，
    再用 `reservation.delete()` 删存储历史，最后清工作区成员、归档与置顶记账并广播 `workspace/session-deleted`；
  - 本插件负责预览、列表、批量入口，并在调用前量大小、调用后清投影缓存；不再手写删文件与私有注册表操作。
- **DSH 0.3.x 回退路径（保留）**：
  - **先停后删**：先把所有目标会话停掉（`cancel({kind:'disposed'})` → `whenIdle()` 最多等 10 s → `scope.dispose()` → 从 `agents`/`sessions` 摘除）；
    任何一个停不下来就**整体中止、一个文件都不删**；
  - **级联子代理会话**：按 `origin === 'subagent'` 的 `parentSession` 链展开后代，一起走同一套流程；
  - 删完再销账：`Workspace#detachSession` 把 id 从 `sessionIds` 里真正移掉（读实体原始记录），再清归档/置顶集合；
  - 删掉它的投影缓存 `$DSH_HOME/storages/session_projcache/sessions/<session-id>.json`；
  - 返回释放的字节数、级联数、停止数，删完给一条 toast。

## 它不做什么

- **级联语义跟内核走**：0.3.x 回退路径不删侧对话（`origin === 'side'`）；**0.4.0+ 交给官方 `deleteSession`，官方删除集包含侧对话**，
  预览与确认框会按当前内核标明「关联会话」数量；
- 不碰 prompt、凭据、设置、`AGENTS.md`、`skills/`、`profiles/`、其它插件自己的数据；
- 0.3.x 回退路径要求目录必须落在 `$DSH_HOME/sessions` 下且是该会话自己的目录，否则拒绝；0.4.0+ 由持久化后端与 `reserveDeletion` 校验；
- 不做回收站。删掉就是永久删除（本机无卷影副本）；
- 不删派生搜索索引：`dsh-session-query-sqlite` 的库路径是**显式配置项**，没有可安全推断的默认位置，宁可不碰。

## 装 / 卸

```powershell
# 从 GitHub 装（固定提交更稳）
dsh plugin --profile desktop add "git+https://github.com/shaoxia386/dsh-plugin-session-delete-complete.git#<commit>"

# 本地开发
dsh plugin --profile desktop add link:<本目录绝对路径>

# 卸载
dsh plugin --profile desktop remove dsh-plugin-session-delete-complete
```

> npm 上最新仍是 1.0.1（最后一次 npm 发布）；**1.0.2 起只在 GitHub / 插件市场索引分发**，市场按 `index.json` 里钉住的 git commit 安装，不依赖 npm。
> registry 上的 `0.0.0-stage` 是 npm 首次发布时留下的占位版本，不是 latest，正常安装不会选中它。

## 内核兼容

- **1.2.0 修「当前会话删不掉」**：DSH 0.4 的 `workspace/session-stop` 监听只取消回合，仍存活的 Agent 会一直握着会话写句柄，原生 `deleteSession` 因此报 `session "…" is already owned by an active write handle`（删当前打开的会话必中）。现在遇到该错误时先走旧路径停会话（`cancel({kind:'disposed'})` → `whenIdle()` → `scope.dispose()` → 摘出 `agents`/`sessions` 注册表，`session/disposed` 会让持久化后端关闭写句柄），再重试内核原生事务（最多 8 秒，40→250 ms 退避）。当前打开的会话也能删；删的是当前会话时，客户端通过 `dsh.sessions.current` 认出并调用 `uiWorkspace.startSession()` 切到新会话。`delete-service.test.mjs` 57 PASS（新增 5 条：首次占用→释放→重试成功；停不下来则中止且不删文件）。
- **1.1.1 配色修复**：删除预览弹窗、批量清理面板与操作提示固定为白底深色字（`#fff` / `#1f2328`，次要文字 `#57606a`），不再引用 DSH 主题变量，深色主题下也能看清。
- **1.1.0 是 DSH 0.4.0 对齐版**：`engines.dsh` 改为 `^0.3.0-rc.1 || ^0.4.0-rc.1`。
  - DSH 0.4.0+ 检测到 `workspaceRegistry.deleteSession` 后走内核原生删除事务；列表改用 `workspace.defaultEnvironmentId` + `registry.environments.mainDirectory` 取目录、按工作区成员关系分组（0.4 的 `Workspace.path` 已移除，分组不再依赖会话 cwd）。
  - DSH 0.3.x 自动走原回退路径，行为与 1.0.2 相同。
- 自检：`delete-service.test.mjs` 覆盖 0.3 回退路径与 0.4 原生路径（含侧对话级联、receipt、目录/分组），`preview`、`ledger-prune`、`paths` 测试全通过。
- **0.4 真实运行时验证状态**：1.2.0 的「被占用的写句柄 → 释放 → 重试」路径按 0.4.0-rc.2 源码对齐并用桩上下文单测；本轮没在已启动的客户端里点测（改 `lib/index.js` 这类代码要重启客户端才加载）。
- 1.0.2 的 rc.5 验证记录：已装进隔离的 rc.5 web profile 并启动通过；宿主 RPC `sessionDelete/listSessions` 返回 `ok: true`，`preview` 进入业务层；四个单元测试文件通过。

## 插件市场索引

本仓库根目录的 `index.json` 就是市场索引（格式 1）。在 DSH 的插件市场里加入索引源：

```
git+https://github.com/shaoxia386/dsh-plugin-session-delete-complete.git
```

市场读默认分支根目录的 `index.json`，按其中钉住的 commit 安装。

## 与 `dsh-plugin-session-cleaner` 的取舍

读过它的源码（MIT）后照搬三点：**先停后删、停不住就整体中止、删完再销账**。
0.3.x 回退路径里，它的级联只按 `parentSession` 走（含侧对话），本插件只级联 `subagent`；**0.4.0+ 改用官方 `deleteSession` 后，两者级联范围一致（subagent + side）**。它拒绝删除当前打开的会话，而本插件的用途恰好是删掉刚用完的那个（0.4 原生路径由内核的 `workspace/session-stop` 负责先停）。

## 离线补刀（可选）

启动清扫只管注册表。若想在 DSH 关闭时把「无日志目录」的记账一次性清干净：

```powershell
node prune-ledger.mjs            # 只打印计划
node prune-ledger.mjs --apply    # 退出 DSH 后执行，带 .bak-xj-ledgerprune 备份
```

DSH 运行中会拒绝执行（内存注册表会把写入覆盖掉）。

## 已知边界

- 侧栏那一行不一定立刻消失：归档中的会话删除时 `unarchiveSession` 会触发注册表变更，行会自己消失；
  未归档的会话删完若还挂着，按一次 F5。
- 预览与列表仍按 JSONL 日志读取（0.3.x / 0.4 默认 desktop 后端）。0.4 原生删除本身交给 `sessionPersistence.reserveDeletion`，支持哪些后端由 `capabilities().delete` 决定；非 JSONL 后端没有 `location` 时，预览/大小统计可能退回按 `header.cwd` 推导。
- 启动清扫假定会话日志就在本机；若启用「执行主机（exec-host）」把会话放在远端，这项需要关掉。

## 自检

```powershell
node _test/paths.test.mjs           # 路径编码 vs 真实 sessions 目录
node _test/delete-service.test.mjs  # 删除/级联/中止/消账/清扫
node _test/preview.test.mjs         # 多帧 zstd、digest、列表、批量删
node _test/ledger-prune.test.mjs    # 离线记账清理（纯函数 + CLI）
node _test/real-data.mjs            # 跑真实 $DSH_HOME 的只读校验
```

## License

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE) — MIT 风格条款，但排除 Anthropic, PBC 及其关联方。这是 source-available 协议，不是 OSI 批准的开源协议；完整条款见 [LICENSE](LICENSE)。
