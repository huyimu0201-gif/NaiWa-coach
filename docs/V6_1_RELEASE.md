# NaiWa Coach 6.1.0 交付与验收记录

基于 `1faac89`，在 Windows 本机完成构建和验证。发布包位于项目的 `dist/`。

## 发布包

| 本地文件 | 大小（字节） | 最后写入时间（UTC+8） |
| --- | ---: | --- |
| [NaiWa-Coach.exe](../dist/NaiWa-Coach.exe) | 27,483,159 | 2026-12-27 11:31:48 |
| [naiwa_coach-6.1.0-py3-none-any.whl](../dist/naiwa_coach-6.1.0-py3-none-any.whl) | 3,679,907 | 2026-12-27 11:31:18 |

校验值采用 SHA-256。

- `NaiWa-Coach.exe`　`8f2e43275f0b54634ac11cef307b59d0e2c3b5c9fbe3823817f7b98ca2b7a1f8`
- `naiwa_coach-6.1.0-py3-none-any.whl`　`a7e9c47e14789a27a49ee7673afdc61fb05611bc94f7d73abcff1d537b0bac7c`

旧版启动时的进程保持运行。原可执行文件已另存于 `build/v60-original-running.exe`。保存当前操作并正常关闭旧版服务，再打开新版。升级现有学习库前可在「课程与数据」留一份备份。本次验收只读写隔离的合成学习库。

## 如何上第一节课

1. 导入资料目录，确认讲义、题库、参考资料和建议忽略项。默认排除进度表、复盘、排期和学习对话等过程资料。选择「本地自动」或「AI 全局分章」。后者会在启用的索引通道上处理相对路径、文件名、分类样本、教学摘要与题目等信息。
2. 先看首页的章节覆盖情况。点「30 秒摸底」，给最多 5 个概念标记熟悉程度。可以跳过或重测。考期和每日时长一起决定讲解深度。
3. 点「跟老师上课」先看本地讲义与原页。点「请 AI 老师开讲」才会发送本节摘录、关联题目、近期错答和课堂对话。刷新后可接回服务器仍在运行的一轮，后续调用需要重新开启。
4. 严师模式逐段过关，自由模式可以先听后补答。整节过关后，复习区才自动收录该节的核心卡、易错卡和可公开原题。「分步做题」仍可单独使用。

## 关键架构变化

| 模块 | 实现与约束 |
| --- | --- |
| 模型边界 | 按角色劫持、覆盖模型指令和伪造围栏识别风险。学科正文中的密码泄露、绕过限制、执行命令等独立词语可正常使用。保留随机围栏、CLI 隔离、只读或禁用工具选项。检测属于启发式规则，不能保证识别所有注入。 |
| 课程编译 | 先做元文件排除、角色分层和内容去重。全局代表样本、词频与真题权重用于拟定先修有序的教材骨架。大纲上限 64 个考点，紧凑的归并批次最多 128 个唯一单元。不同文件的重复内容保留来源，混合试卷逐题归属。常规入口不按文件夹命名，显式旧目录模式保留兼容。 |
| 断点与异常 | 模型调用不占用 SQLite 写锁。成功的分批映射先落盘，局部遗漏先补漏。可可靠匹配的剩余页本地归类，无法判定的页进入「待核对」。限流与网络抖动分开退避，认证或额度耗尽提示切换索引模型。同一资料重新执行「重新分章 → AI 全局分章」可复用匹配断点。 |
| 进度与复习 | `assessed` 与 `lesson_passed` 分离，自评、未学、跳过均不会产生已通记录。过关按节幂等补卡，不补造 FSRS 评分。保留主动练习、用户手工制卡和已有真实复习。考前 3 天至考试当天展示紧急路径和模考入口，保留核心考点的完整讲解。 |
| 课堂 | `tutor_live` 沿用会话和轮次表，按直觉、推理例题、辨析迁移组织最多三段，材料不足时按可核验题目数量调整。优先原题，再用原文补空。按考点筛选混排页题干与历史错答，切换归属后拒绝用旧题提交。模型负责讲解，本机负责判分、揭晓条件和过关写入。 |
| 传输与恢复 | CLI、Ollama 和 OpenAI 兼容接口按各自协议解析输出。仅将可展示的讲解以 SSE 送往前端，按需调度绘制。文本分片大小取决于所用模型和 CLI 版本，部分只会返回整段。按会话和最后一轮校验提交，手动停止不提交半段，换页后可恢复已保存内容。 |

