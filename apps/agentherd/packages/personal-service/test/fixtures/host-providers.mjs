// Installed only by the child test. Any unexpected network route fails closed.
let page = 0;
globalThis.fetch = async (input, init) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  const body = await req.json();
  if (url.origin === "https://api.deepseek.com" && url.pathname === "/chat/completions") {
    if (
      body.model !== "deepseek-flash" ||
      body.max_tokens !== 128 ||
      !body.messages.at(-1).content.includes("合成提问")
    )
      throw Error("wrong request");
    const data = JSON.stringify({
      id: "test",
      object: "chat.completion.chunk",
      model: body.model,
      choices: [
        { index: 0, delta: { role: "assistant", content: "合成回答" }, finish_reason: "stop" },
      ],
    });
    return new Response(`data: ${data}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  }
  if (url.origin !== "https://ilinkai.weixin.qq.com") throw Error("network disabled");
  if (url.pathname === "/ilink/bot/getupdates") {
    if (page++ === 0)
      return Response.json({ ret: 0, msgs: [], get_updates_buf: body.get_updates_buf || "empty" });
    if (!process.env.RECONNECT && page === 2)
      return Response.json({
        ret: 0,
        get_updates_buf: "one",
        msgs: [
          {
            from_user_id: "sender",
            to_user_id: "bot",
            message_type: 1,
            message_id: "42",
            create_time_ms: Date.now(),
            context_token: crypto.randomUUID(),
            item_list: [{ type: 1, text_item: { text: "合成提问" } }],
          },
        ],
      });
    process.stdout.write('{"event":"polling"}\n');
    return new Promise((_, reject) => {
      if (req.signal.aborted) reject(Error("cancelled"));
      else req.signal.addEventListener("abort", () => reject(Error("cancelled")), { once: true });
    });
  }
  if (
    url.pathname === "/ilink/bot/sendmessage" &&
    body.msg.to_user_id === "sender" &&
    body.msg.item_list[0].text_item.text === "合成回答"
  ) {
    process.stdout.write('{"event":"submitted"}\n');
    return Response.json({ ret: 0, message_id: "84" });
  }
  throw Error("unexpected request");
};
