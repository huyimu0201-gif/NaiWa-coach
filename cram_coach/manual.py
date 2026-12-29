"""Bilingual in-app guide and read-only runtime metadata."""

from pathlib import Path

from . import local_tools, providers
from .providers import cli


def _section(id_, title, summary, keywords, route_target, *items):
    return dict(
        id=id_,
        title=title,
        summary=summary,
        keywords=keywords.split(),
        route_target=route_target,
        items=[dict(title=heading, body=body) for heading, body in items],
    )


SECTIONS = (
    _section(
        "getting-started",
        "快速上手与日常学习流",
        "导入一门课程，从今天的计划开始，学完一节就复习对应内容。",
        "导入 今天 问老师 分步课堂 复习 课程 期末冲刺 深度学习",
        "dashboard",
        (
            "今天",
            "选择课程，设置考试日期和可用时间。打开今日计划，按顺序先处理到期复习，再学新小节。首次使用可以先试示例课程。",
        ),
        (
            "问老师",
            "选一个考点，在同一条对话里提问、看提示或请老师出一道题。可以折叠旧讲解，保留未交答案。遇到引用时点开原页核对。时间紧可选期末冲刺，需要系统推导时选深度学习。",
        ),
        ("复习", "从到期卡片开始，先独立回忆，再翻面比对、自评。错题可按错因重练。"),
        (
            "课程",
            "在课程中导入课件或题库，确认导入台账、章节和原页。扫描件可在识图解题中处理。可在课程管理中导出、归档或恢复课程。",
        ),
    ),
    _section(
        "ai-teacher",
        "AI 奶蛙引擎与灵动岛",
        "按任务查看实际使用的提供方，在输入框旁确认下一条消息的去向。灵动岛显示长任务进度。",
        "AI 奶蛙 灵动岛 本地讲义 在线服务 CLI 自由追问 停止",
        "tutor",
        (
            "选择讲解方式",
            "本地离线讲义从已导入资料提炼要点。切到 AI 讲解后，按设置分发给在线服务或本机工具。本机 CLI 在这台电脑启动，所用模型可能仍需联网。",
        ),
        (
            "自由追问与快捷操作",
            "在讲解或原页中划选看不懂的内容，将选区引用带入提问框。可以让它换个说法、举例、解释条件，也可以继续输入自己的问题。点引用回到原页。",
        ),
        (
            "停止与切换",
            "生成过程中可点停止；下一轮可以继续追问或切回本地讲义。更换模型或任务覆盖时，到设置中的 AI 老师检查实际生效路由。",
        ),
    ),
    _section(
        "recall",
        "随堂练习与记忆巩固",
        "用随堂抽查查漏，用六档自评安排间隔复习，再针对错因练习。",
        "随堂抽查 做题台 FSRS 间隔重复 错题攻坚 薄弱路径 速查表",
        "practice",
        (
            "随堂练习与独立核验",
            "先作答，再核对依据。卡住时可以逐级看提示或回看原页。想验证独立作答能力时，隔一段时间回做原题。",
        ),
        (
            "六档自评",
            "翻面后按实际回忆选 0 不会、1 做错、2 蒙对、3 不确定、4 基本掌握或 5 熟练。FSRS 按回忆结果安排下次复习。",
        ),
        (
            "错题攻坚与薄弱路径",
            "在复习中按错因定位题目，也可从图谱追到前置考点。先补最早卡住的一节，再做后续题检查是否掌握。",
        ),
        (
            "速查表",
            "从课程分享或搜索打开速查表。开卷时按页找资料，闭卷时查错题和关键内容，可下载 A4 HTML 或 Markdown。",
        ),
    ),
    _section(
        "knowledge-map",
        "知识图谱与章节思维导图",
        "沿先修关系回看知识缺口，用章节导图浏览和导出课程结构。",
        "知识图谱 先修 错题溯源 薄弱路径 导图 Mermaid Markdown",
        "graph",
        (
            "先修关系",
            "打开知识图谱，点节点查看核心结论和来源。沿先修连线判断应该先补哪个考点。",
        ),
        (
            "错题溯源与薄弱路径",
            "在错题溯源中选错题或薄弱考点，逐节点核对公式、适用条件和出处。点来源可打开对应原页，再从薄弱路径开始补练。",
        ),
        (
            "横向章节导图与导出",
            "切到章节思维导图后展开章节，横向查看同一章的考点，可复制章节 Markdown 留存。导出 PNG 时请在流程图中切回图形视图。",
        ),
    ),
    _section(
        "tools-and-pocket",
        "更多工具与手机口袋版",
        "按学习场景打开专项工具，也可以把到期复习带到手机。",
        "模拟考场 识图解题 学情记忆 认知透镜 音频简报 通勤速听 专注计时 手机 局域网",
        "library",
        (
            "模拟考场与识图解题",
            "在模拟考场选择范围和开闭卷方式，完成后提交核分。题目只有图片时，可在识图解题上传，确认识别出的题干、条件和步骤后再存为错题。",
        ),
        (
            "学情记忆与认知透镜",
            "在学情记忆查看反复出现的错因。认知透镜可从不同角度拆解同一个考点，帮助发现遗漏的条件。",
        ),
        (
            "音频简报与专注计时",
            "在课程的通勤速听中选择当前课程或今日到期，查看可朗读和跳过的条数。使用系统本地语音播放或下载脚本。需要专注时在工作区工具中打开计时。",
        ),
        (
            "手机口袋版与局域网配对",
            "先确认电脑以局域网模式启动。电脑和手机加入同一个可信局域网，用手机扫描二维码并输入配对码。等待快照缓存完成后再尝试离线复习，回到同一电脑地址后同步。设备页分列本课和全部待发，只有未发送的记录可以撤销。",
        ),
    ),
    _section(
        "settings-and-backup",
        "设置、双模式 MCP 与本机数据备份",
        "确认模型路由、资料权限和数据目录，按需要配置自动化与备份。",
        "设置 路由 数据目录 隐私 MCP 开发者 自动化 备份 快照 恢复",
        "settings",
        (
            "AI 路由与资料权限",
            "高级设置的任务覆盖优先于默认模型。查看教学、识图、整理、评分的生效提供方和状态。资料能否发送也取决于本次操作和资料隐私设置。",
        ),
        (
            "MCP 小白一键接入",
            "在高级设置的开发者与自动化中复制接入指令，交给可信的 AI 客户端配置，再测试本地连接。",
        ),
        (
            "MCP 开发者模式",
            "复制本机 stdio 启动配置或使用 naiwa-coach mcp。连接后先调用 list_courses 核对数据目录。设置中的连接测试只检查本机服务。",
        ),
        (
            "本机数据目录与备份",
            "数据目录包含课程数据库、学习记录、配置及本地备份。用课程与数据创建单课或整库快照并保存到其他位置。恢复前核对目标库和快照范围。",
        ),
    ),
    _section(
        "shortcuts-and-help",
        "全部快捷键与常见排障",
        "快捷键会随当前页面、弹层和输入焦点变化。",
        "快捷键 Ctrl Command Alt 空格 Esc 排障 数据库 连接",
        "dashboard",
        (
            "工作区导航和搜索",
            "Ctrl+K 或 Ctrl+/ 打开搜索与命令，macOS 可用 Command。Alt+1 到今天，Alt+2 到问老师，Alt+3 到复习，Alt+4 到课程。F1 打开手册。Esc 关闭最上层弹窗或退出专注显示。",
        ),
        (
            "练习、模考和闪卡",
            "空格在允许时推进练习或翻开到期闪卡。翻开后按 0 到 5 自评。模考中用 [ 和 ] 切上一题或下一题。",
        ),
        (
            "编辑与提交",
            "工作区空白处用 Ctrl+V 快速收录。支持的作答或收录框可用 Ctrl+Enter 或 Command+Enter 提交。追问框可用 Enter 发送、Shift+Enter 换行。演草纸用 Ctrl/Command+Z 撤销，Ctrl/Command+Shift+Z 或 Ctrl/Command+Y 重做。",
        ),
        (
            "键盘操作与口袋复习",
            "Tab 和 Shift+Tab 移动焦点。选项卡及选择列表可用方向键，支持的列表可用 Home 和 End。遮挡区域编辑时可用方向键移动。口袋复习按当前提示用 Enter 核对、方向键或数字自评，Ctrl/Command+Z 撤销最近一笔。",
        ),
        (
            "常见排障",
            "像是打开了空库时，先核对数据目录。提示没有题目时，检查导入台账及扫描页。AI 无响应时检查任务覆盖、密钥或 CLI 登录，再做连接测试。手机不同步时核对配对地址、电脑所用学习库和网络。备份失败时检查磁盘空间和目录权限。",
        ),
    ),
)


