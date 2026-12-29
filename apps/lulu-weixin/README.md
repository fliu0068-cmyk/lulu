# Lulu 的微信适配层

运行配置只加载此目录，插件和渠道 ID 仍为 `openclaw-weixin`。将 `plugins.entries.openclaw-weixin.config.officialDirectory` 指向操作者核准的腾讯 `@tencent-weixin/openclaw-weixin@2.4.10` 安装目录。腾讯包应能解析同一依赖树中的 `openclaw@2026.12.23`。登录配置单独使用官方包。不要同时注册两个微信插件或启动两个接收器。

## 身份从哪里来

腾讯包负责登录、鉴权、接收、回复和发送。适配层调用其编译入口的 `register`，只在选定账户的 `gateway.startAccount` 中包装本次调用的入站上下文。本人选择取自 `plugins.entries.lulu.config.weixin`，不得由消息正文提供。启动前仍须由宿主检查唯一的已扫码账户、本人选择和授权名单。

腾讯 2.4.10 的 `processOneMessage` 在完成自身授权与路由解析后才调用 `finalizeInboundContext`。适配层核对来源、账号、私聊对象和主会话，在该边界补齐发送者、会话对象以及 `ChannelContext.chat.luluMessageId`。该字段保存平台给出的完整字符串 ID。腾讯的进度运行 ID 可以与消息 ID 不同。

Lulu 的 `before_dispatch` 只暂存本条正文。引用、模型提示词、附件标签及随机的本地消息 ID 均不能充当本人证据。插件在 `before_prompt_build` 核对渠道上下文后绑定运行 ID，完成时再核对一次。发往指定账户之外、收件人不符或带线程的主动投递会被拒绝。

## 中断和恢复

启用主动性后，收到已确认私聊就先暂停旧的主动开口。在宿主给出具体会话之前，`lulu/*.inbound/` 中的空文件只标记尚未核对的消息，文件名使用消息 ID 和内容的摘要。准确的原消息再次抵达时，插件可把对应标记交接给持久化的主动性模块。进程重启、同一人的新消息、账号不符或缺少平台 ID 都不能代为解除。无法核对时应保留标记并检查渠道记录。摘要不能当作保密机制，档案目录必须私有。

桌宠在收到消息时还没有设备级认证，只短暂推迟主动开口。收到签名设备上下文前不会写入本人事件。可选主动性存储损坏时，当前经验证的普通对话和本轮工具可以继续。服务内对最近 4096 个来源及会话标识去重，主动性核心可用时另有持久化去重。发生存储故障后，不能依靠内存跨重启防重，各类有副作用的工具仍须使用自己的幂等记录。

## 离线验证

在仓库根目录执行 `node --test apps/lulu-weixin/test/*.test.mjs`。实际包检查默认查找 `apps/lulu-openclaw/node_modules/@tencent-weixin/openclaw-weixin`，也可用 `LULU_WEIXIN_PACKAGE` 指定安装目录。未安装且没有显式指定时，该项会显示跳过。测试在全新临时目录执行 `openclaw plugins inspect openclaw-weixin --runtime --json`，分别核对官方包注册成功和缺少官方包时注册失败，结束后自动回收。只检查清单可能漏掉注册错误。本测试不登录、不启动轮询，也不证明真实手机收件。
