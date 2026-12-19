// Real model, disposable profile, synthetic files and simulated Weixin transport.
import assert from "node:assert/strict";
import { mkdtempDisposableSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setupModel } from "../model-setup.mjs";
import { limitTransport } from "../model-limit.mjs";

if (process.argv[2] !== "--live")
	throw Error("需要 --live，连接探测和最多 14 次模型请求会产生费用。");
process.umask(0o077);
const temp = mkdtempDisposableSync("/tmp/lulu-b1-");
const root = realpathSync(temp.path);
const home = join(root, "profile");
const cwd = process.cwd();
let gate, running;
let calls = 0;
try {
	setupModel(home);
	for (const key of Object.keys(process.env)) {
		if (!/^(PATH|USER|LANG|SHELL|TMPDIR|HTTPS?_PROXY)$/i.test(key))
			delete process.env[key];
	}
	Object.assign(process.env, {
		HOME: root,
		AGENTHERD_HOME: home,
		PI_CODING_AGENT_DIR: join(root, "pi"),
		AGENTHERD_AGENTS: fileURLToPath(
			new URL("../../../apps/agentherd/apps/desktop/agents", import.meta.url),
		),
		NO_PROXY: "localhost,127.0.0.1,api.deepseek.com",
	});
	process.chdir(root);
	gate = await limitTransport(() => calls < 14 && ++calls);
	const { runHost } = await import(
		"../../../apps/agentherd/packages/host/src/run.ts"
	);
	const { controls } = await import("./controls.mjs");
	const { supervisor } = await import("./supervisor.mjs");
	running = await runHost({ home, log: () => {} });
	const { host } = running;
	assert.equal(host.status().mode, "observe");
	host.updateSettings({ pet: { suggest: false } });
	const ask = supervisor(home);
	if (process.argv.includes("--search")) {
 const {mkdirSync,writeFileSync,utimesSync}=await import("node:fs");
 const {openState}=await import("./bridge.mjs");
 const state=openState(root);
 state.bind({owner:"fixture",bot:"test"},Date.now());
 try {
 const base=join(root,"Documents","Codex","yesterday","research","outputs");
 mkdirSync(base,{recursive:true});
 mkdirSync(join(root,"Downloads"),{recursive:true});
 const file=join(base,"Cross-Band RF 3D Gaussian Splatting.pdf");
 writeFileSync(file,"synthetic paper");
 const yesterday=new Date(Date.now()-86400000);
 utimesSync(file,yesterday,yesterday);
 writeFileSync(join(root,"Downloads","AdBid-study.md"),"AdBid notes");
 const phone=controls(home,supervisor(home,{sharedSession:"test"}),true,{store:state,valid:async()=>true,conversational:true});
 const answer=await phone("帮我找电脑里昨天一篇论文，和3d高斯，信号相关的",Date.now());
 console.log(answer);
 assert.match(answer,/Gaussian/);
 assert.equal(state.taskIds(home).length,0);
 const doc=await phone("在下载里面找一下 AdBid 的学习文档发给我",Date.now());
 console.log(doc.name??doc);
 assert.equal(doc.data?.toString(),"AdBid notes");
 assert.equal(state.taskIds(home).length,0);
 } finally {state.close()}
 } else if (process.argv.includes("--goals")) {
		const cases = [
			["在 Download 找 AdBid 的学习文档发给我", true],
			["撤回刚才的要求，改找 Smart Doc 相关的文档", false],
			["这是重要的面包照片，帮我存好以后复习。附件：微信-sample.jpg", false],
		];
		for (const [text, deliver] of cases) {
			const reply = await ask(text);
			console.log(reply);
			assert.equal(reply.intent, "session_start");
			assert.equal(Boolean(reply.deliver), deliver);
			if (text.includes("Smart Doc"))
				assert.match(reply.goal ?? "", /smart\s*doc/i);
		}
		assert.equal(host.tasks().tasks.length, 0);
	} else {
		const { mkdirSync, writeFileSync } = await import("node:fs");
		const { openState, poll } = await import("./bridge.mjs");
		const state = openState(root);
		state.bind({ owner: "fixture", bot: "test" }, Date.now());
		try {
			mkdirSync(join(root, "Downloads"), { recursive: true });
			writeFileSync(
				join(root, "Downloads", "AdBid-study.md"),
				"AdBid synthetic study notes",
			);
			const phone = controls(home, ask, true, {
				store: state,
				valid: async () => true,
				conversational: true,
				updateMs: 5000,
			});
			const first = await phone(
				"请在 Downloads 里找到 AdBid 学习文档发给我",
				Date.now(),
			);
			console.log(first);
			assert.equal(state.taskIds(home).length, 1);
			for (let i = 0; i < 90; i++) {
				await new Promise((r) => setTimeout(r, 1000));
				const { tasks, items } = await host.tasks();
				if (items.length)
					throw Error("pending " + items[0].title + " " + items[0].body);
				if (tasks[0]?.stage === "done") break;
				if (tasks[0]?.stage === "failed") throw Error(tasks[0].lastReport);
			}
			const sent = [];
			const { readFileSync } = await import("node:fs");
			await poll(
				state,
				{
					getUpdates: async () => ({ msgs: [] }),
					upload: async ({ filePath }) => {
						assert.equal(
							readFileSync(filePath, "utf8"),
							"AdBid synthetic study notes",
						);
						return {
							fileSize: 27,
							downloadEncryptedQueryParam: "fake",
							aeskey: "fake",
						};
					},
					sendMessage: async ({ body }) => {
						assert.equal(body.msg.to_user_id, "fixture");
						sent.push(body.msg.item_list[0]);
						return { ret: 0 };
					},
				},
				phone,
			);
			assert.equal(sent[0]?.file_item?.file_name, "AdBid-study.md");
			assert.match(sent[1].text_item.text, /1 份/);
			console.log("Pi -> simulated Weixin file and notice verified");
		} finally {
			state.close();
		}
	}
} finally {
	console.log("主管转发请求数（另计 CLI 探测）", calls);
	try {
		await running?.stop();
	} finally {
		gate?.close();
		gate?.closeAllConnections();
		process.chdir(cwd);
		temp.remove();
	}
}