EN_SECTIONS = (
    _section(
        "getting-started", "Getting started", "Import a course, choose a goal and start with Today.",
        "plan import courses notes schedule OCR", "dashboard",
        ("Today", "Set the exam date and available time. Start with due reviews or try the sample course."),
        ("Ask the teacher", "Choose a topic. Ask a question, request a hint or try one problem in the same thread. Collapse a long explanation without losing your answer. Open citations to check the page."),
        ("Review", "Recall before revealing the answer. Rate what you remembered and retry missed questions."),
        ("Courses", "Import slides or questions and check the outline. Compare OCR drafts with the original before confirming. Archive, export or restore a course here."),
    ),
    _section(
        "ai-teacher", "Teacher and NaiWa engine", "Check the destination beside the input. The island shows long-running tasks.",
        "AI local online CLI selection follow-up cancel", "tutor",
        ("Choose a route", "Local notes use imported material. AI requests follow the selected provider. A local CLI may still send data online."),
        ("Ask a follow-up", "Select text in an explanation or on a source page to quote it in your question. Ask for another example or check a condition."),
        ("Stop or switch", "Stop the current request and wait for confirmation before continuing. Check task overrides in Settings or switch to local notes for this course."),
    ),
    _section(
        "recall", "Recall and spaced review", "Practice with hints and verify later without assistance.",
        "FSRS review recall weak links study sheet", "practice",
        ("Practice", "Answer before checking hints or the source. Return to a new problem later for an independent check."),
        ("Self-rating", "Use 0 for no recall, 1 for incorrect, 2 for a guess, 3 for unsure, 4 for mostly correct or 5 for fluent. FSRS schedules the next review."),
        ("Weak links", "Review the cause of an error and trace its prerequisites in the knowledge map."),
        ("Study sheet", "Open from course sharing or search. Choose open or closed book and download A4 HTML or Markdown."),
    ),
    _section(
        "knowledge-map", "Knowledge map and chapter map", "Follow prerequisites and export a diagram.",
        "Mermaid Markdown PNG graph source", "graph",
        ("Prerequisites", "Choose a node to inspect the key idea and its sources."),
        ("Trace mistakes", "Check the formula and its conditions at each step. Open the cited page and retry the earliest weak topic."),
        ("Export", "Expand chapters to copy Markdown. In Mermaid, switch from Source to Diagram before exporting a PNG."),
    ),
    _section(
        "tools-and-pocket", "Tools and pocket review", "Use course tools or take a review queue offline.",
        "mock exam image memory lens audio timer phone LAN", "library",
        ("Exams and images", "Choose the scope and book policy before starting a timed exam. For a photographed problem, check the recognized text before saving a mistake."),
        ("Memory and lenses", "Check recurring mistakes in memory. Use a lens to approach a topic from a different angle."),
        ("Audio and focus", "Select a course or today's reviews, check skipped items and play with a system voice or download the script. Start a timer from workspace tools."),
        ("Pair a phone", "Check that LAN mode is enabled first. On a trusted network, scan the code and enter the pairing code. Cache a snapshot before going offline. Reconnect to the same address to sync. Check pending counts for this course and device. Only unsent events can be undone."),
    ),
    _section(
        "settings-and-backup", "Settings, MCP and backups", "Check routing, permissions and the local data folder.",
        "privacy model settings snapshot restore MCP stdio", "settings",
        ("AI routes", "Task overrides take priority. Check the active provider and the sharing permissions before sending material."),
        ("Connect MCP", "Copy setup instructions from Developer and automation to a trusted client and test the local connection."),
        ("Developer mode", "Copy the stdio configuration or run naiwa-coach mcp. Call list_courses to check the library. Use the current scope_id and card_version for versioned reviews."),
        ("Backup", "Save a course or library snapshot to another location. Check the target before restoring. A retry preserves damaged archives in quarantine."),
    ),
    _section(
        "shortcuts-and-help", "Keyboard shortcuts and troubleshooting", "Shortcuts depend on the active view and focus.",
        "F1 Ctrl+/ Ctrl+K Alt+1 Alt+2 Alt+3 Alt+4 Esc Tab [ ]", "dashboard",
        ("Navigation", "Use F1 for help, Ctrl+K or Ctrl+/ for search. Alt+1 opens Today, Alt+2 Ask the teacher, Alt+3 Review and Alt+4 Courses. Esc closes the top layer."),
        ("Practice", "Space reveals a card. Rate with 0 to 5. In exams use [ and ] for previous and next."),
        ("Editing", "Ctrl+V opens capture outside an editor. Use Ctrl+Enter in supported forms. In chat use Enter to send and Shift+Enter for a new line. Undo with Ctrl+Z and redo with Ctrl+Shift+Z or Ctrl+Y on the scratchpad. On macOS use Command."),
        ("Keyboard and pocket", "Tab and Shift+Tab move focus. Use arrow keys in lists and to move an occlusion. In pocket review, Enter checks the answer and Ctrl+Z undoes a pending rating."),
        ("Troubleshooting", "For missing data check the library path and import log. Check the active model and CLI sign-in if AI is unavailable. Check pairing and connectivity before syncing, and free space and permissions before retrying a backup."),
    ),
)


