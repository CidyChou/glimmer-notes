# Agent API（单条增删改查 + CLI）

给助手（Pike）和脚本用的数据入口。和 App 的 `/api/sync` 读写同一份按空间隔离的数据：这里写入的内容，App 下一次同步就能看到；App 里改的，这里也能读到。

## 数据模型（schema v4）

在原有 Idea 字段上新增，旧数据读取时自动补默认值，无需手动迁移：

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `kind` | `'idea' \| 'todo'` | `idea` | 灵感或待办 |
| `status` | `'todo' \| 'doing' \| 'done'` | `todo` | 仅对待办有意义 |
| `dueAt` | `number \| null` | `null` | 截止时间（毫秒时间戳） |
| `completedAt` | `number \| null` | `null` | 完成时间；status 变为 `done` 时自动设置，离开 `done` 时清空 |
| `createdBy` / `updatedBy` | `'user' \| 'agent'` | `user` | 谁创建 / 最后修改 |

- 存储文件 `schemaVersion` 升到 4。旧版后端读不了 v4 文件（会报 `unsupported store schema`），回滚后端前请先恢复数据备份。
- 旧版 App 同步时不会带新字段。服务端合并时，如果胜出的记录没有这些字段，会保留另一份记录里的 `kind/status/dueAt/completedAt/createdBy`，避免旧 App 把待办改回灵感。
- 在 App 里编辑过的记录，`updatedBy` 会被标成 `user`。

## 认证

所有 `/api/*`（除 `/api/auth/login`）都需要 `Authorization: Bearer <token>`，二选一：

1. **会话 token**：`POST /api/auth/login`，body `{ "key": "<空间密钥>" }`，与 App 相同。写入默认记为 `user`；带请求头 `X-Glimmer-Actor: agent` 可记为 `agent`。
2. **Agent token**（推荐给助手）：绑定一个空间，不过期，可吊销，只存 SHA-256 哈希（`$DATA_DIR/agent-tokens.json`，权限 0600）。写入一律记为 `agent`。只能访问下面的 REST 接口，**不能**调用 `/api/sync`（返回 403）。

管理 agent token（在后端所在机器上，空间密钥只从环境变量读，不进命令行参数）：

```bash
export DATA_DIR=/var/lib/glimmer-notes
GLIMMER_SPACE_KEY='<空间密钥>' node backend/scripts/agent-token.mjs create --label pike   # 明文 token 只显示一次
node backend/scripts/agent-token.mjs list
node backend/scripts/agent-token.mjs revoke <token-id>
```

新建、吊销无需重启后端（文件变化后自动重新加载）。

## 接口

错误统一为 `{ "error": "<code>", "message": "..." }`，常见：400 `invalid_payload` / `unknown_project` / `unknown_tag`，401 `unauthorized`，403 `forbidden`，404 `not_found`，409 `id_exists` / `name_exists`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/ideas` | 列表。过滤：`projectId`、`kind`、`status`、`priority`、`tagId`、`q`（文本包含，不区分大小写）、`includeArchived=true`、`dueBefore`（毫秒或日期）、`limit`（默认 500，最大 2000）。返回 `{ ideas, total }` |
| POST | `/api/ideas` | 新建，201。必填 `text`；可选 `projectId`（默认项目 `project-default`）、`kind`、`priority`、`status`、`dueAt`、`tagIds`、`pinned`、`id`（自带 id 便于重试，重复返回 409） |
| GET | `/api/ideas/:id` | 单条 |
| PATCH | `/api/ideas/:id` | 部分更新：`text`、`projectId`、`tagIds`、`pinned`、`priority`、`kind`、`status`、`dueAt`（`null` 清空）、`archived`（布尔） |
| DELETE | `/api/ideas/:id` | 删除并写墓碑，App 同步后也会删掉 |
| GET | `/api/projects` | 项目列表（一定包含默认项目） |
| POST | `/api/projects` | 新建 `{ name (≤16 字), colorSlot? }`，重名 409 |
| PATCH | `/api/projects/:id` | 改 `name` / `colorSlot`（默认项目不可改） |
| GET | `/api/tags` | 标签列表（只读，标签仍在 App 里管理） |

`dueAt` / `dueBefore` 接受毫秒时间戳或 ISO 日期字符串。每次写入都会把 `updatedAt` 至少推进 1 毫秒，并走与 `/api/sync` 相同的合并逻辑，所以不会被旧副本覆盖。跨域允许的方法包含 `PATCH`、`DELETE`，允许的请求头包含 `X-Glimmer-Actor`。

## CLI

零依赖，Node 18+：`backend/scripts/ideas-cli.mjs`。

```bash
export GLIMMER_API_BASE=https://api.cidychou.com
export GLIMMER_TOKEN=gna_...            # agent token；或改用 GLIMMER_SPACE_KEY 登录

node backend/scripts/ideas-cli.mjs projects add "Poke TD"
node backend/scripts/ideas-cli.mjs add "冰史莱姆：打死后有概率冰住塔" --project "Poke TD" --kind todo --priority important --due 2026-12-31
node backend/scripts/ideas-cli.mjs list --project "Poke TD" --kind todo --status todo
node backend/scripts/ideas-cli.mjs get <id前缀>
node backend/scripts/ideas-cli.mjs update <id> --priority urgent --due tomorrow --pin
node backend/scripts/ideas-cli.mjs done <id>
node backend/scripts/ideas-cli.mjs archive <id> [--undo]
node backend/scripts/ideas-cli.mjs delete <id> --yes
node backend/scripts/ideas-cli.mjs list --json     # 任何命令都可加 --json
```

- `--project` 接受项目 id 或名称（不区分大小写）。
- `<id>` 可以是唯一前缀。
- `--due`：`YYYY-MM-DD`（当天 23:59:59，本机时区）、ISO 时间、`today`、`tomorrow`、`+3d`、`none`（清空）。
- `done` / `doing` / `reopen` 会把灵感自动升为待办。
- 所有写入记为 `createdBy` / `updatedBy = agent`。退出码：0 成功，1 出错（信息写到 stderr）。

## 部署清单（尚未部署）

1. 备份 `DATA_DIR`（默认 `/var/lib/glimmer-notes`），因为存储文件会升级到 schema v4。
2. 更新 `/srv/glimmer-notes/backend` 的代码，重启 `glimmer-notes.service`。不需要新的环境变量；agent token 文件放在 `DATA_DIR` 下，服务进程需要有读权限。
3. Nginx 的 API 域名下，在原有 `/api/auth/login`、`/api/auth/session`、`/api/sync` 之外，再转发 `/api/ideas`、`/api/projects`、`/api/tags` 到后端（`PATCH` / `DELETE` 方法不要被限制）。
4. 用 `agent-token.mjs create` 生成 token，放到助手的运行环境里作为 `GLIMMER_TOKEN`，并设置 `GLIMMER_API_BASE`。
5. 已发布的 App 不用立刻更新：旧版会忽略新字段，服务端会替它保住这些字段。要看到 `kind` / `status` 等字段，需要后续的 UI 版本。

## 测试

```bash
npm run test:backend      # 含 backend/test/agent-api.test.mjs（接口、迁移、agent token、CLI）
npm run test:idea-fields  # 前端字段归一化
npm run typecheck
```
