# NaiWa Coach 6.2 后端对接

沿用 `POST /api` 的 JSON 调用方式，也可直接 POST 到下表路径，省略 `action`。课程操作均传 `course`，ID 为整数，布尔值传 JSON 布尔型。时间为带时区的 ISO 8601。参数错误返回 400，记录不存在或凭据已用返回 404，闭卷锁返回 423。新增桌面接口仅供本机同源访问，手机仍走配对、快照和事件同步。

## 学习工作区

`outline`、`panorama` 的 `concepts[]` 及 `concept.concept` 新增 `knowledge_type`、`holdout_remaining`、`verified_mastery`、`verified_at`、`verified_via`、`in_remediation`、`study_state`。类型为 `fact | concept | procedure | rule | reasoning | application`。状态为 `unseen | remedial | learned | verified`。主线按 `new_concept_ids` 排序。旧 `mastery`、`mastery_level` 保留练习及自评语义，`lesson_passed` 表示过课、解锁卡片。**真正掌握只读 `verified_mastery`**，图谱节点也返回该字段。

| 路径 | action | 请求与结果 |
| --- | --- | --- |
| `/api/verification/start` | `verification_start` | 传 `concept_id` 直接考，返回 `{available,check}`。题源不足时 `check=null`、`reason=no_unseen_verifiable_question` |
| `/api/verification/blind` | `blind_test` | 可传 `count`（2–30，默认 5），返回 `{available,items}`。每考点最多一题，不足两章返回空列表和 `reason=need_two_chapters` |
| `/api/verification/submit` | `verification_submit` | 传 `token,answer`，盲测还需 `first_step`（先写识别依据或起步式）。跳过只传 `token,skip:true`。返回 `{concept_id,title,chapter,kind,cite,grade,first_step_matched,outcome,verified_mastery}` |
| `/api/lessons/skip` | `lesson_skip` | 传 `concept_id` 整节暂缓，返回 `{ok,concept_id,in_remediation}` |
| `/api/remediation` | `remediation_queue` | 可传 `due_only`。返回 `{total,due_count,items}`，每项含 `concept_id,chapter,title,reason,tag,due_at,due,failures`。答错约 5 分钟、其他约 10 分钟后到期，独立核验通过后移出 |
| `/api/errors/profile` | `error_profile` | 可传 `concept_id,limit,offset`。返回 `{tags,counts,total,items}`。条目含 `id,concept_id,title,tag,origin,corrected,occurred_at,attempt_id,review_log_id` |
| `/api/errors/correct` | `correct_error` | `{id,tag}` 改错因，`tag:null` 撤销。用 `{concept_id,tag}` 主动补充。返回该考点档案。标签从返回的 `tags` 字典取值 |

题目只有 `{token,stem,options,kind}`。按 `kind=holdout | verified_variant` 显示“未见原题”或“核验变式”。取题即占用，勿预取，保存当前 token 供恢复。按实际情况提交 `closed_book`（默认 true）、`used_hint,peeked_answer,uncertain,guessed`（默认 false）。单题只能提交一次。只有 `outcome=passed` 通过。其余为 `miss | skipped | assisted | uncertain | start_unverified`。盲测起步为本地公式、条件和关键词匹配，无法判断时不记通过。打开原页会消耗该页未见资格。

`priority_queue`、`panorama` 新增 `remediation` 和 `holdout_count`。普通练习及自动补卡排除保留题。搜索及来源预览遇到含保留题的页面会返回 `partial:true`，`source_context` 同时返回 `can_edit:false`。用户明确选择查看原页时，调用 `page` 或传 `source_context {id,reveal:true}`，同页保留题失去未见资格。`source_context.can_transcribe` 与资料体检使用同一扫描页判定。错因标签为 `prerequisite | recognition | condition | derivation | calculation | hint_dependence | english`，授课按考点使用纠正后的统计。

## 资料、模型和流式任务

