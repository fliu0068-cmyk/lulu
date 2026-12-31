# Lulu 的 OpenClaw 独立预览

这个入口让常驻主机保管一份主会话。桌宠可以断开，Mac 上的查文件能力随之离线。普通消息直接交给主模型，模型可以回答或选工具。明确提醒由主机定时执行。可选的兴趣观察在回答结束后运行。

[桌宠启动与授权](../lulu-pet/README.md) · [微信适配](../lulu-weixin/README.md) · [主动性接口](core/README.md) · [提醒专项](../../scripts/lulu-openclaw/reminders/README.md) · [验收记录](../agentherd/plans/027-lulu-openclaw.md)

这是一个可从源码运行的独立档案。原版 Lulu 的运行入口和数据保持原样。先在隔离环境完成验证。接入微信前需要本人核对账号，并确认同一绑定只有一个接收器。

## 1. 安装并取得桌宠设备编号

主机使用 Linux 或 macOS、Node 24.24.0 和 npm。OpenClaw 载入插件时要求临时目录所在卷至少有 512 MiB 可用空间。实际使用还需为历史记录和索引留出空间。以下命令从仓库根目录执行。固定版本为 OpenClaw 2026.12.23、腾讯插件 2.4.10 和同版 DuckDuckGo 插件。锁文件会安装插件，启用哪些插件由档案决定。

```sh
npm --prefix apps/lulu-openclaw ci --ignore-scripts --no-audit --no-fund
npm --prefix apps/lulu-pet ci --ignore-scripts --no-audit --no-fund
export OC="$PWD/apps/lulu-openclaw/node_modules/openclaw/openclaw.mjs"
export PROFILE_CLI="$PWD/scripts/lulu-openclaw/profile.mjs"
```

在 Mac 上按[桌宠说明](../lulu-pet/README.md)设置独立的 `LULU_PET_HOME` 和 `LULU_GATEWAY_URL`，先运行 `node apps/lulu-pet/pair.mjs --ids`。保留两份设备身份。把 `operatorDeviceId` 的值填入主机的 `deviceId`，可选文件查询另用 `macNodeId`。不要把设备私钥、令牌、真实身份或档案带进仓库。

主机只监听回环地址。主机与 Mac 分开时，可经由已经授权的私有隧道把本机回环端口接到常驻主机，或使用经过身份核验的 WSS 入口。不要把回环端口直接暴露在公网。Mac 断开后，只有主机自身的网络、模型和微信接收器能维持微信对话。

## 2. 建立全新档案

在主机上选择可信的私有父目录。把下面的选项保存为本人可读写的 JSON 文件，权限设为 `0600`。用上一步的实际十六进制设备 ID 替换示意值。`ownerId` 是此档案独有的稳定代号。

```json
{
  "ownerId": "my-lulu",
  "deviceId": "替换为桌宠输出的64位设备ID",
  "port": 18789,
  "model": { "id": "deepseek-flash", "baseUrl": "https://api.deepseek.com" },
  "proactive": false
}
```

把 `LULU_MODEL_API_KEY` 通过主机的私有环境注入运行进程，避免写进选项文件、命令参数或日志。示例要求模型账号能使用所选 ID、流式对话和工具调用。真实请求可能产生费用。仅做离线验收时跳到文末，测试会自行创建临时档案和合成模型。

在初始化之前决定以下选项。档案会从原始选项核对实际配置，手改生成文件会阻止启动。

| 选项 | 效果 |
| --- | --- |
| `macNodeId` | 允许单独配对的 Mac 接受 PDF 文件名查询。仍需选定文件夹并逐次确认。 |
| `searchPlugin` | 填 `apps/lulu-openclaw/node_modules/@openclaw/duckduckgo-plugin` 的绝对目录，启用 `web_search`。未选时只提供直接读取网址的 `web_fetch`。 |
| `proactive` | 显式设为 `true` 后，允许在真实本人回合结束后提取关注、跟进和表达反馈，可能产生额外的模型请求。默认关闭。 |
| `publicSources` | 配置短主题和允许核验的原始站点，例如 `[{"topic":"OpenClaw","origin":"https://docs.openclaw.ai"}]`。需要搜索插件。搜索摘要、重定向或缺少日期、规范地址和文章正文的页面不能用于发布。 |
| `intervalMinutes`、`policy` | 默认每 30 分钟检查资格。安静时段默认为上海时间 22 点至次日 8 点，空闲至少 10 分钟，每天至多两次可选开场。低频闲聊需要 `policy.social=true`。没有符合条件的内容可以一直不发。 |
| `persona` | 设置 Lulu 的表达方式。模型身份、工具权限和投递状态由实际运行结果决定。 |
| `weixinPlugin` | 填 `apps/lulu-openclaw/node_modules/@tencent-weixin/openclaw-weixin` 的绝对目录。此档案必须在首次运行前完成微信核对。仅体验桌宠时省略它。 |

在下列命令中替换私有路径。`PROFILE` 必须尚不存在。启动前校验会核对目录权限、单一模型与无重试设置、工具清单和插件版本。

