# 飞书 × Codex

把本机 Codex 接到飞书。一个人可以从一个助手起步，也可以用一句话设计一支团队。角色数量由配置决定，多个角色可以共用一个飞书应用，或分别绑定不同应用。

**先试用**　[个人助手](examples/personal.json) · [同一应用的三人团队](examples/team.json) · [多应用开发流程](examples/engineering.json)  
**深入配置**　[应用和模型](docs/configuration.md) · [任务和审批](docs/workflows.md) · [本地维护](docs/maintenance.md)

## 快速开始

准备 macOS 或 Linux、Node.js 22.13 及以上、npm、Python 3 和一个可用的飞书自建应用。需要开发工作树时另装 Git。默认使用本机已登录的 ChatGPT 账号，程序不分发账号、登录文件和 API 密钥。

```sh
npm ci
npm run check
node_modules/.bin/codex login status
npm run bot -- init personal
```

如果尚未登录，使用 `node_modules/.bin/codex login`。已有应用时，把应用的 App ID、App Secret 填入本机 `~/.feishu-codex-bot/credentials.env` 中的对应空行。密钥留在项目外。新建应用、消息事件、卡片回调与权限见[飞书接入](docs/configuration.md#飞书接入)。

```sh
npm run bot -- doctor
npm start
```

在应用所有者的私聊发送 `/ping`，再发 `/codex`。卡片会留在当前会话。修改模型、推理强度和速度时可以多选角色，一次提交，下轮生效。把选项改回“跟随 Codex 默认值”即可移除覆盖。

## 让 AI 设计团队

**新安装**时可用以下两步代替 `init personal`，完整名单不会追加额外的默认角色。

```sh
npm run bot -- init ai "需要选题、资料搜集、撰稿、校对和排版五个岗位，按顺序协作"
npm run bot -- init apply
```

第一步只在实例目录生成 `initial-roles.json`，可以手改。第二步确认启用。每个角色有自己的工作目录和会话，默认只读。要让其中一个角色能改代码，在本机 `team.json` 中为它配置 `workspace-write`。需要多套机器人身份时，分别创建飞书应用并绑定角色。

**已有团队**可以在私聊里发送以下消息，也可以点击面板中的“切换角色”。

```text
/roles 加一位测试工程师，负责复现问题、编写回归测试，发现阻塞问题交给开发
```

核对草案中的 ID、职责、协作对象和会话策略后点“确认启用”。新增角色马上可用，现有会话保留。AI 无法通过角色草案授予运维能力、更改应用或指定已有项目目录。命令行入口为 `npm run bot -- roles plan "需求"` 和 `npm run bot -- roles apply`，命令行修改后重启中转进程。

## 常用操作

**想加要求，点「已接单」那条消息的「回复」，直接说“再加一张上周对比表”。** 机器人会回单号，接着原单做。多个角色共用一个应用时也不用切换角色。普通聊天不会自动写进最近的任务。

| 在私聊发送 | 用途 |
| --- | --- |
| `/codex` | 入口，模型批量设置、角色切换、会话操作和看板 |
| `/roles`、`/role writer` | 查看团队或切到指定角色，切回可接续原对话 |
| `/task writer 整理本周简报` | 正式委派任务，接单和结束主动通知 |
| `/tasks`、`/tasks pin`、`/tasks T-1` | 查看团队任务、固定看板、查看一张单的进展 |
| `/pending` | 查看已经送达的确认请求 |
| `/note T-1 新要求`、`/补充 T-1 新要求` | 找不到原消息时，按单号补充 |
| `/ops 评估变更方案` | 交给运维角色只读核查，变更单独确认 |
| `/daily 08:00 分析 {yesterday} 的记录` | 按配置时区分析前一天 |
| `/every 30 检查待办`、`/timers`、`/timers stop 1` | 按分钟循环、查看和停用循环 |
| `/watch 30 检查异常` | 安静巡检，有需要再通知 |
| `/stop`、`/clear`、`/compact` | 停止生成、开新上下文、压缩上下文 |
| `/status`、`/context`、`/usage`、`/queue` | 查看状态、上下文、额度和排队 |
| `/model auto`、`/effort auto`、`/speed auto` | 清除当前角色的对应覆盖 |
| `/help` | 查询帮助 |

普通对话支持插话、引用、图片、文件和可选的本机语音转写。发送中使用临时 Typing 表情，较长任务显示实时卡片，结束后撤下临时状态。`/clear` 不删除飞书历史、已交付文件或后台任务。要结束一张独立任务单，使用 `/cancel T-1`。

## 会话怎么用

默认规则对单人助手和多角色团队都适用。用 `/status` 看当前角色的设置。

| 场景 | 默认做法 |
| --- | --- |
| 日常聊天 | 同一应用、角色、聊天长期接续。`/clear` 归档当前对话，下次重新开始 |
| 正式任务 | 同一单由同一角色继续同一阶段时接着做。结单或取消后自动归档 |
| 循环任务 | 每期临时运行，结果留在任务单。需要跨期跟踪时用 `/daily 08:00 --session=persistent 对比本周每天的变化` |

只想临时办一次，可以发 `/task 角色ID --session=ephemeral 核对这批数据`。也可以在设计角色时直接描述偏好。详见[角色设置](docs/configuration.md#会话策略)和[接续与归档](docs/workflows.md#接续与归档)。

## 运行方式

```text
飞书应用 1 … N  ── 长连接 ── 中转进程 ── Unix socket ── 原生 Codex
                             │
                       SQLite 任务与状态
                             │
                       本地维护会话只读巡检
```

每个应用只建一条长连接，同一实例共用独立的 Codex app-server。对话按应用、角色、聊天分别恢复。正式任务与聊天分开。中转层重启后尝试订阅仍在运行的线程。用 `npm run bot -- attach` 在本机终端选择会话。原生服务在中转退出后可以继续工作。

配置和数据默认在 `~/.feishu-codex-bot/`。用 `FEISHU_BOT_HOME` 指定单独的实例目录，放在项目外。多个实例请使用不同目录和不同应用。多个角色属于同一可信团队，工作目录与提示词不提供操作系统级租户隔离。完整访问模式可以执行本机用户有权限执行的命令。

## 检查与分享

- `npm run check` 运行类型检查、离线回归和源码清单检查。测试使用临时目录，不连接飞书或调用模型。
- `npm run smoke` 用真实订阅验证模型、角色生成、结构化任务、会话接续和归档，消耗少量额度，不接入飞书。
- `npm run maintain` 查看本实例状态。独立的本地 Codex 维护会话从 [AGENTS.md](AGENTS.md) 接手，不需要多建一个飞书机器人。
- `npm run share` 生成 `dist/feishu-codex-bot-1.2.0.zip` 和校验文件。发布清单只包含源码、示例、依赖锁、文档和测试。运行时数据、缓存、模型文件、凭据和 Git 历史不进入分享包。

本项目不预设云平台、私有项目规则、服务器地址或实际发布脚本。使用者按自己的团队配置接入。
