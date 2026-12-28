// The pinned SDK may exit, print raw QR links or prompt on stdout. Only the
// two recognized prompts and a freshly rendered PNG cross the private IPC.
if (import.meta.main && process.send) {
  process.once("disconnect", () => process.exit(1));
  const request = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.protocol !== "https:" || !url.hostname.endsWith(".weixin.qq.com") ||
        url.port || url.username || url.password ||
        !["/ilink/bot/get_bot_qrcode", "/ilink/bot/get_qrcode_status"].includes(url.pathname))
      process.exit(1);
    return request(input, { ...init, redirect:"error" });
  };
  process.stdout.write = (text) => {
    if (text === "输入手机微信显示的数字，以继续连接：" ||
        text === "❌ 你输入的数字不匹配，请重新输入：") process.send({event:"verify"});
    if (typeof text === "string" && text.includes("正在刷新二维码")) process.exit(2);
    return true;
  };
  try {
    const { login } = await import("../transport.mjs");
    const auth = await login((png) => {
      if (png.length > 200000 || !/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/u.test(png))
        throw Error("invalid image");
      process.send({event:"qr",png});
    });
    if (JSON.stringify(auth).length > 16384) throw Error("account");
    process.send({event:"account",auth}, (error) => process.exit(error ? 1 : 0));
  } catch { process.exit(1); }
}
