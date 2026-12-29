# Lulu 桌宠 · OpenClaw 本机预览

在 Mac 上接着云端主会话聊天。收起窗口后，点击噜噜可以展开。出现新回复时，收起的桌宠会显示一个小圆点。按 Enter 发送，Shift + Enter 换行，Esc 收起。退出桌宠只会断开这台 Mac，云端 Gateway、微信接收器和主动任务由主机独立运行。

本目录对应 [Plan 027](../agentherd/plans/027-lulu-openclaw.md) 第 4 步和[会话约定](../agentherd/docs/spec/11-lulu-openclaw.md)。独立启动，不迁移旧账号和历史，不启动第二个微信接收器。样式和形象引用仓库内的桌宠素材，见[本地预览许可说明](../agentherd/apps/desktop/src/renderer/src/pet/figures/NOTICE.md)。仅限本地预览。

## 环境

- macOS，Node 24.16 以上的 Node 24 和 OpenClaw Gateway 2026.12.23。锁文件固定了官方客户端和协议包。
- 使用已有的 Electron 44.7.0。默认查找同一工作树下 `apps/agentherd/apps/desktop/node_modules/electron`。也可以把 `LULU_PET_ELECTRON` 指向可信的 Electron 可执行文件的绝对路径。桌宠不会安装或打包旧客户端。
- 先建立隔离的 Gateway 档案，只绑定一个所有者和一条主会话。在独立测试中使用合成身份和本机回环主机。只有主机负责模型、微信和工具策略。

从仓库根目录开始。

```sh
cd apps/lulu-pet
npm ci --ignore-scripts --no-audit --no-fund
export LULU_PET_HOME="$HOME/Library/Application Support/Lulu OpenClaw"
export LULU_GATEWAY_URL="ws://127.0.0.1:18789"
export LULU_PET_SESSION="agent:main:main"
node pair.mjs --ids
```

首次使用时选一个不存在或为空的专用私有目录。以上是默认值。远端必须使用无路径、无参数、无凭据的 `wss://` 地址。明文 WebSocket 只允许 `127.0.0.1` 或 `[::1]`。新主机、账号或会话需要另建档案。启动桌宠不会自动注册设备。

## 首次配对和启动

1. `--ids` 只显示公开设备 ID 和会话键。把 `operatorDeviceId` 对应到主机上 Lulu 插件配置的 `deviceId`。桌宠请求 `operator.read` 和 `operator.write`。插件要求主会话为 `agent:main:main`，主机还应独立核验发件人，不能只看会话键。
2. 从受保护的文件或秘密管理器经标准输入提供该 Gateway 的启动令牌。主机若要求批准，使用对应档案的 `openclaw devices list` 核对设备 ID、角色和权限，再用 `openclaw devices approve <requestId>` 批准匹配的一条，然后重试配对。切勿把令牌粘到指令参数、聊天或仓库里。
3. 在同一环境运行桌宠。之后启动只需要已配对的私有目录。设备被撤销后需重新核对配对。

```sh
node pair.mjs --pair < /path/to/private-gateway-token
npm start
```

主进程管理连接和授权。专用目录须只允许当前用户访问，私钥和设备令牌存于权限为 `0600` 的文件，未使用系统钥匙串。启动令牌不会保存。渲染页没有 Node 或网络能力，只接收可见文本、连接状态和少量操作。目录路径和原始协议响应不通过界面桥接。不要同步、分享或提交这个目录。

连接后先订阅主会话，再按主机顺序读最近至多 150 条、512 KiB 的历史。微信消息和主动开场必须先由主机写入同一会话。断线或事件缺口会重新核对历史。桌宠提交时使用唯一请求 ID，关闭额外渠道投递，只允许停止自己已获回执的运行。未送出的草稿留在当前窗口。未确认的发送只在本机保留 ID，重启后向主机查询，不自动补发。看到结果待核对时，先刷新并核实历史。主机自己的模型重试策略需要单独配置。

