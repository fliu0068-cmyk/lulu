import { readFileSync } from "node:fs";
import { chatScopes, gateway, isPaired, openProfile } from "./profile.mjs";

async function run() {
  const mode = process.argv[2];
  if (!["--ids", "--pair", "--pair-node"].includes(mode) || process.argv.length !== 3) {
    throw Error("Usage");
  }
  const profile = openProfile(process.env, mode === "--ids");
  if (mode === "--ids") {
    console.log(JSON.stringify({
      operatorDeviceId: profile.operator.deviceId,
      macNodeId: profile.node.deviceId,
      sessionKey: profile.sessionKey,
    }));
    return;
  }

  // The bootstrap token never enters a renderer, a command argument or a file
  // in the profile. Only per-device grants returned by the host are retained.
  if (process.stdin.isTTY) throw Error("Use standard input.");
  const token = readFileSync(0, "utf8").trim();
  if (token.length === 0 || token.length > 4096 || /\s/.test(token)) throw Error("Invalid input.");
  const role = mode === "--pair" ? "operator" : "node";
  const ready = Promise.withResolvers();
  const client = gateway(profile, role, {
    onHelloOk: (hello) => ready.resolve(hello),
    onConnectError: (err) => ready.reject(err),
    onClose: () => ready.reject(Error("Connection closed.")),
  }, token);
  const timeout = setTimeout(() => ready.reject(Error("Timeout.")), 35_000);
  try {
    client.start();
    const { auth } = await ready.promise;
    if (auth?.role !== role || !isPaired(profile, role) ||
        (role === "operator" && !chatScopes.every(scope => auth.scopes?.includes(scope)))) {
      throw Error("Missing device grant.");
    }
    console.log(role === "node" ? "Mac 设备已配对。请核对节点命令授权。" : "桌宠已配对。");
  } finally {
    clearTimeout(timeout);
    await client.stopAndWait();
  }
}

run().catch(() => {
  console.error("未完成配对。先运行 --ids，核对连接地址、输入和主机待审批设备，再重试。");
  process.exitCode = 1;
});
