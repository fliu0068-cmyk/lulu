// Loaded only by the built-manager check. Reject every unrecognized network path.
// The fixture writes safe event names, never requests, credentials or response data.
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const file = (name) => join(process.env.HOME, name);
const scenario = () => readFileSync(file("fixture"), "utf8");
const note = (value) => appendFileSync(file("events"), `${value}\n`);
const synthetic = (value) =>
  createHash("sha256")
    .update(process.env.HOME + value)
    .digest("hex");
const owner = "phone",
  bot = "fixture";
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
  if (url.origin === "https://api.deepseek.com" && url.pathname === "/chat/completions") {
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
  if (url.origin !== "https://ilinkai.weixin.qq.com") throw Error("network disabled");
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
        bot_token: synthetic("login"),
      });
    }
    case "/ilink/bot/getupdates": {
      const body = await req.json();
      if (mode === "expired-poll") return json({ ret: -14 });
      if (mode === "recover-poll") note("recovered");
      if (mode === "offline") {
        note("offline");
        return new Response(null, { status: 503 });
      }
      if (!body.get_updates_buf) return json({ ret: 0, msgs: [], get_updates_buf: "drained" });
      if (body.get_updates_buf === "drained") {
        note("phone");
        return json({
          ret: 0,
          get_updates_buf: "received",
          msgs: [
            {
              from_user_id: owner,
              to_user_id: bot,
              message_type: 1,
              message_id: "741",
              create_time_ms: Date.now(),
              context_token: synthetic("context"),
              item_list: [{ type: 1, text_item: { text: "合成提问" } }],
            },
          ],
        });
      }
      if (mode !== "pending") return json({ ret: 0, msgs: [], get_updates_buf: "received" });
      return wait(req.signal);
    }
    case "/ilink/bot/sendmessage": {
      const { msg } = await req.json();
      if (msg.to_user_id !== owner || msg.context_token !== synthetic("context")) {
        note("unsafe");
        throw Error("context mismatch");
      }
      if (mode === "continuity") {
        const sent = msg.item_list?.length === 1 && msg.item_list[0].text_item?.text;
        note(continuityWire.get(sent) ?? "unsafe");
      }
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
      throw Error("network disabled");
  }
};
