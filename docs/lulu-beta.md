# Lulu 1.0 Beta · macOS 源码预览

[发布页](https://github.com/fliu0068-cmyk/lulu/releases/tag/v1.0.0-beta.1)提供源码压缩包及 SHA-256 校验值。需要本机构建桌面端，暂未提供经 Apple 公证的安装包。旧版用户可以保留原应用和数据目录。

## 取得源码

可以下载发布附件和同页的 `SHA256SUMS`，在下载目录运行以下命令。

```sh
shasum -a 256 -c SHA256SUMS
tar -xzf Lulu-v1.0.0-beta.1-source.tar.gz
cd Lulu-v1.0.0-beta.1
```

也可以用 Git 固定到同一版本。两种方法任选其一。

```sh
git clone --branch v1.0.0-beta.1 --depth 1 https://github.com/fliu0068-cmyk/lulu.git
cd lulu
```

## 安装依赖与测试

准备 macOS、Xcode 命令行工具、Node.js 24、pnpm 11 和 Python 3。以下命令从仓库根目录执行。桌面端和微信端各有一套依赖，两套都要安装。

```sh
(cd apps/agentherd && pnpm install --frozen-lockfile)
(cd scripts/lulu-v2/weixin && npm ci)
(cd scripts/lulu-v2/weixin-supervisor && node --test *.test.mjs ../weixin/*.test.mjs)
```

## 首次运行

1. 在仓库根目录本地创建 `.env`，设置 `DEEPSEEK_API_KEY`。请保护好文件权限，不要共享密钥、绑定库或日志。模型请求可能收费，任务文本、相关文件内容和必要的界面信息可能发送给模型服务商。
2. 在新的源码目录中执行以下构建命令。它会下载当前平台的执行器，在本地打包候选应用。最后一步仅在独立预览目录不存在时复制候选包，供主管冷启动使用。若该目录已存在，请先核对版本。

```sh
(
  set -e
  cd apps/agentherd/apps/desktop
  pnpm run fetch-agents
  node scripts/package-mac.ts --local-preview --candidate
  base="release/mac-$(node -p 'process.arch')-preview"
  if [ ! -e "$base-independent" ]; then
    ditto "$base-candidate" "$base-independent"
  fi
)
```

3. 首次绑定本人微信时运行 `scripts/lulu-v2/weixin/绑定微信.command` 并扫码。确认没有其他监听、退出已有预览桌宠后，运行 `scripts/lulu-v2/weixin/启用语音候选版和微信.command` 完成桌面关联。看到连接成功后，在该终端按 Ctrl+C 停止旧监听，再切换主管。已有正常绑定的用户无需重新扫码。
4. 如需操作应用，阅读并运行 `scripts/lulu-v2/weixin-supervisor/build-computer.command`，在 macOS 辅助功能中授权 Lulu Computer Plus。已有该组件时保留现有签名。网页读取和旧版界面工具各有独立组件，见[组件目录](../scripts/lulu-v2/weixin-supervisor/)。

## 切换与回退

既有监听在另一份检出时，先将环境变量 `LULU_PREVIOUS_SUPERVISOR` 指向其主管目录的绝对路径。请先备份本地配置，等待在途任务及审批结束。重启会短暂中断轮询并清除临时授权。以下命令从新检出的根目录执行。

```sh
cd scripts/lulu-v2/weixin-supervisor
./switch.command check
# 仅在预检通过并准备切换时运行
./switch.command restart
```

检查日志中的轮询连接提示，再运行 `./switch.command check` 核对单监听。源码压缩包没有 Git 元数据，日志版本可能显示为 `unversioned`。

- 在微信发送「旧版模式」可切回旧的对话处理，发送「新版模式」恢复。
- 要切换整个监听进程，在主管目录执行 `./switch.command original`。若发现多个监听或应用权限缺失，先排查原因，避免重复启动。

## 如何判断任务完成

先用无敏感内容试用。让 Lulu 新建一份样例报告，再给同一任务补充第二份文件的要求。核对任务编号、目录、两份文件内容和回读结果。附件外发需单独核对收件人和实际到达情况。锁屏、应用未暴露控件或任务版本变化时，Lulu 可能要求人工处理。

[验证记录和限制](lulu-weixin-release-2026-12-18.md) · [回到首页](../README.md)