## 自动化验收

| 检查 | 结果 |
| --- | --- |
| 后端完整 pytest | 759 项全部通过，395.76 秒 |
| 前端 Bun 单测 | 25 个文件，164 项通过，2,342 次断言，0 失败 |
| TypeScript 与 Vite | 类型检查和生产构建通过，输出直接同步至 `cram_coach/static/` |
| 浏览器 | 12 组关键 E2E 均退出 0。四主题 104 个状态，7,726 个文本样本，2,198 个控件，最低对比度 5.04。Wave 2 另测 2,035 个文本样本，最低 4.85，18 个空闲场景的动画帧计数均为 0 |
| 现场课堂四主题 | 额外检查 268 个文本样本，最低对比度 4.85，切换主题未重复请求模型，4 个静止场景均为 0 个动画帧 |
| 体积预算 | 桌面 1440 像素首屏 JS 610,769 字节，390 像素 434,014 字节，HTML 入口 JS 经 gzip 后 111,692 字节，均在现有预算内 |
| 两种发布包 | 在独立临时目录用回环地址启动，核对版本、零初始复习、错答提示、刷新续听、补卡、42 条离线壳路由、来源、图谱、速听、遮挡、FSRS 和 Anki。两个包各 185 个静态文件逐字节匹配，Wheel 内 70 个 Python 文件匹配。HTTP 只允许公开资源，两个内部文件按预期返回 404 |
| 静态检查 | `ruff check .` 和 `git diff --check` 通过。新增 Python 文件格式检查通过。仓库全量 `ruff format --check cram_coach tests` 仍提示 23 个旧文件，核对本次改动没有新增未通过格式检查的文件，未批量改写无关代码 |

### 大课与模型验证边界

用实际 Python 子进程实现固定规则的本地 CLI，在三个目录交错放入 2,001 份不同的合成资料和 5 份过程文件。首次执行约 23.73 秒，1 次资料复核、1 次全局规划、16 次归并，总计 18 次。最大一批 128 条，最大输入资料 JSON 11,303 字符，最大回复 1,164 字符。面积 1,001 页，周长 1,000 页，逐页核对命中，待核对和本地兜底均为 0。原样重跑复用 17 个规划与归并断点，新增调用 0 次。

跨通道测试模拟豆包额度耗尽后改用 Codex，只补一个遗漏项与后续批次。四种预设 CLI、Ollama 和 OpenAI 兼容接口通过协议样本或本地服务验证。没有使用真实云端账户，也没有把用户的课程送往模型。以上耗时和命中数仅反映可控样本的管线表现，无法代表外部模型速度、限额或真实课程的教学质量。

### 关键浏览器用例

| 脚本 | 验证范围 | 结果 |
| --- | --- | --- |
| [browser_live.py](../tests/browser_live.py) | 摸底、首包到达、刷新重连、插话中止、换讲、原页定位、跳过补答、过关入队、导入预览和编译恢复 | 通过 |
| [browser_study.py](../tests/browser_study.py) | 分步做题、提示与分步揭晓、回到原文、断点练习、键盘回忆和挖空 | 通过 |
| [browser_wave1.py](../tests/browser_wave1.py) | 严师门控、变式、计时、自信度、时区、速通和刷题请求 | 通过 |
| [browser_settings.py](../tests/browser_settings.py) | 模型和端点披露、课程与学期导入、封卷识别授权、备份还原 | 通过 |
| [browser_surfaces.py](../tests/browser_surfaces.py) | 4 套主题、104 个界面状态、正文对比度、控件与布局 | 通过 |
| [browser_wave2.py](../tests/browser_wave2.py) | 今日学习、摸底与冲刺模式、搜索、模拟考试、撤销和复习，空闲帧与对比度 | 通过 |
| [browser_wave3.py](../tests/browser_wave3.py) | 首屏和离线体积、演草纸、图像遮挡、考试锁和跨课程隔离 | 通过 |
| [browser_wave3_graph.py](../tests/browser_wave3_graph.py) | 错题追溯、弱项和先修链、补链练习 | 通过 |
| [browser_wave3_pdf.py](../tests/browser_wave3_pdf.py) | 跨页来源、PDF 引用、答题辅助记录与闭卷隐藏 | 通过 |
| [browser_wave3_brief.py](../tests/browser_wave3_brief.py) | 通勤速听、脚本和来源、四主题检查 | 通过 |
| [browser_wave3_offline.py](../tests/browser_wave3_offline.py) | 普通 HTTP 离线页、HTTPS 冷启动、缓存升级失败回滚、断网数据恢复 | 通过 |
| [browser_pocket.py](../tests/browser_pocket.py) | 手机配对、离线冷启、触控、同步去重和跨标签撤销 | 通过 |