_TASKS = dict(
    teaching="tutor_live", vision="vision_solve", organizing="index", grading="grade"
)
_NAMES = {
    "offline": "本地离线引擎",
    "openai": "OpenAI 兼容服务",
    "anthropic": "Anthropic",
    "local": "Ollama",
    "cli": "自定义 CLI",
    "codex": "Codex CLI",
    "claude": "Claude Code",
    "agy": "Antigravity",
    "doubao": "豆包 CLI",
    "gemini": "Gemini CLI",
    "qwen": "Qwen CLI",
    "opencode": "OpenCode",
    "aider": "Aider",
    "kimi": "Kimi CLI",
}


def _route_status(route, values, conf):
    if route == "offline":
        return "offline"
    if route == "openai" and not providers._key(conf, values["base_url"]):
        return "missing_api_key"
    if route == "anthropic" and not providers._anthropic_key(
        conf, values["anthropic_url"]
    ):
        return "missing_api_key"
    if route in providers.HTTP_URLS:
        return "untested"
    command = conf.get("cli", {}).get("command") if route == "cli" else route
    if not isinstance(command, str) or not command:
        return "tool_unavailable"
    try:
        cli.executable(command, values.get(route + "_path", ""))
    except (cli.Failed, OSError, ValueError, RuntimeError):
        return "tool_unavailable"
    return "untested"


