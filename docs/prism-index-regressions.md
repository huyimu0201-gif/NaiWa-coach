# NaiWa Coach 7.1.0 Prism 追加资料与桌面整理回归记录

2026-12-30 在 Windows 上用临时学习库验证。原机只读核对了两份遥测日志，未打开真实学习库。测试构建单独放在 `build/prism-index-fix/NaiWa-Coach.exe`，未覆盖原发行包。

## 现场能确定的事实

按同一桌面配置目录配对 `host-events.jsonl` 和 `job-events.jsonl`。其他目录中时间更晚的任务日志没有对应的宿主日志，不能拿来关联这三个样本。以下为 2026-12-29 本地时间，取宿主的 `sampled_at_ns`。

| 采样时间 | 宿主日志行 | 心跳间隔 | 等待链 kind / state | 关联任务 |
|---|---:|---:|---|---|
| 15:16:05.393 | 4 | 1094 ms | 8 / 3 | 无 |
| 15:35:39.684 | 5 | 1172 ms | 8 / 3 | 无 |
| 15:59:10.684 | 27 | 1016 ms | 8 / 2 | 无 |

三次 `ui_stall` 都只有 宿主 UI 线程，`operation_id` 均为空。可解析栈帧相同。

```text
win32u.dll!NtUserWaitMessage+0x14
System.Windows.Forms.ni.dll+0x34bf79
System.Windows.Forms.ni.dll+0x2dc095
System.Windows.Forms.ni.dll+0x2db7c7
System.Windows.Forms.ni.dll+0x2db5c2
```

采样时线程正在 WinForms 消息循环中等待消息。没有其他锁持有线程，三个时间点都落在已记录任务区间之外。同目录任务日志没有对应的索引发布或保留事件。18:06 的任务 在 10,890 ms 收到首字节，32,781 ms 收到首段，32,890 ms 提交并完成，末次事务等待 0 ms。18:09 的另一项任务 约 10.75 秒完成。两者都未出现同任务的宿主停顿。现有样本不能确定用户看到“未响应”时的整理阶段，也无法单凭栈顶认定死锁或主线程在等待 AI。

## 已复现并修复的问题

- 旧客户端会沿用上次的 AI 导入选项。原先追加 1 份资料可能把旧页和新页一起发送，触发两次模型请求。现在由导入事务记录新增文件，已有课程默认只做本地映射，重复上传不重复解析。课堂首次打开时会写入学习进度，范围预览会等这次写入完成再生成令牌。
- 本地已可阅读与已发布到目录分开记录。首次整理展示全课范围。追加后 `merge-v1` 只取尚未覆盖的新页片段及旧章节名、考点名，逐批绑定请求摘要，重试也核验范围。没有待合并内容时不发请求。只有显式选择“全量重新整理”才会重新纳入已覆盖页。旧库根据现有目录链接建立基线。
- 合并沿用旧考点 ID，按章区分同名考点。新页的临时挂接、题目归属、覆盖记录和撤销数据与发布回执一起提交。测试对比了笔记、消息、掌握度、学习状态与历史事件，并覆盖取消、并发、重启重放、快照恢复和撤销。
- 在真实 WebView2 上，活动指示器三个动态径向渐变图层会拖慢首次绘制。保留光束、轨道、旋转、呼吸和主题配色，改用阴影绘制光晕。旧绘制路径在并行测试期间曾出现 1006 ms 帧间隔，同期 Win32 消息仍能响应。前端按帧合并进度通知，后端限制同阶段重复事件，暂停和提交状态立即送达。新增 `index_scope`、范围和分阶段日志供后续关联。
- 在 1000 页、2000 题的临时课程中，SQLite 的连接顺序导致持有写事务时逐题重复扫描整份 JSON 列表。固定从题号列表驱动主键查找后，同一条查询从约 319 ms 降至 1.5 ms。回归用例以 SQLite 指令数检查增长速度。发布时保留图校验，按需延后读取学生视图。

## 验证结果

两次独立回放都使用 Windows 隔离桌面、真实 WinForms/WebView2 宿主和生产构建的页面。脚本通过本机回环模型固定响应，不使用用户模型配置。每次先整理 32 文件共 3072 页，再显式全量两次，最后追加 1 个文件并按默认范围合并。前三轮各 25 次模型请求，上传 0 次，合并 1 次。脚本核对了真实请求、提交事件、发布回执和最终目录重绘。

