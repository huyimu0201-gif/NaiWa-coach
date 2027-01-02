# NaiWa Coach

[English](README.md) · [使用手册](使用手册.md) · [智能体接入](AGENT_GUIDE.md) · [GitHub](https://github.com/huyimu0201-gif/NaiWa-coach) · [MIT 许可](LICENSE)

https://github.com/user-attachments/assets/5d64b509-2c54-4fe4-b297-691346f0916b

**打开课程，先做今天最值得做的一题。** NaiWa Coach 把自己的讲义、真题和错题整理成每天的学习计划。卡住时可以只看一步提示，答完再对照标答和原页。平时在电脑上精讲、练习和模考，通勤时用手机离线复习，回家再同步进度。

不需要注册账号。导入、全文检索、基础判分、排程和备份都能在本机完成。

[**下载 Windows x64 桌面版**](https://github.com/huyimu0201-gif/NaiWa-coach/releases/download/v7.2.1-prism/NaiWa-Coach.exe) · [发布说明与 SHA-256 校验值](https://github.com/huyimu0201-gif/NaiWa-coach/releases/tag/v7.2.1-prism)

![NaiWa Coach 新版封面，选择文件、选择文件夹和离线示例课均可直接打开](docs/assets/welcome-v63-zh.jpg)

## v7.2.1-prism 有哪些变化

选择题判分现在能更好地区分选项标号、题干引用和物种缩写。局域网配对需要使用手机信任的 HTTPS 证书。

## v7.2.0-prism 有哪些变化

- **让正文更好读。** 「今天」、课堂和模考减少了层层嵌套的卡片，用留白和字号区分内容。点击提问框下方的标签，就能查看下一次提问会发给哪个模型。
- **追加讲义时保留学习记录。** 增量索引只把新页合并到现有目录，替换资料时也会保留学过的知识点。合并进度通知、简化加载动画，缓解了整理资料时的卡顿。
- **边加载边学习。** 「今天」还在加载下一组练习时，就能继续上次的课。课程缓存按变更范围刷新，SQLite 复用空闲连接，每日备份在后台校验。
- **看清 `agy` 的连接状态。** 设置页区分命令可用和模型已回答。慢响应有更充足的等待时间，超时后仍可阅读本地讲义。
- **保留刚写的草稿。** 处理保存冲突时可以继续输入，迟到的重新加载结果不会覆盖新内容。切换知识点后，旧请求也不会把你带回上一课。
- **按自己的节奏翻阅。** 按钮、面板和课堂切换采用统一的 Apple 风格动效。连续切换时保留输入焦点和滚动位置，并跟随系统的减少动态效果设置。
- **切换四款 Prism 主题。** 白陶、深曜石、水晶和羊皮纸分别调整了玻璃色调、阴影和焦点边框，让正文与悬浮控件更容易区分。

![AI 老师设置中展开通义千问的模型推荐列表，尚未填写密钥](docs/assets/teacher-v63-zh.jpg)

「今天」「课程」「复习」三个入口保留。可继续用保留题与跨章盲测检验掌握程度，用补救队列和七类错因回看薄弱点，或用三级 `.naiwa` 课程包分享一门课。个人进度默认不分享。[查看 v6.2 学习功能](docs/V6_2_RELEASE.md)。

## 下载与试用

**Windows 桌面版**　双击 `NaiWa-Coach.exe`，从封面打开离线示例课。桌面版使用系统 WebView2，无需另装 Python。要在单独的学习库体验全部示例课，可在下载目录用 PowerShell 执行 `.\NaiWa-Coach.exe desktop --demo --data-dir .\demo-library`。升级前先备份学习库并完全退出旧版。关闭窗口会隐藏到系统托盘，后台任务继续运行。单击奶蛙图标或再次启动同一学习库即可恢复。要完全退出，请右键单击托盘图标，选择「退出程序」。

**Python 3.11 及以上**　在源码根目录打开虚拟环境，运行以下命令即可使用浏览器版。

```sh
python -m pip install .
naiwa-coach serve --demo
```

打开[本机工作台](http://127.0.0.1:8765)，选择 **Orbit → 今天 → 章节目录与 30 秒摸底**，再点「学习本节」。`--demo` 只补齐缺少的示例课，保留已有同名课。需要独立体验时，给启动命令加 `--data-dir ./demo-library`，后续每次操作使用同一目录。

- 日常启动用 `naiwa-coach serve`。默认仅监听本机。端口被占用时加 `--port 0` 自动选取，`--no-open` 可以关闭自动打开浏览器。
- 已有源码可在仓库根目录运行 `python -m pip install .`。升级前另存一份学习库，再运行 `python -m pip install --upgrade "git+https://github.com/huyimu0201-gif/NaiWa-coach.git"`。
- 主命令为 **`naiwa-coach`**，保留 `cram-coach` 兼容别名。原有脚本仍可调用 `python -m cram_coach`。重新安装后两个命令都指向同一套程序。

## 先学懂一节，再开始复习

以下流程适用于 v7.2.1-prism。

1. 导入课程时预览主干讲义、真题题库、辅助参考和建议忽略的文件。选择「AI 全局分章」后，按真题重点和先修关系编排章节，再把散落在不同目录里的页面和题目逐一归入考点。中断后可更换索引模型，再选「重新分章 → AI 全局分章」续跑。
2. 在首页标注最多 5 个概念的熟悉程度。系统结合每日时间和考期调整讲解深度。进入考前 3 天，紧急模式优先展示核心概念链和模考入口。章节下方标明还缺哪些资料。
3. 在课程顶栏选择「期末冲刺」或「常态精学」。冲刺优先复习先修知识和高分考点，精学分三段展开。打开课堂的「调整学习计划」，填写考试日期、剩余可用小时、基础、目标和想优先解决的问题。计划按课程保存在本机。
4. 先读离线讲义并查看原页。使用 AI 时，所选模型会收到本课计划、相关摘录、题目、近期错答和课堂对话。可以连续追问，时间变化时点「保存并让 AI 调整讲解」。随堂抽查按需出题，出题失败时仍能阅读讲义、使用已保存的抽查题或换成题库原题。
5. 新课程默认为自由模式，卡住时可以看讲义、请 AI 提示或直接查看解法。选择严格模式后，先看两级提示才能揭晓。四档自评和错因用于调整后续讲解。独立闭卷掌握另行核验。打开完整原页后，同页保留题会失去未见资格。

## 从今天的第一题开始

| 想做什么 | 打开哪里 |
| --- | --- |
| 课前只有十分钟 | 在「今天」选 **10 分钟**，优先处理到期的补救任务和复习卡。时间充裕时可选 30、60 或 120 分钟。 |
| 安排一周的复习 | 填考试日期和每日可用时间，查看跨课分配与日历。计划结合考频、来源、题分、遗忘风险和重复失误排序。可在同一优先组内调整顺序。 |
| 想懂思路，又怕看到答案 | 在「复习 → 分步刷题」先读题、找关键词、说直觉，再推导、判分和整理考场表述。 |
| 总是把猜对当作会了 | 在「刷题与复习」先标把握，再对照自己的作答、标答和原页。猜对、看过提示、开卷或提前揭晓都会影响独立回忆记录。 |
| 错题反复出现 | 从「知识图谱」查看薄弱前置、T0 红牌与记忆卡遗忘记录，沿关联路径回到原文。用速查表导出 A4 索引。 |
| 想完整演练一次考试 | 在「模拟考试」选择开卷或闭卷，计时、标记和续答。闭卷屏蔽学习辅助。交卷默认本地批改文字，照片转写和模型辅助需另行选择。 |

### 读懂自己的数据

**考前预计留存率**估算的是从现在到考试不再复习时，已练卡片还能记住多少。整套准备度还把未练卡计入分母。没有可用预测时显示「—」。和覆盖量放在一起看，才能判断该拓展新题还是回头巩固。

**校准偏差**等于作答前把握减去实际正确率。正值表示容易高估自己。结合平均用时与样本数，可以区分「会做但慢」和「答得很快却经常出错」。本机 FSRS 拟合只在训练和验证结果都有改善时启用，保留原评分。

**红牌清除**要求连续两次独立闭卷答对同一道 T0 原题，复测至少间隔 4 个实际小时。跨午夜或切换冲刺模式都不会缩短间隔。符合条件的选择题复测会重排选项，再映射回原标答判分。

| Parchment 分步精讲 | Crystal 作答核对 |
| --- | --- |
| [![只显示当前提示的分步精讲](docs/assets/shot-tutor.webp)](docs/assets/shot-tutor.webp) | [![周长题中自己的作答、参考答案与校准偏差](docs/assets/shot-practice.webp)](docs/assets/shot-practice.webp) |

## v6.0 从一道错题回到讲义

1. 在「分步练习」打开**演草纸**，可以在白纸上推导，也可以沿题图批注。笔迹与撤销记录仅存当前浏览器，画多少笔都不会提交作答或改动排期。
2. 点 `[Circuit Notes.pdf p.2]` 这样的引用，或在判分后点**核对原文页**。框选 PDF 的公式、插图或一段正文，做成摘录卡或图像遮挡卡。复习后能跳回选区，从原页也能打开关联卡片。
3. 打开「到期闪卡 → 图像遮挡制卡」，可直接粘贴或选择 PNG/JPEG。选**全遮猜一**或**遮一猜一**，每个框单独进 FSRS。填了答案的区域会核对输入，留空的区域由你看图自评。离开输入框后按 **空格** 翻面、**0–5** 评分。直接揭晓或核对失败不会记成独立答对。
4. 在「知识图谱 → 错题溯源」选择薄弱点，对照公式、适用条件、真题与失误。沿先修分支切换章节，直接开始**补链练习**、**3 分钟救急**或**15 分钟巩固**。推测的关联单独标为「参照」。

| 在原页框选分压公式 | 为每个遮挡区域设定答案 |
| --- | --- |
| [![电路讲义的 PDF 原页和选区](docs/assets/shot-pdf.webp)](docs/assets/shot-pdf.webp) | [![预览遮挡位置和独立核对标签](docs/assets/shot-occlusion-editor.webp)](docs/assets/shot-occlusion-editor.webp) |
| [![练习题下方的演草纸](docs/assets/shot-scratchpad.webp)](docs/assets/shot-scratchpad.webp) | [![错题背后的公式、条件与相关真题](docs/assets/shot-graph.webp)](docs/assets/shot-graph.webp) |

**通勤时先听问题，再给自己几秒回忆。** 在「课程与数据 → [通勤速听](docs/assets/shot-brief.webp)」选当前课程或今日已到期卡片。素材充足时生成约 3–5 分钟的提问、留白、答案与易错提醒，素材少时生成短版。可下载带出处的 Markdown，或把纯文本交给离线朗读器。原文保留资料语言。网页按中英文段落选择浏览器标记为本地的语音，缺少对应语音时可下载脚本。听完不会产生评分。

```sh
naiwa-coach audio_brief -c Orbit --source course --lang zh -o audio_brief.md
naiwa-coach audio_brief -c Orbit --source today --lang zh --format txt
```

**导出到 Anki** 时，牌组统一为 `NaiWa Coach::<课程名>`。每个[遮挡目标](docs/assets/shot-occlusion.webp)对应一条普通笔记，正反面分别附图。全遮模式翻面只揭当前区域。原课程保留制卡坐标和复习历史，导出文件请按私有资料保管。

## 导入讲义与真题

Windows 桌面端用「选择文件夹」绑定原目录，日后可同步更新。拖入资料、多选文件和浏览器选择文件夹会创建本机副本，原件修改后请重新添加。预览时检查遗漏、重复、加密或损坏的文件，再确认课程与优先级。真题和必考范围标为 T0，普通讲义标为 T1，补充阅读标为 T2。题卷和答案卷可以分别选择。封存试卷只有显式选择识别后才交给视觉模型。

```sh
naiwa-coach ingest_preview ./notes
naiwa-coach ingest ./notes -c Workshop --template stem_formula --mode closed
naiwa-coach issues -c Workshop
naiwa-coach sync -c Workshop
naiwa-coach search "面积" -c Workshop
naiwa-coach priority_queue -c Workshop --energy minimum --json
naiwa-coach cheatsheet -c Workshop --mode open --format html > study-sheet.html
```

理工公式可用 `stem_formula`，规则流程可用 `domain_anchor`。支持 PDF、DOCX、PPTX、Markdown、TXT、CSV、JSON。多目录可用 `ingest lectures exercises -c Workshop`。同步保留历史引用，对课内相同内容去重。`--verify-hash` 逐文件复核。默认跳过超过 50 MiB 的文件和不足 300 字符的短日志。

只导入有权处理的资料，资料目录与学习库分开。可参照 [Orbit 题库](cram_coach/demo/Orbit/questions.md) 编写 Markdown，原文旁还可以放配套的分页图片。

```md
## 第 8 页
锚点：面积 = 长 × 宽
题目：3 × 4 = ?
答案：12
解析：数三排，每排四个单位格。
```

临时遇到好题，在输入框外按 **Ctrl+V**，先预览文字或 PNG/JPEG，再确认收录到当前课程。填写参考答案可以同时生成自测题。剪贴板不会在后台被轮询。需要识图时单独选择「截图解题」。

## 在手机上离线刷题

<table>
<tr>
<td width="28%"><img src="docs/assets/shot-pocket.webp" width="260" alt="手机离线选择题，已有一条待同步"></td>
<td width="28%"><img src="docs/assets/shot-pocket-review.webp" width="260" alt="揭晓后对照标答，底部单手评分"></td>
<td valign="top">

1. 电脑运行 `naiwa-coach serve --lan --cert chain.pem --key key.pem`。证书需受手机信任并匹配访问地址，私钥留在电脑。在「手机配对」中查看地址和六位 PIN，手机连接同一可信网络后打开。
2. 选择课程，等今日题包保存完成。作答后揭晓，用下方按钮评分，或左滑记未答出、右滑记答对。尚未发送的记录可撤销。
3. 回到同一局域网，打开口袋复习并检查待同步数归零。重传用 `event_id` 去重，电脑只记一次。

</td>
</tr>
</table>

**局域网配对需要 HTTPS。** 要在断网后重新打开，请固定访问地址、端口和浏览器，联网打开一次并检查离线准备状态。

在「自制」里复习已到期的摘录和遮挡卡。每课题包最多收录 48 张自制卡，编码后的图片合计上限 8 MiB。超出的卡留在桌面。手机接收合成卡面。演草笔迹与遮挡层不会发给视觉服务。电脑新开的闭卷锁要等手机重连后才能生效。

题包、作答和待传进度保存在设备浏览器中。同步传送核对结果、时间、把握和关联标识，输入的原文留在手机上。同步前请保留站点数据。整库恢复可能让待传进度失去对应关系，遇到隔离记录可先从手机导出留存。

## 学习库与隐私

- **存储位置**　新用户默认使用 `~/.naiwa-coach`。新目录还没有 `study.sqlite` 且原 `~/.cram-coach` 存在时沿用旧库。两边都有库时优先新库，可用 `--data-dir` 指定。Windows 设置页新保存的 API 密钥由当前用户的 DPAPI 保护。SQLite、缓存、课程导出、手填的密钥和原有明文副本仍需妥善保管。
- **课程与数据**　可以改名、归档或在删除后 7 天内撤销。时间机器保留主机当天及前六个自然日的快照。恢复整库会替换**所有课程**并清理旧草稿，完成后可一键撤回。先同步手机，另存异盘备份。
- **资料带走**　用 `.naiwa` 分享一门课。迁移原文、媒体与更完整的学习历史时使用便携备份，并另存原始资料。备份不包含模型配置和缓存。
- **判分边界**　主观题按要点比对，可能漏掉同义改写、复杂否定或部分正确。遇到争议请回看原页，核验生成的解释和变式。留存率无法替代考试成绩。

### 选择模型与检索方式

基础学习可保持离线。在「设置 → AI 老师」选择服务并检查对话去向。在「高级设置」查看任务与角色覆盖、检索与索引或连接管理。`naiwa-coach doctor` 可以检查本机命令。主动测试连接可能访问选定服务。

「在线服务」提供八个预设、自定义 OpenAI 兼容接口和自定义 Anthropic 兼容接口。「这台电脑」可重新扫描本机工具，查看安装和登录步骤。除原有工具外，支持 Gemini CLI、Qwen Code、OpenCode、Aider 和 Kimi CLI。

| 选择 | 数据去向 |
| --- | --- |
| 全文检索、本地判分、FSRS 拟合 | 在本机完成，无需外部模型。 |
| 自动发现本机 Ollama | 仅探测回环地址上的已安装模型，不会自动下载。 |
| 法条/规范时效核查 | 本机识别引用。逐条同意后只查询法规名称或国标编号，条号和年份在本机比对。可按课程选择「按课件旧版考纲」。 |
| 识图和手写诊断 | 支持图片输入的连接默认开启识图，可在设置中关闭。选中「检查我的手写步骤」可让模型对照原图找出第一处错误。封存试卷需要另行授权。 |
| 兼容 API | 显式填写端点、模型和所需密钥。密钥与端点绑定。启用的任务可能发送提问、作答、课程片段或所选图片。 |
| 本机 CLI | 终端程序可能把内容转发到登录的服务。使用可信程序，核对账号和权限。 |
| 外部嵌入服务 | 需单独指定嵌入模型。搜索面板每次单独授权，查询词、范围或地址改变后失效。外部检索可能涉及课程片段。只用全文检索可关闭嵌入。 |

只在自己的可信设备上使用工作台。避免将桌面接口暴露到公网。`NAIWA_COACH_*` 环境变量按字段优先于兼容的 `CRAM_COACH_*`。

## 快捷键与外观

**Ctrl+K** 搜索课程、原页或命令，输入 `> ` 只查命令。**Alt+1、Alt+2、Alt+3** 依次打开今天、课程和复习。**Esc** 关闭当前层，支持的输入框用 **Ctrl+Enter** 提交。刷题时用空格推进或翻面，揭晓后按 **0–5** 自评。「设置 → 通用外观」可切换四套主题、舒适或紧凑密度、提示音和动效。

## 接入智能体与本地开发

在「设置 → 高级设置 → 开发者与自动化」可复制给 AI 助手的接入指令，或切换到开发者模式。通过 `naiwa-coach mcp` 启动本地 stdio 服务。[智能体指南](AGENT_GUIDE.md) 提供门控、排程和写入示例，[配套技能](skills/cram-coach/SKILL.md) 沿用原目录。

```json
{"mcpServers":{"naiwa-coach":{"command":"naiwa-coach","args":["mcp"]}}}
```

在仓库根目录安装开发依赖，重新构建随 Python 包分发的静态资源，运行验收。

```sh
python -m pip install -e ".[dev]"
cd web
bun install --frozen-lockfile
bun test
bun run build
cd ..
ruff check .
python -m pytest -q
python tests/audit_release.py
```

使用 `python -m pytest -q -s tests/test_course_scale.py` 可复测合成大课的冷启动耗时、各接口 40 次暖缓存读取的 P95、JSON 大小和 SQL 查询计划。样本共 20 个文件、1,000 页、2,000 道题。前端构建完成后，在带 Playwright 和 Chromium 的环境中运行 `python tests/browser_study_modes.py`，可用临时学习库和两种本机模拟接口验收课堂与目录。

在装有 Playwright 和 Chromium 的环境中运行 `python tests/browser_wave2.py`、`python tests/browser_pocket.py`，不同后端解释器可用 `--python` 指定。`python tests/capture_readme.py --output ./gallery` 使用临时学习库和内置示例课生成 2 倍分辨率截图。新增的 5 个 `tests/browser_wave3*.py` 脚本覆盖画布、PDF、错题溯源、速听和离线恢复，均使用临时合成数据。HTTPS 用例还需要浏览器测试环境中的 `cryptography`。命令、复测数据与限制见 [Wave 3 交接](docs/WAVE3_HANDOFF.md)，历史说明见 [Wave 1](docs/WAVE1_HANDOFF.md) 和 [Wave 2](docs/WAVE2_HANDOFF.md)。

## 致谢

视觉参考包括 [Obsidian Prism](https://github.com/RMvdesi/obsidian-prism)、[Codex Prism](https://github.com/XiGuaOhh/codex-prism) 与 [Transitions.dev](https://transitions.dev/)。四套配色、界面层级与动效均独立实现。

[ZhehanLiu0916](https://github.com/ZhehanLiu0916/final-exam-review-skill) 提供学情摸底、精讲、微测和分阶段时间表的设计参考。[asukaneko](https://github.com/asukaneko/university-final-review-skill)（MIT）启发了跨学科讲解、考频分级与主动回忆。[Fy1ng](https://github.com/Fy1ng/FinalExam-Reviewer-SKILL) 仅参考先修排序、完整性检查与置信度分级的抽象思路。三者均未复制源码、模板或提示词。离线公式使用 [KaTeX](https://katex.org/) 0.19.1（[MIT 许可](cram_coach/static/vendor/katex/LICENSE)）。

教学设计借鉴 [ZeKaiNie/universal-examprep-skill](https://github.com/ZeKaiNie/universal-examprep-skill)（MIT），引导式学习与配置交互参考 [HKUDS/DeepTutor](https://github.com/HKUDS/DeepTutor)（Apache-2.0）。前端参考与署名见 [NOTICE](NOTICE)。本项目使用 [MIT](LICENSE) 许可。
