> 历史档案。旧命令和安装步骤已停用。请查看[当前架构](lulu-architecture.md)和[使用指南](README.md)。

# 噜噜与 AgentHerd 功能盘点

2026-12-16 15:34 · 个人微信绑定的本地预览 · 开发代码 eb90f00 · 档案基线 06df434
共 76 项产品能力。另附 117 个 Host 接口名称对照。按功能拆分，数量不代表完成百分比。
判断：任务链路已有真实证据。记忆、主动跟进和费用管理应优先复用现有实现。没有证据表明已完成正式发布。
现场摘要：主管 DeepSeek Flash 在线，本机 observe，监听单实例，1 个已完成任务，0 待处理。Pi、Codex、DSH 报就绪，只有 Pi 在本项目有真实任务证据。
数据范围：本预览原生记忆 0，画像 0，明确共享笔记 0，信箱来源 0、来信 0，插件 0，目标库未见。数据为空不能证明功能失效，也不代表其他档案没有数据。
来源：原生、适配、新增表示代码归属；缺口表示目标体验未闭环。现场指这次只读状态或计数，实测指过往有真实组件验证，模拟含合成渠道或执行器，部分表示只验证链路中的一段，代码仅指有实现，未验表示缺少证据。每项以事实与限制为准。
未调用付费模型，未外发消息、修改配置、重启服务或查询第三方账号。共享笔记仅记录既有列表入口返回的计数，未导出正文、私聊、凭据或账号。

