// Loaded only by the built-manager check. Reject every unrecognized network path.
// The fixture writes safe event names, never requests, credentials or response data.
import { createDecipheriv, createHash, randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const file = (name) => join(process.env.HOME, name);
const scenario = () => readFileSync(file("fixture"), "utf8");
const note = (value) => appendFileSync(file("events"), `${value}\n`);
const synthetic = (value) =>
  createHash("sha256")
    .update(process.env.HOME + value)
    .digest("hex");
const owner = "phone",
  bot = "fixture";
const unsafe = () => {
  note("unsafe");
  throw Error("unexpected provider request");
};
let ticket;
const original = Buffer.from("合成回答");
const continuityWire = new Map([
  ["合成回答", "wire first reply"],
  ["你在电脑上说「合成电脑追问」", "wire Mac turn"],
  ["合成接续回答", "wire second reply"],
]);
const wait = (signal) =>
  new Promise((_, reject) => {
    const stop = () => reject(Error("aborted"));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
globalThis.fetch = async (input, init) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (req.redirect !== "error") note("redirect permitted");
  const mode = scenario();
  const json = (value) => Response.json(value);
  if (
    url.href ===
    "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions"
  ) {
    const body = await req.json();
    if (
      !mode.startsWith("switch") ||
      req.method !== "POST" ||
      req.redirect !== "error" ||
      req.headers.get("authorization") !== "Bearer sk-sp-" + synthetic("target") ||
      body.model !== "deepseek-v4.1-flash-1214" ||
      body.enable_thinking !== false ||
      body.stream !== true ||
      body.max_tokens !== 128
    )
      unsafe();
    note("tokenPlan");
    if (mode === "switch-failure") return new Response(null, { status: 401 });
    const data = JSON.stringify({
      id: "fixture",
      object: "chat.completion.chunk",
      model: body.model,
      choices: [
        { index: 0, delta: { role: "assistant", content: "套餐合成回答" }, finish_reason: "stop" },
      ],
    });
    return new Response(`data: ${data}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  }
  if (url.origin === "https://api.deepseek.com" && url.pathname === "/chat/completions") {
    if (
      mode.startsWith("switch") &&
      req.headers.get("authorization") !== "Bearer sk-" + synthetic("original")
    )
      unsafe();
    const body = await req.json();
    if (body.model !== "deepseek-flash" || body.max_tokens !== 128) throw Error("model");
    note("model");
    if (mode === "offline" || mode === "model-failure") return new Response(null, { status: 401 });
    let content = "合成回答";
    if (mode === "continuity") {
      const conversation = JSON.stringify(body.messages);
      if (!conversation.includes("合成提问")) throw Error("missing phone turn");
      if (conversation.includes("合成电脑追问")) {
        if (!conversation.includes("合成回答")) throw Error("missing prior answer");
        content = "合成接续回答";
      }
    }
    const data = JSON.stringify({
      id: "fixture",
      object: "chat.completion.chunk",
      model: body.model,
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }],
    });
    return new Response(`data: ${data}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  }
  if (url.origin === "https://novac2c.cdn.weixin.qq.com" && url.pathname === "/c2c/upload") {
    note("upload");
    if (
      mode !== "originals-pickup" ||
      !ticket ||
      req.method !== "POST" ||
      req.credentials !== "omit" ||
      req.headers.has("authorization") ||
      url.searchParams.get("encrypted_query_param") !== "synthetic" ||
      url.searchParams.get("filekey") !== ticket.filekey
    )
      unsafe();
    const wire = Buffer.from(await req.arrayBuffer());
    const decipher = createDecipheriv("aes-128-ecb", Buffer.from(ticket.aeskey, "hex"), null);
    const bytes = Buffer.concat([decipher.update(wire), decipher.final()]);
    if (wire.length !== ticket.filesize || !bytes.equals(original)) unsafe();
    return new Response(null, { headers: { "x-encrypted-param": "synthetic-original" } });
  }
  if (url.origin !== "https://ilinkai.weixin.qq.com") unsafe();
  switch (url.pathname) {
    case "/ilink/bot/get_bot_qrcode":
      note("qr");
      return json({
        qrcode: randomUUID(),
        qrcode_img_content: `https://example.invalid/${randomUUID()}`,
      });
    case "/ilink/bot/get_qrcode_status": {
      if (mode === "wait") return wait(req.signal);
      if (mode === "expired") return json({ status: "expired" });
      if (mode === "verify" && url.searchParams.get("verify_code") !== "1234")
        return json({ status: "need_verifycode" });
      return json({
        status: "confirmed",
        ilink_user_id: mode === "other" ? "different" : owner,
        ilink_bot_id: mode === "bot" ? "other" : bot,
        baseurl: mode === "invalid" ? "http://example.invalid" : url.origin,
        bot_token: synthetic(mode === "bot" ? "new login" : "login"),
      });
    }
    case "/ilink/bot/getuploadurl": {
      note("ticket");
      if (
        !["originals-pickup", "originals-revoke"].includes(mode) ||
        req.method !== "POST" ||
        req.headers.get("authorization") !== `Bearer ${synthetic("login")}`
      )
        unsafe();
      ticket = await req.json();
      if (
        ticket.to_user_id !== owner ||
        ticket.media_type !== 3 ||
        ticket.rawsize !== original.length ||
        ticket.rawfilemd5 !== createHash("md5").update(original).digest("hex")
      )
        unsafe();
      if (mode === "originals-revoke") {
        note("ticket held");
        for (let i = 0; i < 300 && scenario() !== "originals-released"; i++)
          await delay(15, undefined, { signal: req.signal });
        if (scenario() !== "originals-released") unsafe();
        note("ticket released");
      }
      return json({ upload_param: "synthetic" });
    }
    case "/ilink/bot/getupdates": {
      const body = await req.json();
      if (mode === "bot" || mode === "new-owner-message") {
        if (req.headers.get("authorization") !== `Bearer ${synthetic("new login")}`) unsafe();
        if (!body.get_updates_buf) return json({ ret: 0, msgs: [], get_updates_buf: "new-drain" });
        if (!["new-drain", "new-received"].includes(body.get_updates_buf)) unsafe();
        if (mode === "new-owner-message" && body.get_updates_buf === "new-drain")
          return json({
            ret: 0,
            get_updates_buf: "new-received",
            msgs: [
              {
                from_user_id: owner,
                to_user_id: "other",
                message_type: 1,
                message_id: "821",
                create_time_ms: Date.now(),
                context_token: synthetic("new context"),
                item_list: [{ type: 1, text_item: { text: "合成提问" } }],
              },
            ],
          });
        await delay(10, undefined, { signal: req.signal });
        return json({ ret: 0, msgs: [], get_updates_buf: body.get_updates_buf });
      }
      if (mode === "expired-poll") return json({ ret: -14 });
      if (mode === "recover-poll") note("recovered");
      if (mode === "offline") {
        note("offline");
        return new Response(null, { status: 503 });
      }
      if (!body.get_updates_buf) return json({ ret: 0, msgs: [], get_updates_buf: "drained" });
      const cursor = body.get_updates_buf;
      const pickup =
        (mode === "originals-pickup" && cursor === "received") ||
        (mode === "originals-revoke" && cursor === "originals-pickup");
      if (cursor === "drained" || pickup) {
        note("phone");
        return json({
          ret: 0,
          get_updates_buf: pickup ? mode : "received",
          msgs: [
            {
              from_user_id: owner,
              to_user_id: bot,
              message_type: 1,
              message_id: pickup ? (mode === "originals-pickup" ? "742" : "743") : "741",
              create_time_ms: Date.now(),
              context_token: synthetic("context"),
              item_list: [
                {
                  type: 1,
                  text_item: { text: pickup ? "把《合成.md》第1版发到我的微信" : "合成提问" },
                },
              ],
            },
          ],
        });
      }
      if (mode !== "pending")
        return json({
          ret: 0,
          msgs: [],
          get_updates_buf: cursor.startsWith("originals-") ? cursor : "received",
        });
      return wait(req.signal);
    }
    case "/ilink/bot/sendmessage": {
      const { msg } = await req.json();
      if (mode === "new-owner-message") {
        if (
          req.headers.get("authorization") !== `Bearer ${synthetic("new login")}` ||
          msg.to_user_id !== owner ||
          msg.context_token !== synthetic("new context")
        )
          unsafe();
        note("new reply");
      } else if (msg.to_user_id !== owner || msg.context_token !== synthetic("context")) {
        note("unsafe");
        throw Error("context mismatch");
      }
      if (mode === "continuity") {
        const sent = msg.item_list?.length === 1 && msg.item_list[0].text_item?.text;
        note(continuityWire.get(sent) ?? "unsafe");
      }
      const item = msg.item_list?.[0];
      if (item?.type === 4) {
        note("file");
        const file = item.file_item;
        if (
          mode !== "originals-pickup" ||
          !ticket ||
          msg.item_list.length !== 1 ||
          file?.file_name !== "合成.md" ||
          file.len !== String(original.length) ||
          file.media?.encrypt_query_param !== "synthetic-original" ||
          file.media.aes_key !== Buffer.from(ticket.aeskey).toString("base64")
        )
          unsafe();
      }
      if (
        mode === "originals-pickup" &&
        item?.text_item?.text?.includes("微信已受理《合成.md》第 1 版原件")
      )
        note("file accepted");
      note("send");
      if (mode === "redirect") {
        note("redirect response");
        // Fetch rejects a redirect in error mode before making another request.
        throw new TypeError("synthetic redirect");
      }
      if (mode === "lost") throw Error("unknown submission");
      if (mode === "reject") return json({ ret: -14 });
      return json({ ret: 0 });
    }
    default:
      return unsafe();
  }
};