```sh
export PROFILE=/absolute/private/new-lulu
node "$PROFILE_CLI" init "$PROFILE" /absolute/private/options.json
node "$PROFILE_CLI" check "$PROFILE" "$OC"
```

## 3. 启动其中一条路径

**仅桌宠。** 省略微信配置后可直接运行下面的命令。第一次连接时按[配对说明](../lulu-pet/README.md)将主机 `gateway.key` 通过受保护的标准输入交给配对程序，避免把令牌贴入聊天或明文参数。需要查找 Mac 上的论文时另配节点。

```sh
node "$PROFILE_CLI" run "$PROFILE" "$OC"
```

**包含微信。** 先确认旧的本机和云端接收器都已停止。确认不了就停在这里。本机目录无法证明另一台主机已经离线。下列标记记录操作者已经确认，程序不会替你停服。只在私有交互终端操作。

```sh
node "$PROFILE_CLI" pair-weixin "$PROFILE" "$OC" --previous-receiver-stopped
node "$PROFILE_CLI" show-weixin "$PROFILE"
```

扫码命令单独使用腾讯登录入口。扫码只保存凭据，接收器尚未启动。核对手机账号和显示的 `accountId`、`senderId`。出现意外身份、旧游标、多个账号或缺少凭据时停止，保留现场，不覆盖冲突记录。确认后由本人将两个字段写入权限为 `0600` 的独立选择文件。默认只在主会话保存主动开场。若已开启 `proactive` 且本人允许发到微信，可在选择文件另加 `"deliver": true`。它只许可向已核对且仍为当前直聊路由的本人提交开场。

```sh
node "$PROFILE_CLI" accept-weixin "$PROFILE" /absolute/private/selection.json
node "$PROFILE_CLI" check "$PROFILE" "$OC"
node "$PROFILE_CLI" run "$PROFILE" "$OC" --previous-receiver-stopped
```

每次启动都会生成新的就绪标记。只有对话和提醒服务都已启动，进程与本人身份也匹配，微信接收器才可开始工作。单看网关健康检查不足以判断 Lulu 可用。核对通过后，只注册一次微信渠道。使用官方收发流程，适配层补全已获授权私聊的来源与消息 ID。引文、附件描述和缺少真实平台 ID 的消息不能成为主动观察或授权依据。微信平台是否允许发送、是否要求重新认证、手机是否收到要分别验证。平台受理不能证明已经送到手机。

## 4. 用途与失败处理

| 可以试的对话 | 预期表现与限制 |
| --- | --- |
| “你现在用什么模型？” | 优先核对 `session_status`。没有凭据时不猜测版本或错误原因。 |
| “读一下这个网址”或“查一下公开资料” | 直接读取和搜索是两项能力。搜索服务超时、拒绝请求或返回挑战页面时，不能据此断言没有资料。 |
| “记住：我喜欢燕麦奶” | 本人原话才可以写入宿主 `memory/lulu-owner.md`。只接受单条短事实，最多 100 条。可用 `memory_get` 读回。 |
| “忘记这条记忆：我喜欢燕麦奶” | 只移除对应原文笔记。搜索索引可能稍后才刷新。聊天、备份以及主动关注不会随笔记删除。 |
| “先别跟进这个话题了” | 本人消息到达即阻挡旧开场。后台根据本人原文处理更正、停止和遗忘。说出要求不能当成处理成功的凭据。 |
| “十分钟后提醒我喝水” | 主模型选择调度工具后，代码再核对本人原话、时间和内容。只接受受限的一次性主会话提醒。到期直接发布已核对文本，不调用模型。当前验收覆盖主会话，微信收件要另验。 |
| “在 Mac 上查北极星论文” | 明确批准后只返回指定目录第一层的 PDF 名称。设备离线、拒绝和未找到是不同结果。 |

主模型的普通请求不设回退，遇到服务错误不自动重放本轮。新档案关闭了自动预压缩、空闲摘要和自动写记忆。收到上下文超限错误时，保留同一会话已有记录，停止自动摘要和原请求回放。长对话可由本人决定是否使用 OpenClaw 的 `/compact`，显式摘要会调用模型。普通聊天仍可接收新消息。主动性数据库不可用时，前台已验证的权限仍可使用。来源不完整、分类失败或疑似撤回时，后续主动开场会暂停。重启不能证明遗漏的消息已处理。当前预览没有自动修复旧回合的入口。保留旧档案和日志，核对未完成的提醒后再决定是否另建会话。切换会话可能让旧会话绑定的提醒无法触发。

执行结果不明时先核对同一会话的记录。不要补发、重复设提醒或假定手机已收。档案包括本地历史、模型交互、投递线索和凭据，应像私钥一样保护。进程异常退出残留 `lulu.lock` 时，先核实记录的进程和所有接收器确实已停止，再由操作者处理残留锁。

**停用与回退。** 在前台按 Ctrl+C，等 Gateway 退出后关闭桌宠节点。保留整个新档案，确认没有新接收器仍在运行，再使用原来的安装和原档案。原账号若已被平台重置，需要按平台流程重新核对。切换主机不能撤回已提交的消息。

