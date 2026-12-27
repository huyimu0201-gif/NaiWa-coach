# NaiWa Coach v6.3.0

**打开就能学，想听讲解时再连接 AI。** 新版封面把「NaiWa Coach · 你的专属学习私教」放在第一眼能看到的位置。空白学习库直接进入首页，省去六步向导。没有课件时，点封面下方的离线示例课，就能读 Atlas 讲义、答随堂题、查看反馈。

[下载 Windows 桌面版](https://github.com/huyimu0201-gif/NaiWa-coach/releases/download/v6.3.0/NaiWa-Coach.exe) · [使用手册](../使用手册.md) · [English overview](../README.md)

![Windows 桌面版的新版奶蛙封面与离线示例课入口](assets/welcome-v63-zh.jpg)

## 带上课件开始复习

- 在首页、课程库新建和课程详情追加资料时，都可以拖入文件或文件夹，多选 PDF、PPTX、DOCX，或直接点「选择文件夹」。
- Windows 桌面版的文件夹选择器可绑定原目录，方便以后同步。拖入资料、多选文件和浏览器导入的文件夹会在本机创建副本。原件有更新时，请重新添加。
- 导入新课后再选考试时间和目标。可以抓重点及格、系统复习冲高分，或直接刷题。还没定考期就点「跳过，直接开看」。
- 在错题和复习中点「分享给 AI」，可复制题目、作答和相关提示。复制不会自动发送。粘贴前请检查个人信息和题目内容。

## 需要 AI 老师时

「设置」按 AI 老师、学习与资料隐私、设备同步、通用外观和高级设置分组。阅读、关键词检索和基础复习无需配置 AI。手机配对可稍后单独完成。

- **在线服务**支持 DeepSeek、豆包、通义千问、Gemini、OpenAI、Claude、OpenRouter 和 Groq。模型可留空自动选择、从推荐列表点选或手动输入。服务商可能按用量收费。
- **这台电脑**提供安装与登录指引，可重新检测已安装的工具。连接失败时可按提示重新登录或更换服务，讲义和学习记录仍可使用。
- **数据去向**可在连接页查看。课程和学习记录保存在本机。请求在线讲解或 AI 分章时，相关提问、作答或资料片段会交给所选服务处理。电脑上的工具也可能调用在线服务。

![AI 老师连接页与通义千问模型推荐列表](assets/teacher-v63-zh.jpg)

### 高级设置

「任务与角色覆盖」逐项显示「跟随全局设置」或「已单独设置」，可一次恢复为全局设置。检索与索引保留本地词表和语义检索选项，未安装 Ollama 也能使用内置关键词检索。

「开发者与自动化」提供「小白一键接入（推荐）」和「开发者模式」。可以复制接入指令交给可信助手，也可自行配置 MCP 并测试 `list_courses`。接入指令包含本机程序路径，分享前请核对。

## 安装与升级

升级前同步手机、导出学习库备份并关闭旧版。使用自定义数据目录时，启动新版请沿用原目录。已有课程可继续使用「今天」「课程」「复习」，保留题核验、跨章盲测、补救队列、七类错因和三级 `.naiwa` 课程包继续可用。

**Windows x64**　下载 `NaiWa-Coach.exe` 后双击运行。桌面版使用 WebView2 Runtime 和 .NET Framework 4.8，已包含 Python。

**Python 3.11 及以上**　推荐下载 wheel，在虚拟环境内从下载目录执行以下命令。浏览器版已包含前端，原生 Windows 窗口随 EXE 提供。需要自行构建时可下载 Python 源码包。

```sh
python -m pip install --upgrade ./naiwa_coach-6.3.0-py3-none-any.whl
naiwa-coach serve
```

## SHA-256 校验表

| 发行文件 | 字节 | SHA-256 |
| --- | ---: | --- |
| [`NaiWa-Coach.exe`](https://github.com/huyimu0201-gif/NaiWa-coach/releases/download/v6.3.0/NaiWa-Coach.exe) | 28,044,557 | `D0253B005DE1822E9DE954FAD892BE657D5EFABCB724393273B76A595F70FE08` |
| [`naiwa_coach-6.3.0-py3-none-any.whl`](https://github.com/huyimu0201-gif/NaiWa-coach/releases/download/v6.3.0/naiwa_coach-6.3.0-py3-none-any.whl) | 3,800,322 | `ED8E8B5FDE7942AA90BE1ABDEC35D5BDF922D6FF69A658B9D3E859BA8B31567C` |
| [`naiwa_coach-6.3.0.tar.gz`](https://github.com/huyimu0201-gif/NaiWa-coach/releases/download/v6.3.0/naiwa_coach-6.3.0.tar.gz) | 3,914,491 | `D034562EB1C112D81920E2B30A92A8080DD16E5E96C5BB6111DF553718F83225` |

以上三项均为本次上传的附件。GitHub 自动生成的 Source code 归档另行提供。请按文件全名核对，在 PowerShell 中可运行以下命令。

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath .\NaiWa-Coach.exe, .\naiwa_coach-6.3.0-py3-none-any.whl, .\naiwa_coach-6.3.0.tar.gz
```
