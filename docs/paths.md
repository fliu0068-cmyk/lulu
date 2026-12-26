# Lulu 路径兼容

仓库已从 mini-harness 更名为 lulu。新克隆使用 `git clone https://github.com/fliu0068-cmyk/lulu.git`。已有 HTTPS 克隆可在原仓库执行以下命令，无需重新下载。

```sh
git remote set-url origin https://github.com/fliu0068-cmyk/lulu.git
git remote -v
```

SSH 用户使用 `git@github.com:fliu0068-cmyk/lulu.git`。克隆目录可自定，下表的源码路径从仓库根目录算起，文档链接相对于所在文件。

| 路径或入口 | 当前处理 |
| --- | --- |
| 本机原目录 mini-harness | 同级相对符号链接指向 lulu，共用同一份 .git、.env 和本地依赖 |
| 启动噜噜.command | 在用户或系统的应用程序目录中查找带原生微信通道的已安装应用，见[安装指南](lulu-install.md) |
| 安装噜噜.command | 从源码构建镜像，版本由所选源码决定，见[源码构建](lulu-install.md#从源码构建) |
| mini-harness、mini-migrate、mini_harness | 保留工作台命令、Python 包名和导入路径。工作台版本独立于桌面产品 |
| apps/agentherd、@agentherd/*、scripts/lulu-v2 | 保留技术目录与工作区包名，避免破坏模块解析和构建 |
| MiniHarness-Lulu、MiniHarness-Lulu-Goals、MiniHarness-Lulu-Weixin | 迁移时保留的旧数据目录。原生通道不导入旧对话或恢复旧任务 |
| ~/.lulu-wx-*、local.miniharness.lulu 系列标识 | 保留绑定档案、数据库和应用身份，不在改名时导入、复制或清空数据 |

旧目录链接只在本次迁移的电脑上创建。其他电脑可以保留原目录名。若要同步改名，先关闭相关应用，在父目录确认 lulu 尚不存在，再将 mini-harness 重命名为 lulu，并执行 `ln -s lulu mini-harness`。遇到同名目录时不要覆盖。移动整个项目时一并保留链接，或在原位置重新建立指向新目录的链接。虚拟环境和外部快捷方式可能仍记录旧绝对路径。

新脚本应从脚本文件位置解析仓库路径，避免依赖当前终端目录、用户名或固定仓库名。仅备份一次真实目录，避免递归遍历兼容链接。不要把绑定档案或 .env 提交到 Git。
