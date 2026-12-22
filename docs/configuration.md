# 实例配置

## 飞书接入

1. 在[飞书开放平台](https://open.feishu.cn/app)创建企业自建应用，开启机器人能力，先限制在自己的测试范围。已有应用可以复用，测试旧实例时避免再连第二个 WebSocket。
2. 在事件与回调中选择长连接，订阅 `im.message.receive_v1` 与卡片回调 `card.action.trigger`。按需开通接收私聊、发送消息、读取应用所有者、图片文件、消息表情、卡片和 Pin 能力。群聊还要接收群 @ 消息。读取群历史和无 @ 判断需要相应群消息权限。发布使配置生效。
3. 填写本机 `credentials.env`，保持文件仅本人可读。单应用模板使用 `FEISHU_APP_ID` 和 `FEISHU_APP_SECRET`。也可以提供同名进程环境变量。应用默认从飞书获取所有者，无法读取时指定该应用下的 `owner` 或配置 `ownerFrom`。
4. 运行 `npm run bot -- doctor` 核对配置和模型。长连接首次配置必须启动服务时，运行 `npm start` 后回平台完成保存。私聊发 `/ping` 与 `/codex`。卡片能显示但点击无效时先核对回调事件、应用版本和卡片操作者。

可以用 `npm run create-bot -- 助手 FEISHU` 调用飞书 SDK 辅助创建应用。需要人在浏览器完成官方授权。结果写在配置目录的 `FEISHU.registration.env`，只在本机把对应字段合到 `credentials.env`。助手新增角色无需新建应用。旧消息和设置不会随应用替换自动迁移。

## 团队文件

`team.json` 可以从 `examples/` 里的任一团队样例开始。每组只有一份配置和一份 SQLite 状态。以下示例中，一个协调角色和一个编辑共用第一个应用，审校使用另一应用。

```json
{
  "timezone": "Asia/Shanghai",
  "concurrency": 3,
  "apps": [
    {"id":"desk","env":"DESK","defaultRole":"lead"},
    {"id":"check","env":"CHECK","ownerFrom":"desk"}
  ],
  "roles": [
    {"id":"lead","name":"协调","app":"desk","instructions":"分派任务并汇总。","delegates":["editor","proof"]},
    {"id":"editor","name":"编辑","app":"desk","instructions":"整理文稿。","sandbox":"workspace-write"},
    {"id":"proof","name":"审校","app":"check","instructions":"核对事实和引用。","parallel":2}
  ]
}
```

- 每个应用的 `id` 和每个角色的 `id` 各自唯一。保留稳定 ID，避免旧任务找不到负责人。应用的 `env` 对应变量前缀，如 `DESK_APP_ID` 及 `DESK_APP_SECRET`。不要为同一 App ID 创建两个连接。
- 同一可信所有者管理全部应用。`owner` 是本应用的用户 open_id。`ownerFrom` 会向指定管理应用查询所有者 union_id，适合同一租户可共享用户标识的多个应用。开发应用的事件必须携带该用户 union_id。卡片再次核对原应用、发卡聊天和当时的操作者。
- 私聊默认只接收所有者消息。`allowedUsers` 可按应用显式放行额外的 open_id 用于普通对话。授权、面板和全局任务操作仍由所有者使用。只允许信任的人访问能读写本机的角色。
- `groups` 缺省 `off`。`mention` 只处理提及机器人的群消息，`judge` 允许模型判断是否回应未提及的消息。`trustedBots` 是允许在群里 @ 接力的机器人发送者 ID。机器人连续接力 10 次后需人介入。不相关消息不回卡片。
- 一个角色在一个应用中。`defaultRole` 未指定时用该应用的第一个角色。`delegates` 约束该角色可通过任务工具转交的对象，省略表示可转交给本组其他角色。所有者可以直接指定团队任意角色。
- 每个角色默认最多并行 1 张正式任务，`parallel` 可调整。`concurrency` 控制全组正式任务并发，缺省至少 2 个，角色更多时跟随角色数。普通消息与正式任务使用不同线程。
- `workspace` 可填绝对路径或相对配置目录的路径。未指定时创建 `workspaces/<角色ID>`。`sandbox` 支持 `read-only`、`workspace-write`、`danger-full-access`。默认只读。危险模式下本机命令无须交互式审批，只用于可信用户和受控主机。
- 新增 AI 角色即时生效。手改团队文件后重启中转进程。修改职责、工作目录或权限时先核对活动任务，再用 `/clear` 为受影响聊天重开上下文。

## 会话策略

每个角色可以省略 `sessions`，也可以只写要调整的一项。下面是默认配置。

```json
{"sessions":{"chat":"persistent","task":"task","timer":"ephemeral"}}
```

| 字段 | 可选值 | 生效范围 |
| --- | --- | --- |
| `chat` | `persistent` 长期接续，`ephemeral` 本轮结束即释放 | 当前应用、角色和飞书聊天 |
| `task` | `task` 按单接续，`ephemeral` 每次执行独立 | 同一张单的角色与阶段 |
| `timer` | `ephemeral` 每期独立，`persistent` 同一循环接续 | 仅该循环和执行角色 |

在 `/roles` 可以直接说“新增一名编辑，聊天长期保留，日报每期独立”，预览后启用。手动修改角色时请在空闲时重启中转进程。临时模式只控制 Codex 会话，飞书消息、任务记录、引用、群聊上下文和工作目录仍按原规则处理。不要将临时模式当作数据删除功能。

## Codex 与可选网关

默认使用安装包锁定的 Codex CLI 和本机已有登录。运行 `node_modules/.bin/codex login` 可建立登录。控制面板读取 `config/read`、`model/list` 和订阅额度，模型和服务档位以本机实际返回为准。面板只覆盖本团队下一轮参数，不改桌面客户端设置。各模型支持的强度和速度可能不同，任一组合不兼容时整批保持原设置。

要用自己的兼容服务，把 [gateway.toml](../examples/gateway.toml) 按实际情况修改，放到实例的 `gateway/config.toml`，通过实例 `codex.env` 设置 `GATEWAY_API_KEY`。在 `team.json` 增加以下配置。

```json
{"codex":{"provider":"configured","home":"gateway"}}
```

自定义服务需兼容 Responses、工具和结构化输出，支持的模型目录与服务能力由提供方决定。订阅额度接口可能不可用。也可设置 `codex.binary` 为可执行文件路径。服务配置在 app-server 启动时读取。切换提供方前应等在途任务结束，使用独立实例目录或先停止旧的专属服务。

## 附件与语音

图片以本地图片输入交给模型，引用消息会补入上下文。临时附件保存在实例 `inbox/`。发送工具仅开放给所有者私聊，限制为工作区内非隐藏普通文件，单个不超过 30 MB。请只发送适合交付的文件。

使用 `sh scripts/fetch-asr-model.sh` 可选安装 SenseVoice int8。脚本从模型项目的发布页下载文件到实例 `asr/`，安装完成后语音在本机转写。文字和图片不需要下载语音模型。共享包不带模型权重。
