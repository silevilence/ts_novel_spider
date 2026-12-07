# 精翻任务外部执行

在精翻工作区新建任务，选择「外部执行」和一本已下载正文的书。创建后点「生成任务令牌」，复制到外部工具的私有配置。每个令牌只对应一个任务。更换令牌会立即使旧令牌失效。

## 在客户端读取本说明

| 入口 | 读取方式 |
| --- | --- |
| HTTP 接口 | `GET /api/refined-translations/guide` 返回 Markdown |
| 精翻工具与 MCP 工具 | 调用 `read_external_guide`，参数为 `{}` |
| MCP 资源 | 用 `resources/list` 查找「精翻外部执行接入说明」，再用 `resources/read` 读取 `refined://docs/external-execution` |
| 管理网页 | 在外部任务的「外部工具接入」面板打开「接入说明」 |

阅读说明无需任务令牌。取得令牌后，用 `list_tasks` 确认任务名、语言对和任务 ID，再开始读取材料。

## 连接方式

外部 HTTP 监听器使用与网页相同的任务数据库。启动后端前设置环境变量，例如在 PowerShell 中运行：

```powershell
$env:REFINED_EXTERNAL_PORT = '3001'
npm start
```

外部端口默认绑定到 127.0.0.1。跨机器部署时可用 REFINED_EXTERNAL_HOST 指定监听地址，并通过 HTTPS 反向代理提供外部端口。管理网页及其 API 属于受信任网络，外部调用者只应能连到外部端口。外部端口上的任务数据和写入操作均需有效令牌。

在支持 stdio 的 MCP 客户端中添加以下配置，将路径改为本机构建产物的绝对路径，令牌填入客户端的私有环境变量配置：

```json
{
  "mcpServers": {
    "refined-translation": {
      "command": "node",
      "args": ["/absolute/path/to/ts_novel_spider/dist/server/refined-external-mcp.js"],
      "env": {
        "REFINED_EXTERNAL_URL": "http://127.0.0.1:3001",
        "REFINED_TASK_TOKEN": "<任务令牌>"
      }
    }
  }
}
```

首次从源码运行时执行 `npm run build`。MCP 客户端通过 `tools/list` 能读取各工具的参数定义。模型、费用与执行顺序由调用端决定。

启动外部 HTTP 监听器后，在同一台机器的 PowerShell 中可先读取说明，再使用已存入环境变量的令牌列出任务：

```powershell
$base = 'http://127.0.0.1:3001/api/refined-translations'
(Invoke-WebRequest "$base/guide").Content
Invoke-RestMethod "$base/tasks" -Headers @{ Authorization = "Bearer $env:REFINED_TASK_TOKEN" }
```

新增已存在的源术语会返回 409，可用 `list_terms` 取得它的 ID 和版本，再调用 `edit_term`。

收到 401 时，检查令牌是否已更换、任务是否已移入回收站。收到 403 时，使用任务列表返回的 ID。连接失败时，检查服务端是否设置了外部端口，以及客户端配置的地址是否可达。

## HTTP 与 MCP 操作

HTTP 前缀为 `/api/refined-translations/tasks`，每个请求使用 `Authorization: Bearer <任务令牌>`。表中的 `:id` 是任务 ID。

| HTTP 方法与相对路径 | MCP 工具 | 用途 |
| --- | --- | --- |
| GET / | list_tasks | 可用任务、语言对和段落进度，可用 executionMode 筛选 |
| GET /:id/materials | read_materials | 读取作品、卷、章节和段落，可传 chapterId、pendingOnly=true |
| PUT /:id/titles | submit_titles | 按 kind 提交 metadata、volume、chapter，携带材料的 version |
| GET /:id/terms | list_terms | 查询术语及版本，missingOnly=true 返回已确认且缺译名的词 |
| POST /:id/terms | create_term | 新增术语，默认待确认 |
| PUT /:id/terms/:termId | edit_term | 使用 version 编辑译名、确认或排除术语 |
| POST /:id/term-translations | submit_term_translations | items 每项含 termId、version、targetTerm |
| POST /:id/term-check | check_terms | 传 chapterId、从 0 开始的 paragraphIndex，可选 draft |
| POST /:id/segments | submit_segments | 批量保存段落译文 |
| GET、POST /:id/reviews | list_reviews、add_review | 查看或记录章节审核意见 |
| PUT /:id/reviews/:reviewId | resolve_review | 记录处理结果与说明 |
| GET /:id/completion | check_completion | 查看 complete 与尚待交付的事项 |
| GET /:id/export/:format | export_task | 下载 txt、epub 或 markdown 压缩包；MCP 返回 Base64 资源 |

先用 list_tasks 取得 ID，再用 read_materials 获取原文、现有译文和版本。每次提交一批段落可使用如下请求体：

```json
{
  "requestId": "chapter-1-batch-1",
  "items": [
    {"chapterId": "<章节 ID>", "paragraphIndex": 0, "version": "<读取时的版本>", "translatedText": "译文"}
  ]
}
```

响应的 results 与输入顺序一致。saved 表示保存，conflict 表示材料已更新，missing 表示该任务中找不到对应记录，invalid 表示条目参数无效。网络中断后原样重发可取回同一回执。要修订冲突段落，重新读取材料，以新的 requestId 提交。恢复工作时用 pendingOnly=true 读取剩余段落。

术语预检逐项返回 found、not_found 或 missing_translation。交付前可用 check_completion 检查作品信息、卷章标题、正文、术语和未处理审核意见。导出的 mode 可选 translated、original 或 bilingual，includeIncomplete=true 可同时导出未完成章节。