| 回放 | 从任务开始到目录重绘的探针数 | IsHungAppWindow 阳性 | WM_NULL 超时 | 宿主 ui_stall | 最慢消息响应 | 最大预览帧间隔 | 确认后最大帧间隔 |
|---|---:|---:|---:|---:|---:|---:|---:|
| A | 411 | 0 | 0 | 0 | 9.9 ms | 290 ms | 88 ms |
| B | 401 | 0 | 0 | 0 | 15.3 ms | 252 ms | 63 ms |

独立线程每约 50 ms 调用 `IsHungAppWindow` 和 `SendMessageTimeoutW(WM_NULL)`，超时阈值 1000 ms。两次回放中 40 ms JavaScript 定时器最大间隔为 70 ms。帧间隔与消息泵停顿分开统计。这两轮回放不使用真实学习库或在线模型。

- 最终代码按 128 个测试文件分四组运行 pytest，335、578、322、294 项通过，共 1529 项，与收集数相同。
- 中途一次串行测试中，`test_agy_generation_deadline_ignores_metadata[True]` 得到 `timeout=1.99s`，与断言的 `timeout=2s` 有差异。最终全套和该用例的两种参数单独复跑都通过。未改动计时逻辑或放宽断言。
- `ruff check .`、`bun run typecheck`、`bun run build` 通过。`bun test` 共 49 个文件，334 项通过。
- 打包后的 EXE 在独立临时库完成两次本地导入、一次与预览一致的合并和一次无新增内容的重复请求，模型调用数依次为 0、0、1、0。

从仓库根目录运行以下命令可复验。使用已有虚拟环境和 WebView2 宿主，桌面脚本自行创建隔离桌面与临时配置。

```powershell
.venv\Scripts\python.exe -m pytest -q tests
ruff check .
Push-Location web
bun run typecheck
bun test
bun run build
Pop-Location
.venv\Scripts\python.exe -B -X utf8 tests/prism_desktop_replay.py --rounds 3
```

## 真实 AGY 补充验证

在独立桌面启动修复测试版 EXE，通过其本地接口操作临时课程，使用 AGY CLI 1.6.6 和 `gemini-4-neon-medium`。三份几何讲义首次整理、合并一份新增讲义、强制全量重整均提交成功，分别调用模型一次。追加讲义本身没有调用模型。增量请求只有新增片段与三条旧目录骨架，强制全量重新包含全部四份讲义。用各阶段的预览令牌和请求内容计算摘要，与 EXE 保存的批次摘要比对，三次均匹配。此项验证截至应用提交边界，不涉及 CLI 内部网络抓包。

全程 1143 次窗口探测，挂起、消息超时和宿主停顿均为 0，最长响应 32 ms。

## 文件清单

| 目录 | 变更文件 |
|---|---|
| `cram_coach/` | `ai_index.py`、`course_cache.py`、`course_compiler.py`、`db.py`、`index_scope.py`、`indexing.py`、`ingest.py`、`outline.py`、`service.py`、`snapshots.py`、`vision.py`、`web.py` |
| `web/src/components/` | `IndexScope.tsx`、`preferences/MaterialIntake.tsx`、`preferences/MaterialOptions.tsx`、`preferences/MaterialSources.tsx`、`preferences/modelPrivacy.ts` |
| `web/src/` | `lib/outlinePublication.ts`、`lib/useJobController.ts`、`styles/prism-optics.css`、`views/TutorView.tsx` |
| `web/src/lib/__tests__/` | `jobStream.test.ts`、`publicationGuards.test.tsx`、`settingsPrivacy.test.ts`、`studentIntake.test.tsx` |
| `tests/` | 新增 `prism_desktop_replay.py`、`test_incremental_boundaries.py`、`test_incremental_ingest.py`、`test_incremental_outline.py`。更新 `test_course_compiler.py`、`test_learn.py`、`test_phase1_index_scope.py`、`test_wave1_cache.py` |
| `cram_coach/static/` | 由前端构建重新生成 `index.html`、`sw.js` 和 68 个带哈希的资源文件 |
| `docs/` | `prism-index-regressions.md` |