模块 | 功能 | 来源 | 当前预览 | 证据 | 事实与限制 | 下一步 | 查证位置
--- | --- | --- | --- | --- | --- | --- | ---
桌面与入口 | 本机免飞书启动 | 新增 | 在线 | 现场 | 本地身份已绑定，主管已连接，observe 模式 | 保留当前默认权限 | apps/agentherd/packages/host/src/host.ts
桌面与入口 | 个人微信文字监听 | 新增 | 在线 | 现场 | 单实例持有状态库，既往本人收发成功 | 新版真机收发留到 W1 | scripts/lulu-v2/weixin/main.mjs
桌面与入口 | 飞书与 Lark 对话渠道 | 原生 | 未选用 | 代码 | 当前只选本机渠道，不能据此判断飞书可登录 | 有需求再独立验证 | 渠道
桌面与入口 | 主管聊天与状态 | 适配 | 在线 | 现场 | DeepSeek Flash 已启用；未在此次盘点发起新请求 | 检查失败提示与重试成本 | apps/agentherd/packages/host/src/host.ts
桌面与入口 | 桌宠与动作图鉴 | 适配 | 在线 | 实测 | 普通构建 38 段，4 段仅点播。自备两段的[本地预览](plans/2026-12-27-0256-feat-lulu-resting-poses-plan.md)已实测 40 段列表和两个新增点播 | 未逐段目测所有旧片，候选未随包分发 | apps/agentherd/apps/desktop/src/renderer/src/pet/LuluGallery.tsx
桌面与入口 | 互动与闲逛 | 适配 | 已开 | 部分 | 漫游开启，点击、摸头、闲置调度与频率偏好有实现 | 验证边缘停靠与多屏拖动 | apps/agentherd/apps/desktop/src/renderer/src/pet/Pet.tsx
桌面与入口 | 系统通知与静默 | 原生 | 已开 | 部分 | 通知开，未设固定免打扰或临时静音；曾拦截通知做逻辑验证 | 核实 macOS 横幅与睡眠后去重 | T8
桌面与入口 | 对话与审批快捷键 | 原生 | 已开 | 现场 | 两组快捷键均有配置，未触发实际批准 | 检查热键冲突，不拿真审批试键 | apps/agentherd/packages/host/src/api.ts
桌面与入口 | 保持唤醒 | 原生 | 未开 | 现场 | keepAwake 为关，合盖后远程可用性未验 | 先明确使用时段 | apps/agentherd/packages/host/src/api.ts
桌面与入口 | 语音输入与朗读 | 缺口 | 待核 | 未验 | 旧辅助规划提及，现有桌面主路径未找到成套入口 | 按需评估系统听写，勿标为已交付 | apps/agentherd/apps/desktop/src/renderer/src/pet/Pet.tsx
模型与执行 | 模型服务和角色选择 | 原生 | 已开 | 现场 | 一个模型服务，主管和 Pi 两个角色有配置 | 避免为微信另建模型服务 | apps/agentherd/packages/host/src/config.ts
模型与执行 | 服务发现、订阅登录、模型探测 | 原生 | 待核 | 代码 | 有找服务、登录、探测和切换接口 | 按需启用，不扫描外部账号 | apps/agentherd/packages/host/src/api.ts
模型与执行 | 分档模型与降级 | 原生 | 默认 | 代码 | 未设自定义分档；不能据此推断备用模型可用 | 验证请求失败后不会重放任务 | apps/agentherd/packages/host/src/config.ts
模型与执行 | Pi 执行器 | 原生 | 就绪 | 实测 | 有模型引用，历史真实只读、改文件、独立检查及拒绝通过 | 复用为首选执行器 | T2
模型与执行 | Codex 执行器 | 原生 | 就绪 | 现场 | 适配器 ready，未确认独立登录、额度或当前模型 | 单独验证只读任务 | apps/agentherd/packages/host/src/agents.ts
模型与执行 | DeepSeek Harness 执行器 | 原生 | 就绪 | 现场 | dsh 适配器 ready，和主管使用 DeepSeek API 是两件事 | 确认是否需要第二条执行路径 | apps/agentherd/packages/host/src/agents.ts
模型与执行 | Claude Code | 原生 | 缺组件 | 现场 | 适配器报告 missing | 按需安装并另验授权 | apps/agentherd/packages/host/src/agents.ts
模型与执行 | Antigravity | 原生 | 缺组件 | 现场 | 适配器报告 missing | 暂不安装 | apps/agentherd/packages/host/src/agents.ts
模型与执行 | ZCode | 原生 | 缺组件 | 现场 | 适配器报告 missing | 暂不安装 | apps/agentherd/packages/host/src/agents.ts
模型与执行 | 执行器管理与版本检查 | 原生 | 可用入口 | 代码 | 安装、卸载、验证接口在，支持范围因执行器而异 | 记录已验证版本 | apps/agentherd/packages/host/src/api.ts
任务与授权 | 项目定位和任务委派 | 适配 | 可用入口 | 部分 | 原生项目查找和启动保留，个人微信限定 Pi 工作区 | 用真实空目录复核最终落点 | apps/agentherd/packages/herder/src/tools.ts
任务与授权 | 任务看板和历史 | 原生 | 在线 | 现场 | 当前 1 项已完成、0 待处理；不代表全部历史使用量 | 保留原任务引用 | apps/agentherd/packages/host/src/api.ts
任务与授权 | 续问、取消、结束与转交 | 原生 | 可用入口 | 部分 | 有续问和直接转交工具，真实 Pi 续问有证据 | 补测取消与转交退出 | apps/agentherd/packages/herder/src/tools.ts
任务与授权 | 并发排队和目录冲突 | 适配 | 已接入 | 模拟 | 不同目录可并行，同目录及父子目录排队；限同一 Host 声明范围 | 验证跨目录写入与外部进程干扰 | T4
任务与授权 | 项目副本与文件写回 | 原生 | 可用入口 | 模拟 | 临时 Git 仓库测过同文件冲突恢复及保留暂存区 | 不能视为所有工作目录都有副本 | T4
任务与授权 | 审批与风险说明 | 适配 | 在线 | 实测 | 当前 observe，真实 Pi 拒绝写入和旧卡失效通过 | 保留明确审批和原始详情 | T7
任务与授权 | 低风险目录自动放行 | 缺口 | 未开 | 部分 | 已有权限模式无法只限定为单个新目录 | 先做范围和落点验证，勿全局放宽 | B2
任务与授权 | 断线、崩溃与防重复 | 适配 | 已接入 | 模拟 | 写入后丢回执场景已测，未覆盖所有执行器崩溃窗口 | 验证结果不明时先核实 | T3
任务与授权 | 主管日志和上下文查看 | 原生 | 可用入口 | 代码 | 可看主管消息、折叠、请求、工具与执行记录 | 核对跨端展示范围 | apps/agentherd/apps/desktop/src/renderer/src/pages/HerdersPage.tsx
个人微信 | 共用主管与私有上下文 | 新增 | 在线 | 实测 | 同一主管队列，手机近期文本保留最多 6 对，重启丢失；不自动取桌面全文 | 维持最小共享范围 | ADR0119
个人微信 | 公开检索与网页读取 | 适配 | 已接入 | 实测 | 本地预览合成请求有来源验证，微信真机新版尚待 W1 | 复核引用与页面对应 | apps/agentherd/packages/herder/src/lookup.ts
个人微信 | 任务草稿与缺参追问 | 新增 | 已接入 | 部分 | 支持补位置与确认，旧版真人建文件有记录 | W2 核对补充后草稿完整 | scripts/lulu-v2/weixin/controls.mjs
个人微信 | 任务查询与原任务续做 | 新增 | 已接入 | 部分 | 按绑定过滤，原会话恢复失败不另建；模拟续做通过 | 真机确认只追加一次 | scripts/lulu-v2/weixin/remote.mjs
个人微信 | 短回复批准和拒绝 | 新增 | 已接入 | 模拟 | 票据、时限、回执和卡片快照有保护，真机时序未闭环 | W3、W4 验证同意和拒绝 | scripts/lulu-v2/weixin/remote.mjs
个人微信 | 明确不执行与撤销草稿 | 新增 | 已接入 | 模拟 | 本地作废未提交草稿，运行任务及真实审批项不变 | 避免将文字拒绝误报为已终止 | scripts/lulu-v2/weixin/remote.mjs
个人微信 | 短等待回传任务结果 | 新增 | 未开 | 模拟 | 需启动参数 --wait-for-task，当前启动未带；不等于主动推送 | 先观察快速完成和快速审批 | scripts/lulu-v2/weixin/main.mjs
个人微信 | 轮询中断与绑定失效 | 新增 | 已接入 | 模拟 | 退避、重放和绑定失效停止有合成验证 | W5 真机复验，避免重复决定 | T7
个人微信 | 微信主动发提醒 | 缺口 | 未接通 | 未验 | 未证实主动送达、时限、失败回执与退出订阅 | 继续使用桌面提醒和主动查询 | D
个人微信 | 微信文件、语音和图片 | 缺口 | 未接通 | 代码 | 当前自动回复面向本人文字，不继承桌面附件能力 | 明确必要性再接 | scripts/lulu-v2/weixin/main.mjs
记忆与上下文 | 原生长期记忆 | 原生 | 空库 | 现场 | 服务 ready，当前 memories 0 条；不代表对话历史为空 | 用无敏感偏好走保存、检索、纠正、忘记 | 规范08
记忆与上下文 | 三字段用户画像 | 原生 | 空库 | 现场 | 称呼、身份、回答方式均未填，不等同于目标陪伴设置 | 沿用原卡片，别另造画像库 | ADR0118
记忆与上下文 | 记忆复核及任务经验 | 原生 | 已接入 | 现场 | 1 个 review 已完成，未产生现存记录；符合条件才提取经验 | 对照输入与跳过原因 | apps/agentherd/packages/herder/src/memory-jobs.ts
记忆与上下文 | 向量与示例请求召回 | 适配 | 空库 | 部分 | 两张向量表均为 0，历史另有真实向量测试 | 先有条目再测改写问法 | ADR0117
记忆与上下文 | 记忆编辑、忘记与恢复 | 原生 | 可用入口 | 代码 | 记忆页面和接口存在，删除记忆与清空聊天不同 | 验证修改后是否仍召回旧值 | apps/agentherd/apps/desktop/src/renderer/src/pages/MemoryPage.tsx
记忆与上下文 | 长对话压缩与查原文 | 适配 | 已接入 | 实测 | 真实模型合成历史找回拒绝与错误；执行器模拟 | 补自然长会话验证 | T6
记忆与上下文 | 跨端明确共享笔记 | 新增 | 空库 | 现场 | 共享接口可用，列表 0 条；有版本、来源、撤回与重启验证 | 验证一条明确共享偏好的双向生命周期 | apps/agentherd/packages/herder/src/lulu-shared.ts
记忆与上下文 | 跨端自动记忆召回 | 缺口 | 未接通 | 代码 | 微信普通问答未注入桌面长期记忆或共享笔记正文 | 若新增，仅检索用户明确允许的范围 | ADR0119
主动服务 | 信箱与去重 | 原生 | 空库 | 现场 | 0 个来源、0 封信；首次基线和新 GitHub 条目有模拟验证 | 先选择一条只读关注事项 | apps/agentherd/packages/core/src/mailbox-store.ts
主动服务 | GitHub、RSS、HN、脚本 | 原生 | 未配置 | 部分 | 4 类来源有代码；只有部分有本地回归证据 | 先试公开 RSS，脚本单独评估 | apps/agentherd/packages/core/src/mailbox-store.ts
主动服务 | 工作分配、邮件、社交通知 | 原生 | 未配置 | 代码 | work、mail、social 依赖对应连接和规则 | 不默认接入个人账号 | apps/agentherd/packages/core/src/mailbox-store.ts
主动服务 | 一次性与周期定时 | 原生 | 未配置 | 实测 | 一次性到期曾进桌宠聊天，当前没有信箱来源 | 补休眠后恢复以及跨日重复检查 | T8
主动服务 | 分拣与摘要 | 原生 | 未配置 | 代码 | sort 可分类为立即告知、留待汇总、记录 | 验证无变化时无多余请求 | apps/agentherd/packages/core/src/mailbox.ts
主动服务 | 提议、试运行、自动开工 | 原生 | 未配置 | 代码 | offer、trial、auto 都在，未发现已启用规则 | 先提议或试运行，自动执行单独授权 | apps/agentherd/packages/core/src/mailbox.ts
主动服务 | 资讯查询 | 原生 | 已开 | 现场 | GitHub Trending、Hacker News、arXiv 均为 on，和订阅分开 | 先验证按需查询，不等于自动跟踪 | apps/agentherd/packages/host/src/host.ts
目标与文档 | 目标、计划与进度 | 新增 | 未建库 | 模拟 | 当前预览未见目标库；其他测试档案走完 12 份练习 | 新目标先确认日期、预算和休息日 | apps/agentherd/packages/herder/src/lulu-goals.ts
目标与文档 | 桌面和微信共享目标 | 新增 | 已接入 | 模拟 | 两端共用目标库，已有暂停、改期、恢复、完成验证 | 不要由两端分别新建计划 | D
目标与文档 | 目标提醒、语气和休息日 | 新增 | 未建库 | 部分 | 本机提醒领取与去重测过，真实系统弹窗未验 | 与信箱定时事项分开核对 | apps/agentherd/packages/herder/src/lulu-companion.ts
目标与文档 | 目标拆解和复盘 | 新增 | 可用入口 | 部分 | 桌面请求模型，微信只看阶段结果 | 披露发给模型的内容与成本 | apps/agentherd/packages/herder/src/lulu-dialog.ts
目标与文档 | 文档与 Git 版本 | 原生 | 可用入口 | 部分 | 历史有文档重启恢复；该预览 docs 下未见 Markdown 文件 | 复验编辑与历史恢复 | apps/agentherd/apps/desktop/src/renderer/src/pages/DocsPage.tsx
目标与文档 | 桌面拖入与 PDF 检索 | 新增 | 已接入 | 实测 | 文字 PDF 按页查词，依赖 pdftotext，未覆盖 OCR | 优先提示扫描件限制 | T8
目标与文档 | Obsidian 笔记库 | 原生 | 未配置 | 现场 | 状态未设 vault，不会自动读取个人笔记 | 有选定目录后再评估 | apps/agentherd/packages/host/src/api.ts
工具与连接 | 工具目录与 MCP | 原生 | 可用入口 | 代码 | 动态搜索、查看、调用与连接入口保留，不保证任意外部工具已连接 | 选一个只读工具核实调用与记录 | apps/agentherd/packages/herder/src/catalog-tools.ts
工具与连接 | 扩展与插件 | 原生 | 空库 | 现场 | 插件列表为 0，已有预览、安装和停用接口 | 安装前先审阅执行内容 | apps/agentherd/apps/desktop/src/renderer/src/pages/ConnectionsPage.tsx
工具与连接 | Composio | 原生 | 待核 | 代码 | 无专门 apps 配置，未访问账号或远端 | 按具体需求再核实 | apps/agentherd/packages/host/src/host.ts
工具与连接 | 小红书与知乎 | 原生 | 未开 | 现场 | 两个连接开关均关闭 | 不自动登录或代发 | apps/agentherd/packages/host/src/host.ts
工具与连接 | 企业微信与钉钉 | 原生 | 待核 | 代码 | 有连接接口，与个人微信监听分开 | 未发起登录或账号检查 | apps/agentherd/packages/host/src/api.ts
工具与连接 | 飞书文档与日程 | 原生 | 待核 | 代码 | Lark CLI 接口存在，未验证登录和实际读写 | 有需求再核对授权 | apps/agentherd/packages/host/src/api.ts
工具与连接 | 自选股与雪球基金 | 原生 | 待核 | 代码 | 连接接口存在；未核实 CLI、账号或数据 | 非当前主线 | apps/agentherd/packages/host/src/api.ts
工具与连接 | 通用桌面和浏览器操作 | 缺口 | 待核 | 未验 | 网页搜索、读取及执行器不证明已具备全局界面操作 | 按具体应用验证 | apps/agentherd/packages/herder/src/lookup.ts
费用与交付 | 主管用量与费用页面 | 原生 | 有记录 | 现场 | herder_requests 1 条含费用字段，原生可显示 Token、缓存、美元成本 | 先核对口径及缺失定价 | apps/agentherd/apps/desktop/src/renderer/src/pages/herder/HerderUsageWorkspace.tsx
费用与交付 | 微信主管调用上限 | 新增 | 已接入 | 代码 | 每次监听启动 30 次模型请求，单轮最多预留 4 次，Pi 另计 | 不构成日预算或人民币上限 | scripts/lulu-v2/weixin/supervisor.mjs
费用与交付 | 统一账单与预算 | 缺口 | 未接通 | 部分 | 微信私有回合不走完整桌面计费路径；执行器与后台费用未对齐 | 逐渠道标明已计、估算和未知 | ADR0119
费用与交付 | 三入口体验对照 | 新增 | 部分 | 部分 | 15 个场景首轮对照是模拟执行，真实建目录及费用未闭环 | 同授权、同材料补真实执行数据 | E
费用与交付 | 旧档备份与回退 | 新增 | 部分 | 实测 | 真实备份验哈希，合成备份重开旧版；未做生产数据迁移 | 切换前重新备份，保留回退 | T9
费用与交付 | 退出稳定性 | 缺口 | 遗留 | 实测 | 多轮退出码 0 后仍报 mutex lock failed，原因未定 | 优先定位原生依赖退出顺序 | T9
费用与交付 | 独立应用与正式切换 | 缺口 | 未切换 | 代码 | 上游有打包路径；噜噜仍为开发预览，旧启动器保留 | 补 Finder 启动、数据目录、依赖和素材许可 | P6