### 本地验收截图

[新课首页](../build/live/home.png) · [本地讲义](../build/live/local.png) · [现场课堂](../build/live/class-obsidian.png) · [过关记录](../build/live/passed.png)。截图来自示例课和回环模型测试，文件位于本机构建目录，不随发行包提供。

### 复验命令

以下命令在已具备依赖的项目根目录运行。浏览器脚本使用具备 Playwright 和 Chromium 的 Python 环境，`--python` 指向项目的后端解释器。

~~~powershell
.\.venv\Scripts\python.exe -m pytest -q --tb=short --durations=12
bun run --cwd web test
bun run --cwd web build
ruff check .
git diff --check
.\.venv\Scripts\python.exe tests/check_course_scale.py
.\.venv\Scripts\python.exe tests/check_live_release.py dist/naiwa_coach-6.1.0-py3-none-any.whl dist/NaiWa-Coach.exe
$env:PLAYWRIGHT_NODEJS_PATH = (Get-Command node).Source
foreach ($suite in 'live','study','wave1','settings','surfaces','wave2','wave3','wave3_graph','wave3_pdf','wave3_brief','wave3_offline','pocket') {
    python "tests/browser_$suite.py" --python .\.venv\Scripts\python.exe
    if ($LASTEXITCODE) { throw $suite }
}
~~~

## 修改文件清单

当前工作区共 81 个代码、测试、配置与文档文件，另有 108 条静态资源增删改记录。发布包按既有配置归入 Git 忽略项，在文首单独列出。

### 后端（23）

| 操作 | 文件 |
| --- | --- |
| 修改 | `cram_coach/__init__.py` |
| 修改 | `cram_coach/ai_index.py` |
| 新增 | `cram_coach/course_compiler.py` |
| 修改 | `cram_coach/db.py` |
| 修改 | `cram_coach/indexing.py` |
| 修改 | `cram_coach/ingest.py` |
| 修改 | `cram_coach/learn.py` |
| 新增 | `cram_coach/learning_path.py` |
| 新增 | `cram_coach/live_tutor.py` |
| 修改 | `cram_coach/material_tier.py` |
| 修改 | `cram_coach/memory.py` |
| 修改 | `cram_coach/mobile.py` |
| 修改 | `cram_coach/outline.py` |
| 修改 | `cram_coach/priority.py` |
| 修改 | `cram_coach/providers/__init__.py` |
| 修改 | `cram_coach/providers/cli.py` |
| 新增 | `cram_coach/providers/wire.py` |
| 修改 | `cram_coach/service.py` |
| 修改 | `cram_coach/snapshots.py` |
| 修改 | `cram_coach/sprint.py` |
| 修改 | `cram_coach/srs.py` |
| 修改 | `cram_coach/tutor.py` |
| 修改 | `cram_coach/web.py` |

### 前端（26）

| 操作 | 文件 |
| --- | --- |
| 修改 | `web/package-lock.json` |
| 修改 | `web/package.json` |
| 修改 | `web/src/DesktopWorkspace.tsx` |
| 修改 | `web/src/components/CheatsheetDrawer.tsx` |
| 新增 | `web/src/components/LiveClassroom.tsx` |
| 修改 | `web/src/components/TutorOutline.tsx` |
| 修改 | `web/src/components/preferences/MaterialIntake.tsx` |
| 修改 | `web/src/components/preferences/MaterialOptions.tsx` |
| 修改 | `web/src/components/today/FocusPlan.tsx` |
| 新增 | `web/src/components/today/LessonPath.tsx` |
| 修改 | `web/src/components/today/Schedule.tsx` |
| 修改 | `web/src/components/today/StudyProgress.tsx` |
| 修改 | `web/src/lib/__tests__/jobStream.test.ts` |
| 新增 | `web/src/lib/__tests__/lessonPath.test.tsx` |
| 新增 | `web/src/lib/__tests__/liveClass.test.ts` |
| 修改 | `web/src/lib/api.ts` |
| 修改 | `web/src/lib/i18n.ts` |
| 新增 | `web/src/lib/liveClass.ts` |
| 修改 | `web/src/lib/today.ts` |
| 修改 | `web/src/lib/types.ts` |
| 修改 | `web/src/lib/useJobController.ts` |
| 新增 | `web/src/styles/live-class.css` |
| 修改 | `web/src/styles/today.css` |
| 修改 | `web/src/views/DashboardView.tsx` |
| 修改 | `web/src/views/PracticeView.tsx` |
| 修改 | `web/src/views/TutorView.tsx` |

