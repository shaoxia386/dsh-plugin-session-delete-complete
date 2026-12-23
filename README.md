# dsh-plugin-session-delete-complete

把 DeepSeek Harness（DSH）里消失的「删除会话」补回来，并且**删彻底**。

DSH 0.3.0 的会话菜单只剩「归档」，`sessionPersistence` 没有 delete，注册表「移除工作区」的文案也写着「会话记录会保留」。
这个插件补上删除，并把删除做完整：日志、投影缓存、工作区记账、归档/置顶集合一次清干净。

English summary: restore a real *delete* for DSH sessions — log directory, projection cache, workspace bookkeeping, archive/pin sets — with a pre-delete digest preview, a per-workspace batch panel, and a subagent cascade that never touches side conversations or plain forks.

## 三个入口

1. **会话「…」菜单 → 删除会话**：先弹**预览**——标题、大小、消息条数、会一并删除的子代理数量，
   下面是「最近的提问（最多 8 条，每条压成一行）」+「最后一段回复（三行截断）」。预览只为认脸，不搬正文。
2. **工作区菜单 → 清理会话…**：按工作区列出磁盘上的会话（标题、大小、创建时间、`+N 子` 徽标），可全选/勾选，一次删一批。
3. **启动清扫**：挂载 5 秒后，把「`session-` 前缀、日志目录已不在、又不在运行」的记账从 `sessionIds`、
   `archivedSessionIds`、`pinnedSessionIds` 里摘掉（清历史遗留）。

## 它做什么

- **先停后删**：先把所有目标会话停掉（`cancel({kind:'disposed'})` → `whenIdle()` 最多等 10 s → `scope.dispose()` → 从 `agents`/`sessions` 摘除）；
  任何一个停不下来就**整体中止、一个文件都不删**；
- **级联子代理会话**：按 `origin === 'subagent'` 的 `parentSession` 链展开后代，一起走同一套流程；
  **侧对话（`origin: 'side'`）与普通分叉不受影响**——一个是独立对话，一个根本不写 `parentSession`；
- 删完再销账：`Workspace#detachSession` 把 id 从 `sessionIds` 里真正移掉（读实体原始记录），再清归档/置顶集合；
- 删掉它的投影缓存 `$DSH_HOME/storages/session_projcache/sessions/<session-id>.json`；
- 返回释放的字节数、级联数、停止数，删完给一条 toast。

## 它不做什么

- **不删侧对话**：`origin === 'side'` 是从某句话分出去的独立对话，删主会话不该带走它；
- 不碰 prompt、凭据、设置、`AGENTS.md`、`skills/`、`profiles/`、其它插件自己的数据；
- 目录必须落在 `$DSH_HOME/sessions` 下，且必须是该会话自己的目录，否则拒绝；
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

- **1.0.2 是兼容性发布，运行时代码没有改动。**
- `0.3.0-rc.5`：已装进隔离的 rc.5 web profile 并启动通过；宿主 RPC `sessionDelete/listSessions` 返回 `ok: true`，`preview` 进入业务层（不存在的会话返回「找不到这个会话的记录」）。四个单元测试文件也全部通过。
- 与 rc.4 逐包对照：本插件用到的 Host / Client 接口包（`dsh-agent`、`dsh-session-store`、`dsh-workspace`、`dsh-session-persistence-jsonl`、`dsh-session-projection-cache`、`dsh-typert-registry`、`dsh-api-gateway`、`dsh-client-ui-context-menu`、`dsh-client-ui-primitives` 等）源码与 rc.4 相同，只有版本号或构建号变化；rc.5 的改动不在这些接口上。
- `engines.dsh` 仍是 `^0.3.0-rc.1`，它已经接受 rc.1–rc.5 与 0.3.x 正式版；0.4.0-alpha.1 未验证、不在范围内。
- 未完成的部分：rc.5 **桌面端**里的真实菜单点击与删除实测还没做（隔离验证跑的是 web profile）；等 rc.5 装进桌面后补一次 GUI 实点。

## 插件市场索引

本仓库根目录的 `index.json` 就是市场索引（格式 1）。在 DSH 的插件市场里加入索引源：

```
git+https://github.com/shaoxia386/dsh-plugin-session-delete-complete.git
```

市场读默认分支根目录的 `index.json`，按其中钉住的 commit 安装。

## 与 `dsh-plugin-session-cleaner` 的取舍

读过它的源码（MIT）后照搬三点：**先停后删、停不住就整体中止、删完再销账**。
两处刻意不同：它的级联只按 `parentSession` 走，会把侧对话一并删掉；它拒绝删除当前打开的会话，而本插件的用途恰好是删掉刚用完的那个。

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
- 只支持 JSONL 持久化后端（0.3.0 desktop 默认）。别的后端没有 `location`，路径推导会走 `header.cwd`。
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
