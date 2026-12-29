# Lulu 可选项目设备组件

[English](README.md)

这个包在项目设备上处理个人版发来的任务。它需要 Node.js 24 或更高版本，无第三方运行时依赖，也没有安装钩子。它不会扫描可执行程序、自动重试或在后台监听。卸载后，个人客户端和对话服务仍能独立使用。

## 在隔离目录中构建、安装和卸载

在 AgentHerd 工作区根目录执行。将 `NEW_PACKAGE` 设为尚未创建的构建目录路径，`ARCHIVES` 设为已有的打包输出目录，`EMPTY_TEST_PROJECT` 设为空测试项目。另用一个私有目录保存设备任务日志，方便卸载后查询未结任务。

```sh
node packages/project-extension/bin/build.ts "$NEW_PACKAGE"
npm pack "$NEW_PACKAGE" --pack-destination "$ARCHIVES" --offline --ignore-scripts
npm install --prefix "$EMPTY_TEST_PROJECT" --no-audit --no-fund --offline --ignore-scripts "$ARCHIVES/lulu-project-device-0.1.0.tgz"
npm uninstall --prefix "$EMPTY_TEST_PROJECT" --no-audit --no-fund --offline --ignore-scripts @lulu/project-device
```

要检查本地安装包，可运行
`node packages/project-extension/bin/check-installed.ts "$ARCHIVES/lulu-project-device-0.1.0.tgz"`。
检查脚本在新建的临时项目中安装组件，逐字节核对包内的中英文指南，再以空环境和受限文件访问启动独立的 Node 进程。脚本验证成果并卸载组件，随后用原配对客户端从原对话找回补丁，用 Git 检查补丁，并确认其他用户无法读取。

## 接入一项已经授权的任务

设备管理者在本机登记工作区、文件、源文件的准确摘要和允许的修改。示例只返回一行改动的统一差异补丁，源文件保持原样。请在另一份工作副本中用 `git apply --check --unidiff-zero` 检查。服务传来的请求不能指定本机源码路径、Shell 命令或工具参数。

```js
import { openProjectDevice, previewReplacement } from "@lulu/project-device";

const device = openProjectDevice({
  device: "desk", project: "sample", journal: privateJournalPath,
  online: () => connection.isCurrent(),
  permitted: task => task === "preview" && localPolicy.permitsPreview(),
  tasks: {
    preview: previewReplacement(workspace, "add.ts", reviewedSha256,
      "export const add = (a, b) => a - b;",
      "export const add = (a, b) => a + b;"),
  },
});
// 这里只传入已验证身份的请求和取消信号。
const reply = await device.exchange(frame, signal);
device.close();
```

独立嵌入个人服务的应用负责提供路由，绑定本人、设备、项目和交换函数。托管档案和独立提醒档案不接受这个路由。私有传输和执行策略要单独配置。请勿把这个库直接暴露为无需验证身份的服务，也不要把本人数据库、对话历史、个人服务凭据或通用 Shell 交给执行进程。

只登记可信的本机进程和任务。这个库不提供操作系统级沙箱。任务需限制执行范围，支持取消，并且只读或可撤销。其他执行器已经产生的影响无法由这个库撤销。

1. 本人新发一条 `/project sample run preview`，启动登记好的预览任务。
2. 引用原请求或登记消息，发送 `/project sample status` 查询，或发送 `/project sample cancel` 取消。
3. 指令的有效期为五分钟。设备离线时不排队。提交结果不确定时先查状态，保留原设备任务日志以便找回回执。更换设备后会话不同，安装组件不会自动续跑旧任务。

卸载前先断开路由并关闭设备。只卸载软件包，保留用于后续查询的私有任务日志。已保存的成果留在原对话里，设备不在线时也能读取。