## 第 10 层观察（W02，默认关闭）

默认不启用，原有预览路径、存储和分类器均不变。W12 提供正式配置前，可用以下临时环境变量显式开启（按私有环境注入，不要写进选项文件）：

| 变量 | 作用 |
| --- | --- |
| `LULU_LAYER10=1` | 启用；账本放在 `<stateDir>/lulu/layer10`。 |
| `LULU_LAYER10_STORE_DIR=/private/path` | 启用并指定私有目录。 |
| `LULU_LAYER10_PROVISION=1` | 允许为尚无账本的绑定新建文件；正常启动不要设置。 |

每个已核实档案/绑定对应一个 `lulu.layer10.v1` 账本。启用后，成功回答只登记待核对输入，按 1.5 秒静默、累计 3 条或首条后 5 秒合批，经现有模型路径调用一次 `observation.v1` 联合观察；结果先写成待核对提案/证据或保护性挂起，并在同一 W01 事务内由 `core/controls` 按本人输入顺序应用为限定用途的许可/限制、局部暂缓和一次澄清（W03）。模型输出仍不能直接写授权；预算、Python、兴趣、候选与真实发表属 W04/W05/W06/W10/W11。缺账本、身份/绑定或来源不符时拒绝或保留待核对，前台对话和原提醒路径继续。细节、精确写入范围和已知缺口见 [src/observation/README.md](src/observation/README.md) 与 [core/controls/README.md](core/controls/README.md)。

## 第 10 层来源适配与版本（W07，显式选用）

默认预览研究路径 `src/research.ts` 的 `research` 不变。W08/W11 显式使用 [src/sources/README.md](src/sources/README.md) 中的 `SourceRuntime`：受控查询/读取经 `SourcePolicy`（可用 W03 `controlBookGrant`）在适配器 I/O 前校验允许的公共词、来源类型、范围、时段与授权；每个搜索、初读和发前复读分别通过 `budgetSourceMeter` 占用 W04 `external_read`。结果区分 `found / unchanged / no_match / incomplete / source_error / revoked`，保存规范地址、出处族、适用时间、正文版本、解析器版本与可定位引用。发前 `recheck` 总是重新读取，不能由缓存代替；末段实质变化、引句丢失或解析器版本不可比使旧稿失效。当前只有本地合成适配器（E1），没有真实联网来源适配器；研究调度与信誉计算归 W08/W09，唯一发表与回执归 W11。

## 第 10 层唯一发表、回执与接话（W11，显式选用）

默认预览发表路径和配置不变。W11 在 [src/publication/README.md](src/publication/README.md) 中提供 `PublicationBook`：先做 W10 提案/过期/授权/时机复核，逐份通过 W07 `recheck` 重读原文（W04 `external_read`），再经现有宿主模型路径做一次独立措辞与证据复核（W04 `opening_model`），然后在一个短 W01 事务内用 `claimBudgetedAttempt` 建立唯一尝试/幂等键并扣一次 `opening_attempt`，最后最多调用一次宿主发表。`host_call / transcript / channel / phone / attribution` 分层记录，未知只对账不重投；可信消息编号映射或独立明确指向才写原开场归因。临时可用 `LULU_LAYER10_PUBLICATION=1`（同时需要已开启第 10 层账本并配置 `publicSources`）接入 Service；微信可选外发仍关闭，只走主会话原生开场。固定宿主没有微信消息编号，W10 比较提示词、真实宿主队列/重启与手机回执仍归 W12/W13/W15；桥接不提供可核验的引用编号时，跨端归因保持未知而普通接话照常。E1 合成用例见 `test/publication.test.ts`，不得据此声称真实队列或手机已通过。

## 可复现检查

安装上述固定依赖后，在仓库根目录运行。集成测试只使用合成身份和本机模型，受控微信重放会禁止网络连接。它调用固定版本实际发布的腾讯处理函数、OpenClaw 路由与钩子，部分宿主调度上下文按该版本投影。升级前必须重新核对这些映射。

```sh
npm --prefix apps/lulu-openclaw run typecheck
npm --prefix apps/lulu-openclaw test
npm --prefix apps/lulu-pet test
node --test scripts/lulu-openclaw/*.test.mjs scripts/lulu-openclaw/reminders/*.test.mjs
node --test apps/lulu-weixin/test/*.test.mjs apps/lulu-openclaw/integration/profile.test.mjs
node apps/lulu-openclaw/integration/weixin-replay.mjs
export LULU_TEST_SEARCH_PLUGIN="$PWD/apps/lulu-openclaw/node_modules/@openclaw/duckduckgo-plugin"
npm --prefix apps/lulu-openclaw run test:gateway
node scripts/lulu-openclaw/reminders/gateway-smoke.mjs --cli "$OC"
```

[验收矩阵](../agentherd/docs/spec/07-delivery.md#e2e-lulu-openclaw)把回环、真实供应商、真机和部署拆开记录。以上命令不会替你完成手机扫码、微信收件、真机断电或生产切换。