### 测试与验收脚本（26）

| 操作 | 文件 |
| --- | --- |
| 新增 | `tests/browser_live.py` |
| 修改 | `tests/browser_study.py` |
| 修改 | `tests/browser_wave1.py` |
| 修改 | `tests/browser_wave2.py` |
| 修改 | `tests/browser_wave3_brief.py` |
| 修改 | `tests/browser_wave3_offline.py` |
| 新增 | `tests/check_course_scale.py` |
| 新增 | `tests/check_live_release.py` |
| 修改 | `tests/check_wave3_wheel.py` |
| 新增 | `tests/conftest.py` |
| 新增 | `tests/test_course_compiler.py` |
| 新增 | `tests/test_learning_path.py` |
| 修改 | `tests/test_lifecycle_c.py` |
| 新增 | `tests/test_live_providers.py` |
| 新增 | `tests/test_live_tutor.py` |
| 修改 | `tests/test_mobile_c.py` |
| 修改 | `tests/test_providers.py` |
| 修改 | `tests/test_srs_learning.py` |
| 修改 | `tests/test_v3_integration.py` |
| 修改 | `tests/test_v3_srs.py` |
| 修改 | `tests/test_v4_exam.py` |
| 修改 | `tests/test_v4_teaching.py` |
| 修改 | `tests/test_v5_platform.py` |
| 修改 | `tests/test_wave1_attempts.py` |
| 修改 | `tests/test_wave1_priority.py` |
| 修改 | `tests/test_wave3_brief.py` |

### 配置与文档（6）

| 操作 | 文件 |
| --- | --- |
| 修改 | `AGENT_GUIDE.md` |
| 修改 | `README.md` |
| 修改 | `README_CN.md` |
| 新增 | `docs/V6_1_RELEASE.md` |
| 修改 | `pyproject.toml` |
| 修改 | `使用手册.md` |

### 重新构建的前端资源（108）