## 推荐顺序
1. 先核对费用与退出。沿用主管用量页，分别标出微信主管、Pi、后台任务的计量来源和未知金额。并行定位退出异常。
2. 验证记忆闭环。用一条非敏感偏好验证保存、换问法、改正、忘记。另查明确共享条目在微信可见、私有信息不可见，不直接同步原始聊天。
3. 试一条只读信箱订阅。首次建基线、相同内容不重复、新条目只入一次摘要。先不自动开任务，也不主动发微信。
4. 再验证微信快速反馈和真实任务落点。保留本人配合的 W1–W5，正式切换前完成费用、恢复与安装包检查。
## 核对依据
Git 树 7242bfa 与 c1397c1:apps/agentherd 相同，原始 1044 个文件。当前目录 1098 个文件，新增 54、修改 130、删除 0。统计范围仅 apps/agentherd。Host 方法名保留不保证参数或行为兼容。
短码 T1–T9、B2、D、E、P6 查 docs/lulu-agentherd-migration.md；微信查 docs/lulu-weixin.md；对照查 docs/lulu-t9-de.md；最新运行时间线查 docs/lulu-archive.md。
ADR 编号查 apps/agentherd/docs/adr；规范08 查 apps/agentherd/docs/spec/08-herder-interaction.md；渠道查 apps/agentherd/packages/channel-feishu。接口清单来自 packages/host/src/api.ts 的 HOST_METHODS，未逐一执行有副作用的方法。

