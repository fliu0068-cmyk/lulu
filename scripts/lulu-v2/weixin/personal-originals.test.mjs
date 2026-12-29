import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { PersonalService } from "../../../apps/agentherd/packages/personal-service/src/run.ts";
import { decryptAesEcb } from "./node_modules/@tencent-weixin/openclaw-weixin/dist/src/cdn/aes-ecb.js";
import { listenPersonal } from "./personal/listener.mjs";
import * as transport from "./transport.mjs";

const auth = { owner: "phone", bot: "bot", token: randomUUID(), baseUrl: "https://ilinkai.weixin.qq.com" };
const account = { owner: "owner", sender: auth.owner, bot: auth.bot, generation: 1 };
const bytes = Buffer.from("<p>Earlier original</p>");
const original = {
  kind: "html", title: "Notes.html", version: 1, bytes, length: bytes.length,
  digest: createHash("sha256").update(bytes).digest("hex"),
};

test("the personal uploader uses the SDK envelope, a scoped ticket and only the fixed upload origin", async () => {
  let ticket, sent = 0;
  const api = {
    async getUploadUrl(params) {
      ticket = params;
      return { upload_param: "synthetic" };
    },
    async uploadFetch(url, options) {
      assert.equal(url.origin, "https://novac2c.cdn.weixin.qq.com");
      assert.equal(url.pathname, "/c2c/upload");
      assert.equal(options.redirect, "error");
      assert.deepEqual(decryptAesEcb(options.body, Buffer.from(ticket.aeskey, "hex")), bytes);
      sent++;
      return new Response("", { headers: { "x-encrypted-param": "synthetic-ref" } });
    },
  };
  const send = (file = original, current = () => true) => transport.uploadPersonalOriginal({
    api, account: auth, original: file, current, signal: AbortSignal.timeout(2000),
  });
  const item = await send();
  assert.equal(ticket.to_user_id, auth.owner);
  assert.equal(item.type, 4);
  assert.equal(item.file_item.file_name, "Notes.html");
  assert.equal(item.file_item.len, String(bytes.length));
  assert.equal(sent, 1);
  await assert.rejects(send({ ...original, title: "../draft.html" }));
  await assert.rejects(send({ ...original, bytes: Buffer.from("other") }));
  await assert.rejects(send(original, () => false));
  api.getUploadUrl = async () => ({ upload_full_url: "https://example.invalid/c2c/upload" });
  await assert.rejects(send());
  assert.equal(sent, 1);
});

for (const mode of ["success", "revoked", "lost-context", "retired", "stopped", "upload-failed", "rejected"]) {
  test(`one listener validates the file again after upload (${mode})`, async t => {
    const owner = account.owner;
    const s = new PersonalService({ path: ":memory:", interpret: async ({ input }) => ({
      pending: "unrelated", pickup: { source: input.id, text: input.text, title: original.title, version: 1 },
    }) });
    s.inbox.bind(account, 1);
    const draft = s.timeline.publish(owner, "first", "Earlier HTML");
    const one = s.artifacts.save(owner, { ...original, requestId: "file", sourceMessage: draft.id });
    const direct = { from_user_id: auth.owner, to_user_id: auth.bot, message_type: 1,
      message_id: "400", create_time_ms: Date.now(), context_token: randomUUID(),
      item_list: [{ type: 1, text_item: { text: "把《Notes.html》第1版发到我的微信" } }] };
    let reads = 0, id = 500, active = true, uploaded = 0, accepted = 0;
    const files = [];
    const uploadedGate = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const trigger = Promise.withResolvers();
    const changed = Promise.withResolvers();
    const pending = signal => new Promise((_, reject) => {
      if (signal.aborted) reject(Error("ended"));
      else signal.addEventListener("abort", () => reject(Error("ended")), { once: true });
    });
    const api = {
      async getUpdates({ abortSignal }) {
        reads++;
        if (reads === 1) return { ret: 0, msgs: [], get_updates_buf: "a" };
        if (reads === 2) return { ret: 0, msgs: [direct], get_updates_buf: "b" };
        if (reads === 3 && mode === "lost-context") {
          await trigger.promise;
          return { ret: 0, msgs: [{ ...direct, message_id: "401", create_time_ms: Date.now(),
            context_token: randomUUID(), item_list: [{ type: 1, text_item: { text: "先别发" } }] }],
            get_updates_buf: "c" };
        }
        if (reads > 3) changed.resolve();
        return pending(abortSignal);
      },
      async uploadPersonalOriginal({ original, current }) {
        uploaded++;
        assert.equal(current(), true);
        assert.deepEqual(Buffer.from(original.bytes), bytes);
        uploadedGate.resolve();
        await resume.promise;
        if (mode === "upload-failed") throw Error("upload stopped before delivery");
        return { type: 4, file_item: { file_name: "Notes.html", len: String(bytes.length) } };
      },
      async sendPersonalText({ body }) {
        const { msg } = body;
        if (msg.item_list[0].type === 4) {
          files.push(msg);
          if (mode === "rejected") return {ret:-2};
        }
        accepted++;
        return { ret: 0, message_id: String(++id) };
      },
    };
    const listener = listenPersonal(s, account, auth, api, { available: () => active });
    t.after(async () => {
      trigger.resolve();
      resume.resolve();
      await listener.stop().catch(() => {});
      s.close();
    });
    const limit = async promise => Promise.race([promise, delay(1200, null, { ref: false }).then(() => assert.fail("file stage did not run"))]);
    await limit(uploadedGate.promise);
    assert.equal(listener.replyWindow().accepted,accepted);
    assert.equal(listener.replyWindow().uncertain,0);
    if (mode === "revoked") active = false;
    if (mode === "retired") s.artifacts.retire(owner, one.artifactId);
    if (mode === "stopped") s.inbox.desktop(owner, "stop", "停止", undefined, true);
    if (mode === "lost-context") { trigger.resolve(); await limit(changed.promise); }
    resume.resolve();
    await limit((async () => {
      while (s.actions.list(owner).some(a => a.state === "submitting")) await delay(5);
    })());
    assert.equal(uploaded, 1);
    assert.equal(files.length, Number(mode === "success" || mode === "rejected"));
    if (mode !== "lost-context") {
      assert.equal(listener.replyWindow().accepted,accepted);
      assert.equal(listener.replyWindow().uncertain,0);
    }
    if (files.length) {
      assert.equal(files[0].to_user_id, auth.owner);
      assert.equal(files[0].context_token, direct.context_token);
      assert.equal(s.actions.list(owner)[0].state, mode === "rejected" ? "rejected" : "accepted");
    }
    if (mode === "rejected") {
      assert.equal(listener.replyWindow().state,"limited");
      assert.equal(s.inbox.binding(owner).blocked,0);
    }
  });
}