def runtime_summary(data, mcp_check):
    """Report effective routes without a model request or a connection test."""
    routes = {}
    try:
        conf = providers.config(data)
        values = providers._settings(conf)
    except (OSError, ValueError, KeyError, TypeError):
        values = None
    for task, action in _TASKS.items():
        if values is None:
            routes[task] = dict(
                provider_id="offline",
                provider=_NAMES["offline"],
                mode="完全离线",
                status="invalid_settings",
            )
            continue
        route, _ = providers.route_for(values, action)
        disabled = task == "vision" and not values["vision"] and route != "offline"
        if disabled:
            route = "offline"
        mode = (
            "完全离线"
            if route == "offline"
            else "在线服务"
            if route in ("openai", "anthropic")
            else "本机工具"
        )
        routes[task] = dict(
            provider_id=route,
            provider=values.get(route + "_name") or _NAMES.get(route, route),
            mode=mode,
            status="disabled" if disabled else _route_status(route, values, conf),
        )
    info = local_tools.mcp_info(data)
    return dict(
        ai_routing=routes,
        local_data_directory=dict(
            path=str(Path(data).expanduser().resolve()),
            purpose="存放课程资料、学习记录、配置和本机备份。",
            read_only=True,
        ),
        mcp=dict(
            transport="stdio",
            tool_count=info["tools"],
            status=mcp_check.status(),
        ),
    )


def get(data, mcp_check, language="zh"):
    english = language == "en"
    summary = runtime_summary(data, mcp_check)
    if english:
        modes = {"完全离线": "Offline", "在线服务": "Online service", "本机工具": "Local tool"}
        for route in summary["ai_routing"].values():
            route["mode"] = modes[route["mode"]]
            if route["provider_id"] == "offline":
                route["provider"] = "Offline engine"
        summary["local_data_directory"]["purpose"] = "Courses, study history, preferences and local backups."
    return dict(
        language="en" if english else "zh-CN",
        sections=EN_SECTIONS if english else SECTIONS,
        runtime_summary=summary,
    )
