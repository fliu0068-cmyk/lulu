import { journey } from "./journey.ts";

const report = await journey();
if (process.argv.includes("--json")) console.log(JSON.stringify(report, null, 2));
else {
  console.log("Lulu · 本地合成演示\n模型、原文和微信均为离线替身。未接入账号。\n");
  for (const m of report.messages) {
    const label =
      m.source === "history"
        ? "历史"
        : m.role === "assistant"
          ? "噜噜"
          : m.source === "desktop"
            ? "电脑"
            : "手机";
    console.log(`${m.seq}  ${label}  ${m.text}\n`);
  }
  console.log(
    `两端核对同一版正文。重复导入新增 ${report.secondImport.records} 条，重连多发 ${report.extraNotificationsOnReconnect} 条。`,
  );
}