| 路径 | action | 请求与结果 |
| --- | --- | --- |
| `/api/course/material-health` | `material_health` | 可传 `concept_id,limit,offset,issue`，issue 为 `scan | duplicate | version | conflict | unverified | pending_review`。返回 `{summary,concept,files,pages,total,offset,has_more}`。考点含 `reasons,warnings`，页含 `page_id,filename,num,tier,flags,can_transcribe` 和可选 `conflicts`。导入、同步返回 `material_health` 摘要 |
| `/api/course/erratum` | `course_erratum` | 对已看过的公开原题提交 `question_id,page_id,answer,analysis,version_notes`，返回 `{ok,question_id,page_id,version_notes}`。不会重算历史成绩 |
| `GET /api/providers/presets` 或 `POST /api/providers/identify` | `provider_presets` | 无需 course。POST 可传 `api_key,preset`，返回 `{presets,detected,selected,needs_selection}`。每个预设含 `id,name,base_url,model`，识别过程不联网，不保存密钥 |
| `/api/providers/configure` | `configure_provider` | 无需 course。传 `api_key`，无法唯一识别时必传 `preset`，可改 `model`。返回脱敏 settings，使用兼容接口设置 core/light，保留独立角色覆盖。通用 `sk-` 前缀需要用户选服务商 |

SSE 沿用 `POST /api` 提交 `{action:"start",task,course,...}` 得到 `{job}`，再订阅 `GET /events/{job}?format=sse`，事件为 `status | delta | done | error`，完成时读取 `data.result`。旧版无名事件、轮询和取消接口照常可用。

- `task=tutor_live` 的 `live.strategy` 含 `knowledge_type,label,teaching,probe`，`live` 同时返回核验及补救状态。直接考可用同步 `action=tutor_live,intent=test_me,id`，返回取题结果，不开课堂、不调模型。
- `task=scan_transcribe,id=page_id` 仅在用户选中可转写页后发起。建议导入传 `recognize_scans:false`。成功结果含 `status=pending_review,verified=false,text,label,warning,provider,id,num,filename`，不要将草稿当作已核验板书或卡片。不可用时读取 `code,warning`。

## 课程包和桌面

- `GET /export/naiwa/{course}` 下载 `course.naiwa`，课程名按路径段 URL 编码，可传 `version_notes`。默认只含结构、题库及来源勘误。显式 `?private=1` 增加个人进度、原题作答、普通 FSRS 卡和复习记录、核验状态、已见题指纹、补救和错因。未交卷的 token 不迁移。原文、媒体与完整个人历史仍使用备份。
- `POST /restore/naiwa/{course}` 直接上传二进制包，Content-Type 为 `application/vnd.naiwa.course+zip` 或 `application/zip`，上限 64 MiB。仅新建课程且传 `?private=1` 时恢复个人层。更新保留接收方进度和 FSRS。返回 `{ok,course,package_id,revision,version_notes,created,private_imported,private_ignored,concepts,questions,sources}`。有在途任务时返回 409。旧 `.cram.zip` 接口保持原语义。
- 双击 EXE 或使用 `desktop` 启动原生 WebView2，默认回环端口 8766，冲突时另选空闲端口。检测 `window.naiwaDesktop?.pickFolder` 后调用 `await window.naiwaDesktop.pickFolder()`，返回绝对路径或取消时的 `null`。浏览器模式用 `--web` 或 `serve`，手机同步加 `--lan`，原配对接口不变。源码联调先运行 `./build_exe.ps1 -DesktopOnly` 构建窗口，需 Windows .NET Framework 4.8 与 WebView2 Runtime。
- 原生桥接的 `window.naiwaDesktop?.setAppearance(dark, surface, text)` 同步工作区外观。`dark` 为布尔值，背景和文字色为 `#RRGGBB`。 Windows 11 原生窗口依据这些颜色绘制标题栏，Windows 10 支持范围内使用 DWM 深色模式，系统高对比度优先。
