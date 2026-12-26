# Lulu · 在手机上拿到成果之后

## 开发分支的写入凭据

[#82](https://github.com/fliu0068-cmyk/lulu/issues/82) 在每次批准后按配对、任务和文件名锁定当前写入。只接受相同请求和工具调用对应的完成通知。即使内容相同，新的失败记录也会使旧取件失效。展示时按批准时间和写入顺序分页，每页最多五份，列表编号与本次翻页各有五分钟有效期。文件仍受批准后 24 小时限制。没有准确凭据的旧记录不能反推成功。

[验收条件](lulu-weixin-acceptance.md#开发源码的网页取件凭据)覆盖了同名失败、重启和大量无关记录。该改动只核对取件资格，未开放无引用直接发送。下文保留历史版本的选择方式。

[用户取件步骤](README.md#在微信取回网页) · [#20 附件验收](https://github.com/fliu0068-cmyk/lulu/issues/20) · [任务计划](lulu-native-next-plan.md)

## E1 是继续修改、查看还是带走原件

12 月 23 日的探索把四种后续动作分开。离开 Mac 后只收到路径，无法判断原件能否在手机使用，因此先做本人明确索取的单个 HTML。1.0.4 已交付这个入口，真实设备收件仍未验证。

| 用户目的 | 现有依据 | 不能据此承诺 |
| --- | --- | --- |
| 把标题改蓝 | 引用原任务续办，另批写入。见[跟进计划](plans/2026-12-23-2059-feat-lulu-follow-up-plan.md) | 续改许可不包括发送原件，引用也不授予权限 |
| 先看一下 | 可以用摘要说明检查过的内容。在本机渲染测试样本可复核显示效果 | 未提供自动截图、静态预览、公开链接或任意文档首页外发 |
| 发我这份 | [Host](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/packages/host/src/weixin-pages.ts)核对写入和当前字节，[微信通道](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/scripts/lulu-v2/weixin/native-channel.mjs)验证引用、编号与本人绑定 | 不按聊天路径和文件名猜测。入站附件限制不能当成出站上限 |
| 回 Mac 查看 | [桌面文件策略](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/apps/desktop/src/main/open-file.ts)可打开支持的文档，HTML 在 Finder 中定位 | 本机文件卡片不证明文件已经发到手机 |

## E2 同名和旧版本

用两项独立任务各创建一个 `hello.html`。先取 A，再批准修改 A。引用 A 的旧报告不能取到修改版或 B。没有留存可核对的旧版时，重新选择。文件变化、无效引用、链接、过期、换绑和重放都需检查实际上传次数。服务响应不明确时先核对手机，不自动重发。

| 基线 | 可复核的变化 | 依赖和缺口 |
| --- | --- | --- |
| [1.0.4 的取件决定](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/docs/adr/0136-lulu-weixin-page-pickup.md) | 新鲜完整引用或一次性编号绑定一次写入。按需读取原件，校验不通过就停止 | 同名且同大小时，列表里只能再看任务标题和任务编号。恢复后的普通摘要可能没有取件选项 |
| [#53](https://github.com/fliu0068-cmyk/lulu/pull/53) 草稿 | 完成报告和列表增加共同版本标记，编号过期后可重新比对 | 标记仅供辨认，不能单独取件。1.0.4 没有这个字段 |
| [#60](https://github.com/fliu0068-cmyk/lulu/pull/60) 草稿 | 依赖 #53。桌宠先完成、本人稍后来信时，重新核实原任务、回执、尝试和版本，符合条件才在摘要中提供取件 | [恢复取件决策](https://github.com/fliu0068-cmyk/lulu/blob/f3aac54c9f4eb015e037edd3188e316bf80b9647/apps/agentherd/docs/adr/0151-recovered-page-pickup.md)仍要求主动索取。仅有摘要不能触发附件发送 |

## 验收与仍待观察的选择

[发布版样例](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/scripts/lulu-v2/weixin/page-journey.test.mjs)用本机 Pi 和模拟微信比对两次批准后的文件，检查拒绝、重复消息与两个旧项目。后续联合演练的浏览器检查和手机缺口分列在[验收记录](lulu-weixin-acceptance.md)。

只有在本人同意的无隐私样例上，才分别记录接口响应、手机收到、打开和内容一致。网页核对标题与改动，并在手机上验证无法引用时从两份同名网页中按编号取回指定原件。文档预览则还要考虑批注、作者和修订信息。扩展其他文件类型、自动渲染或外部分享仍待独立决定。