如果主机仅返回错误而没有明确的拒绝原因，桌宠仍会保留原始请求 ID。失败通知可能先于回执到达，单独一条失败通知不能证明主机没有收到消息。重连后桌宠会继续核对同一 ID。

## 可选的本机论文查找

不需要查文件时跳过这一节。普通对话只需要上面的聊天设备。

1. 主机管理员核对 `--ids` 输出的另一个设备 `macNodeId`，把它填入 Lulu 插件的同名配置。在 `gateway.nodes.commands.allow` 中追加准确的 `lulu.findPdf`，保留已有拒绝策略，并只给经过身份核验的前台主会话启用插件工具 `lulu_find_pdf`。主动研究、普通后台任务和未绑定发件人不应拥有这项工具。
2. 用独立的节点身份配对。核对 `openclaw devices list` 中的节点 ID。若有待审批命令，在主机用 `openclaw nodes pending` 和 `openclaw nodes approve <nodeRequestId>` 只批准上述节点和命令。配对授予连接资格，文件夹授权仍需在 Mac 上完成。

```sh
node pair.mjs --pair-node < /path/to/private-gateway-token
npm start
```

3. 点击“选论文文件夹”，用原生选择器指定一个文件夹。桌宠在本次运行中才会连接该节点。可以从已绑定的微信私聊或桌宠询问“请在我的 Mac 里查找标题含北极星的论文 PDF”。每次查询都要在 Mac 上核对文件夹和检索词，默认取消。点击“撤销文件授权”或退出即可断开节点。断线、撤销、调用方取消或超时会中断待确认的查询。文件夹被移走或替换后，需要重新授权。
4. 主机通过 `node.invoke` 调用唯一命令。以下片段表示由授权前台工具构造的请求。节点 ID 和会话键由主机固定，模型只能给出检索词。

```js
await client.request("node.invoke", {
  nodeId: macNodeId,
  command: "lulu.findPdf",
  sessionKey: "agent:main:main",
  params: { query: "北极星" },
  idempotencyKey: crypto.randomUUID(),
  timeoutMs: 30_000,
});
```

成功响应的 `payload` 形如 `{"names":["北极星研究.pdf"],"truncated":false}`。查询限 2 至 120 个 UTF-16 单元的文件名片段，不接受路径。只查当前目录第一层的普通 PDF，跳过隐藏项、符号链接和多重硬链接。不打开文件内容，不回传完整路径。最多检查 2,048 个目录项，返回最多 12 个文件名，达到截断条件时显式标记。文件名会发送到主机，可能进入模型上下文，请只选择适合这个用途的目录。Mac 离线或未授权时应报告不可用，不能解释成“没找到”。

## 验证

```sh
npm test
npm run test:electron
```

第一条使用临时目录、官方 SDK、本地协议端和合成事件，覆盖主会话接续、回执丢失、乱序、重连、取消、错误以及文件授权。第二条需要带图形环境的 Mac，用隐藏的真实 Electron 窗口检查原图加载、渲染隔离、输入法、发送、收起、未配对提示和离线后的新开场。两条命令均不需要现有设备档案或模型账号。

真实主机联调需另建隔离档案。先在主机写入合成的主人问题，桌宠接续并退出，再在主机写入一条助手开场。重开桌宠应看到顺序正确且每条只出现一次。用专用目录中的测试 PDF 验证允许、拒绝和撤权后的结果。另查主机的实际模型请求数。以上结果不能证明真实微信收件、Mac 关机时的云端可用性或生产发布。

前台插件的无人值守联调可以运行 `node test/loopback-node.mjs`。仅限显式指定 `LULU_PET_HOME` 和 `LULU_GATEWAY_URL=ws://127.0.0.1:端口` 的已配对测试档案。它自行创建临时合成文件夹，只批准检索词“北极星”，应返回“北极星研究.pdf”。其他检索词应被拒绝。按 Ctrl+C 或等 180 秒结束，此时它会主动撤权并移除自身的临时测试文件。这个脚本不接收用户文件夹，正式桌宠仍逐次询问。
