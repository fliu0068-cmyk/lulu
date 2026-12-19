// 设置 › 飞书: the binding and the connection, 重新绑定 in a dialog, and 重新连接 after an error.

import { MessageSquare, QrCode, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { call, useApp } from "../store";
import { FeishuSetup } from "./FeishuSetup";
import { canReconnect, channelErrorLabel } from "./labels";
import { Modal } from "./Modal";
import { ReconnectButton } from "./ReconnectButton";
import { Badge, Button, Group, IconTile, Row, Section } from "./ui";

export function FeishuSection() {
  const channel = useApp((s) => s.status?.channel);
  const [binding, setBinding] = useState(false);
  if (channel === undefined) return null;
  const bound = channel.bound && !channel.local;
  const switchLocal = async () => {
    const status = await call((h) => h.setupLocal());
    if (status) useApp.setState({ status });
  };
  const error = channel.error !== undefined && channel.error !== "" ? channel.error : undefined;
  return (
    <Section title="消息与审批">
      <Group>
        <Row
          icon={
            <IconTile tone={bound ? "blue" : "gray"}>
              <MessageSquare size={15} strokeWidth={1.75} />
            </IconTile>
          }
          title={bound ? "已绑定飞书" : channel.local ? "本机桌宠" : "未绑定飞书"}
          description={
            bound
              ? channel.appId !== undefined
                ? `应用 ${channel.appId}`
                : "飞书机器人已就绪"
              : channel.local
                ? "在桌宠里查看进度、回复消息和处理审批。用微信控制电脑时，请保留本机模式。"
                : "扫码后任务进度和审批请求会发到飞书"
          }
          trailing={
            <Button variant="secondary" onClick={() => setBinding(true)}>
              <QrCode size={13} />
              {bound ? "重新绑定" : channel.local ? "切换到飞书" : "绑定飞书"}
            </Button>
          }
        />
        {bound && (
          <Row
            title="本机桌宠"
            description="切回本机后，消息和审批将不再发到飞书。再次使用飞书需重新扫码。"
            trailing={
              <Button variant="secondary" onClick={switchLocal}>
                切换到本机
              </Button>
            }
          />
        )}
        {bound && (
          <Row
            icon={
              <IconTile tone={channel.connected ? "green" : error !== undefined ? "red" : "amber"}>
                {error !== undefined ? (
                  <TriangleAlert size={15} strokeWidth={1.75} />
                ) : (
                  <span className="h-2 w-2 rounded-full bg-current" />
                )}
              </IconTile>
            }
            title="连接"
            description={
              error !== undefined ? (
                <span className="selectable text-danger-text">{channelErrorLabel(error)}</span>
              ) : channel.connected ? (
                "正在接收飞书消息"
              ) : (
                "正在连接…"
              )
            }
            trailing={
              canReconnect(channel) ? (
                <ReconnectButton />
              ) : (
                <Badge tone={channel.connected ? "green" : "amber"}>
                  {channel.connected ? "已连接" : "未连接"}
                </Badge>
              )
            }
          />
        )}
      </Group>
      {channel.local && canReconnect(channel) && (
        <Row title="本机通道未连接" trailing={<ReconnectButton />} />
      )}
      {binding && (
        <Modal
          title={bound ? "重新绑定飞书" : "绑定飞书"}
          description={
            channel.local
              ? "用飞书扫码后，噜噜会创建机器人并切换到飞书。切回本机前，微信无法启动电脑任务。"
              : "用飞书扫码，噜噜会创建并使用新的机器人。"
          }
          onClose={() => setBinding(false)}
        >
          <FeishuSetup autoStart />
        </Modal>
      )}
    </Section>
  );
}
