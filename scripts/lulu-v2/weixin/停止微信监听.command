#!/bin/zsh -f
set -eu
cd "${0:A:h}"
found=0
supervisor="${PWD:h}/weixin-supervisor"
for pid in $(/usr/bin/pgrep -u "$UID" -f '^node listener[.]mjs$' || true); do
  if /usr/sbin/lsof -a -p "$pid" -d cwd -Fn | /usr/bin/grep -Fxq "n$supervisor"; then
    kill -TERM "$pid"
    found=1
  fi
done
for pid in $(/usr/bin/pgrep -u "$UID" -f '^node main[.]mjs (preview|control|chat|echo)$' || true); do
  if /usr/sbin/lsof -a -p "$pid" -d cwd -Fn | /usr/bin/grep -Fxq "n$PWD"; then
    kill -TERM "$pid"
    found=1
  fi
done
if (( found )); then
  echo "已请求停止微信监听。桌宠及已提交任务仍在电脑上运行。"
else
  echo "没有找到本项目的微信监听进程。"
fi