| 操作 | 文件 |
| --- | --- |
| 移除 | `cram_coach/static/assets/AIWorkbench-CwdFipjG.js` |
| 新增 | `cram_coach/static/assets/AIWorkbench-D79rEAq6.js` |
| 新增 | `cram_coach/static/assets/AudioBrief-BRRG9Mmm.js` |
| 移除 | `cram_coach/static/assets/AudioBrief-rkcy2O8B.js` |
| 移除 | `cram_coach/static/assets/CheatsheetDrawer-B7hvfah8.js` |
| 新增 | `cram_coach/static/assets/CheatsheetDrawer-CfLWmhwv.js` |
| 新增 | `cram_coach/static/assets/CodeSnippetCard-BQk1Q1Na.js` |
| 移除 | `cram_coach/static/assets/CodeSnippetCard-BShhOJOR.js` |
| 移除 | `cram_coach/static/assets/CommandPalette-B1r0E3li.js` |
| 新增 | `cram_coach/static/assets/CommandPalette-BJWoJM3D.js` |
| 移除 | `cram_coach/static/assets/ConceptEditModal-4o8CteYR.js` |
| 新增 | `cram_coach/static/assets/ConceptEditModal-DP_eZe4O.js` |
| 移除 | `cram_coach/static/assets/CourseCover-CjF4eXQV.js` |
| 新增 | `cram_coach/static/assets/CourseCover-g54QqpIN.js` |
| 新增 | `cram_coach/static/assets/DataTable-DMi77ZRR.js` |
| 移除 | `cram_coach/static/assets/DataTable-DbUSiXeE.js` |
| 新增 | `cram_coach/static/assets/DesktopWorkspace-6Tar1Ihr.js` |
| 移除 | `cram_coach/static/assets/DesktopWorkspace-B91D9Bgp.css` |
| 移除 | `cram_coach/static/assets/DesktopWorkspace-Bn3nGdUX.js` |
| 新增 | `cram_coach/static/assets/DesktopWorkspace-gyVE05LJ.css` |
| 新增 | `cram_coach/static/assets/DraftSlot-8k_NhL1p.js` |
| 移除 | `cram_coach/static/assets/DraftSlot-Di4bJrzy.js` |
| 新增 | `cram_coach/static/assets/DropzoneField-CBbPGf2b.js` |
| 移除 | `cram_coach/static/assets/DropzoneField-CBmqILLV.js` |
| 新增 | `cram_coach/static/assets/EvidenceThinkingBar-DemBH6iG.js` |
| 移除 | `cram_coach/static/assets/EvidenceThinkingBar-Dl9Ln7Ri.js` |
| 新增 | `cram_coach/static/assets/FocusPlan-B1LO1zIH.js` |
| 新增 | `cram_coach/static/assets/GraphView-CKVQYAou.js` |
| 移除 | `cram_coach/static/assets/GraphView-d8ImeQRt.js` |
| 新增 | `cram_coach/static/assets/LanPairingDrawer-CoIh8Zlf.js` |
| 移除 | `cram_coach/static/assets/LanPairingDrawer-CrJM_dQD.js` |
| 新增 | `cram_coach/static/assets/LensRunnerModal-CW5Zvo43.js` |
| 移除 | `cram_coach/static/assets/LensRunnerModal-DYOBwEP1.js` |
| 新增 | `cram_coach/static/assets/LensSelector-68T4QeBc.js` |
| 移除 | `cram_coach/static/assets/LensSelector-Cts1gglM.js` |
| 新增 | `cram_coach/static/assets/LensStudioDrawer-BzPGWB1V.js` |
| 移除 | `cram_coach/static/assets/LensStudioDrawer-qttFhejX.js` |
| 新增 | `cram_coach/static/assets/LibraryView-BgDZnKQA.js` |
| 移除 | `cram_coach/static/assets/LibraryView-HJ2B9KZ5.js` |
| 新增 | `cram_coach/static/assets/LittleTutor-C-kv2EZ_.js` |
| 移除 | `cram_coach/static/assets/LittleTutor-lpyygbDh.js` |
| 移除 | `cram_coach/static/assets/MagicPrimitives-Br0bRQMk.js` |
| 新增 | `cram_coach/static/assets/MagicPrimitives-Cng6MTT6.js` |
| 移除 | `cram_coach/static/assets/MemoryDrawer-CyfcVsd7.js` |
| 新增 | `cram_coach/static/assets/MemoryDrawer-gpJqwyBq.js` |
| 新增 | `cram_coach/static/assets/MobilePocketShell-DGd1urN9.js` |
| 移除 | `cram_coach/static/assets/MobilePocketShell-KjhBqK_Y.js` |
| 新增 | `cram_coach/static/assets/MockExamView-B8dq9dYz.js` |
| 移除 | `cram_coach/static/assets/MockExamView-DLHk4fy2.js` |
| 移除 | `cram_coach/static/assets/NodeDigestDrawer-Cp8RY2Cu.js` |
| 新增 | `cram_coach/static/assets/NodeDigestDrawer-D1KHfYso.js` |
| 移除 | `cram_coach/static/assets/NumberFlow-CQyRvMg6.js` |
| 新增 | `cram_coach/static/assets/NumberFlow-DvTsjiYN.js` |
| 新增 | `cram_coach/static/assets/OcclusionEditor-DBO3Y3ij.js` |
| 移除 | `cram_coach/static/assets/OcclusionEditor-DOWPbugW.js` |
| 新增 | `cram_coach/static/assets/OcclusionReview-Bef59Oeq.js` |
| 移除 | `cram_coach/static/assets/OcclusionReview-DPNGWojA.js` |
| 新增 | `cram_coach/static/assets/OnboardingModal-BNCBp4Qp.js` |
| 移除 | `cram_coach/static/assets/OnboardingModal-KN4AtxTN.js` |
| 新增 | `cram_coach/static/assets/OpticalBadge-BzzJXTql.js` |
| 移除 | `cram_coach/static/assets/OpticalBadge-G1w5E4TZ.js` |
| 移除 | `cram_coach/static/assets/PracticeRadar-8KRjDuV9.js` |
| 新增 | `cram_coach/static/assets/PracticeRadar-DIp0hgxY.js` |
| 新增 | `cram_coach/static/assets/PracticeView-Cr0Zmymy.js` |
| 移除 | `cram_coach/static/assets/PracticeView-Ddy6N8Ib.js` |
| 移除 | `cram_coach/static/assets/PrerequisiteMap-4i5U0Fb2.js` |
| 新增 | `cram_coach/static/assets/PrerequisiteMap-Bl84DsXK.js` |
| 新增 | `cram_coach/static/assets/PrismPrimitives-BQyG9IB3.js` |
| 移除 | `cram_coach/static/assets/PrismPrimitives-BYx24i9K.js` |
| 新增 | `cram_coach/static/assets/RecallControls--XoxFkvP.js` |
| 移除 | `cram_coach/static/assets/RecallControls-Bml4nrs3.js` |
| 新增 | `cram_coach/static/assets/SearchAndImportModals-BsLDxZUZ.js` |
| 移除 | `cram_coach/static/assets/SearchAndImportModals-DAHbpXB6.js` |
| 移除 | `cram_coach/static/assets/SettingsDrawer-C4qIuNZt.js` |
| 新增 | `cram_coach/static/assets/SettingsDrawer-DWHhTNHy.js` |
| 新增 | `cram_coach/static/assets/SourceCitation-DGK23acT.js` |
| 移除 | `cram_coach/static/assets/SourceCitation-DWArB7-x.js` |
| 新增 | `cram_coach/static/assets/SourcePane-C_0vt8Ac.js` |
| 移除 | `cram_coach/static/assets/SourcePane-CoDwzoFW.js` |
| 移除 | `cram_coach/static/assets/SourceReader-BFgpBe2t.js` |
| 新增 | `cram_coach/static/assets/SourceReader-kjCQzELU.js` |
| 移除 | `cram_coach/static/assets/StreamMarkdown-CPDv6cg0.js` |
| 新增 | `cram_coach/static/assets/StreamMarkdown-W099_EET.js` |
| 新增 | `cram_coach/static/assets/StrictMermaidDiagram-Dij_sF0Z.js` |
| 移除 | `cram_coach/static/assets/StrictMermaidDiagram-aX-okTXt.js` |
| 移除 | `cram_coach/static/assets/TraceCapsule-DtYG5Yio.js` |
| 新增 | `cram_coach/static/assets/TraceCapsule-T4YdGj2X.js` |
| 新增 | `cram_coach/static/assets/TutorView-CzDRunOY.js` |
| 新增 | `cram_coach/static/assets/TutorView-D9ljxQz3.css` |
| 移除 | `cram_coach/static/assets/TutorView-xRNqqd74.js` |
| 移除 | `cram_coach/static/assets/VaulDrawerShell-BfajlUcv.js` |
| 新增 | `cram_coach/static/assets/VaulDrawerShell-CcLq7od2.js` |
| 新增 | `cram_coach/static/assets/VisionSolverView-B-D-rVRp.js` |
| 移除 | `cram_coach/static/assets/VisionSolverView-CxXY3Vt6.js` |
| 移除 | `cram_coach/static/assets/frameClock-5Klpf2ZI.js` |
| 新增 | `cram_coach/static/assets/frameClock-C9_0-V6w.js` |
| 新增 | `cram_coach/static/assets/i18n-B8Fo3bwk.js` |
| 移除 | `cram_coach/static/assets/i18n-BZPCYedW.js` |
| 移除 | `cram_coach/static/assets/icons-desk-Dt0eB2TC.js` |
| 新增 | `cram_coach/static/assets/icons-desk-DzmBryil.js` |
| 移除 | `cram_coach/static/assets/index-BaBu7HtE.js` |
| 新增 | `cram_coach/static/assets/index-BntOCas3.js` |
| 移除 | `cram_coach/static/assets/overlayModules-BlFKyOX-.js` |
| 新增 | `cram_coach/static/assets/overlayModules-GdTiO1fW.js` |
| 移除 | `cram_coach/static/assets/useAttemptDraft-CQrqp5iw.js` |
| 新增 | `cram_coach/static/assets/useAttemptDraft-JU_JYTVy.js` |
| 修改 | `cram_coach/static/index.html` |
| 修改 | `cram_coach/static/sw.js` |