## Host 接口对照

新增：setupLocal, goalReminder, weixinShared, weixinTurn, weixinStart, weixinContinue

保留：status, tasks, transcript, taskActions, herderActivity, herderContext, herderMessages, herderContextFold, herderContextText, memories, editMemory, ownerProfile, setProfile, forgetMemory, restoreMemory, providers, models, putService, removeService, setKey, chooseModel, testModel, subscriptions, startLogin, answerLogin, cancelLogin, probeModels, foundServices, findServices, addFoundService, hideFoundService, showFoundServices, setupFeishu, cancelSetup, setupState, updateSettings, modelTiers, setModelTiers, reconnect, agents, installAgent, cancelInstall, removeAgent, verifyAgent, apps, setComposioKey, connectApp, disconnectApp, socials, enableSocial, disableSocial, socialLoginCode, socialLogout, testSocial, setSocialWatch, watches, setWatchPaused, removeWatch, lark, connectLark, testLark, logoutLark, grantLark, connectionActions, setActionChoice, feeds, setFeed, westock, setWestockEnabled, installWestock, removeWestock, testWestock, danjuan, connectDanjuan, cancelDanjuanLogin, testDanjuan, logoutDanjuan, pet, petSay, petPress, stopTask, pluginCatalog, plugins, previewPlugin, installPlugin, setPlugin, removePlugin, wecom, startWecomLogin, cancelWecomLogin, disconnectWecom, dingtalk, startDingTalkLogin, cancelDingTalkLogin, disconnectDingTalk, mailbox, mailboxAdd, mailboxSet, mailboxRemove, mailboxRun, mailboxTry, docs, doc, checkDoc, createDoc, createDocFolder, renameDoc, moveDoc, saveDoc, removeDoc, pinDoc
