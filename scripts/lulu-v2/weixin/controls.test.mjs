import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controls, linkDesktop } from "./controls.mjs";
import { openState, poll } from "./bridge.mjs";
import { goalDialog } from "../../../apps/agentherd/packages/herder/src/lulu-dialog.ts";

test("owner binding, shared progress, desktop reminders and duplicate delivery", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "lulu-phone-"));
	const db = openState(home);
	t.after(() => {
		db.close();
		rmSync(home, { recursive: true, force: true });
	});
	db.bind({ owner: "a", bot: "b" }, Date.now());
	const binding = db.get();
	assert.equal(linkDesktop(home, home, binding), false);
	assert.equal(linkDesktop(home, home, binding, true), true);
	for (const change of [
		{ bot: "c" },
		{ owner: "c" },
		{ since: binding.since + 1 },
	])
		assert.equal(linkDesktop(home, home, { ...binding, ...change }), false);
	const calls = [];
	const answer = controls(home, (text) => calls.push(text), true);
	assert.match(await answer("我下个月要面试，帮我安排一下"), /草稿/);
	assert.match(await answer("确认目标"), /0\/12/);
	const msg = {
		message_id: "1",
		from_user_id: "a",
		message_type: 1,
		create_time_ms: Date.now(),
		item_list: [{ type: 1, text_item: { text: "/目标 记录 1 1 2" } }],
	};
	const sent = [];
	await poll(
		db,
		{
			getUpdates: async () => ({
				msgs: [{ ...msg, from_user_id: "stranger" }, msg, msg],
			}),
			sendMessage: async (x) => {
				sent.push(x);
			},
		},
		answer,
		() => {},
	);
	assert.equal(sent.length, 1);
	assert.match(await goalDialog(home, "/目标 列表", false), /2\/12/);
	await goalDialog(home, "/目标 暂停 1 2", false);
	assert.match(await answer("/进度"), /暂停/);
	assert.match(await answer("/进度 1"), /2\/12/);
	assert.match(await answer("你能做什么？"), /电脑任务/);
	assert.match(await answer("/提醒 19:30"), /电脑端设置/);
	assert.match(await goalDialog(home, "查看陪伴设置", false), /19:30/);
	assert.match(await answer("/提醒 关闭"), /关闭/);
	assert.match(await answer("/目标 记录 1 1 2"), /版本/);
	assert.match(await controls(home, () => {}, false)("/进度"), /未连接/);
	await answer("你好");
	assert.deepEqual(calls, ["你好"]);
});

test("interview lifecycle shares completed work across both entries", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "lulu-cycle-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const phone = controls(home, () => assert.fail(), true);
	const desktop = (text) => goalDialog(home, text, false, assert.fail);
	assert.match(await desktop("下个月面试，每天可用一小时"), /截止日.*休息日/);
	assert.match(
		await phone("面试，截止2099-01-01，每天60分钟，周末休息"),
		/尚未写入/,
	);
	assert.match(await desktop("目标列表"), /暂无目标/);
	assert.match(await phone("确认目标"), /每周休息日：周末/);
	for (const [entry, other, text, result] of [
		[desktop, phone, "面试完成一份", /1\/12/],
		[phone, desktop, "暂停面试", /暂停/],
		[desktop, phone, "恢复面试", /进行中/],
		[phone, desktop, "面试改期到2099-02-01", /2099-02-01/],
		[desktop, phone, "面试完成11份", /12\/12/],
	]) {
		assert.match(await entry(text), /草稿/);
		await entry("确认目标");
		const list = await other("目标列表");
		assert.match(list, result);
		assert.match(list, /(?:1|12)\/12/);
	}
});

test("explicit refusal stays local and invalidates an outstanding task ticket", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "lulu-refusal-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	let calls = 0;
	const answer = controls(
		home,
		() => {
			calls++;
			return "old report";
		},
		true,
		{
			connect: () => {
				calls++;
				throw Error();
			},
		},
	);
	const refuse = "我拒绝覆盖面试资料，请不要执行任何操作，只回复已取消。";
	assert.match(await answer(refuse), /本条未执行/);
	const draft = await answer("/电脑任务 整理面试资料");
	const code = draft.match(/\/确认执行 \d{6}/u)[0];
	assert.match(await answer(refuse), /已取消.*草稿/);
	assert.match(await answer(code), /确认码无效/);
	assert.equal(calls, 0);
});

test("unlinked topics and workflows never fall through to ordinary chat",async()=>{
 const answer=controls("unused",()=>assert.fail("unexpected model call"),false);
 for(const line of ["/话题 甲 材料","继续昨天那个短剧项目","按上次的方法，剧本","以后分析短剧时，请标注反转","/学习流程 甲"])
 assert.match(await answer(line),/未启用/);
});

test("explicit analysis stays on the bound topic path, never inferred from attachments", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "lulu-analysis-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const calls = [];
	const route = (text) => calls.push(text);
	const unlinked = controls(home, route, false);
	const linked = controls(home, route, true);
	for (const text of ["用剧评流程分析：第一集", "帮我分析营销文案：新品", "用营销技能分析 材料.pdf 第2页"]) {
		assert.match(await unlinked(text), /未发送/);
		await linked(text);
	}
	assert.deepEqual(calls, ["用剧评流程分析：第一集", "帮我分析营销文案：新品", "用营销技能分析 材料.pdf 第2页"]);
});

test("unlinked phone memory requests and desktop-only profile edits never invoke chat",async()=>{
 const answer=controls("unused",()=>assert.fail("unexpected model call"),false);
 for(const line of ["查看回答方式？","以后回答简短一点","我最近在做软件项目","我现在在做什么项目？","你还记住了什么？","忘掉当前项目"])
  assert.match(await answer(line),/尚未启用/);
 for(const line of ["以后叫我小明","记住我的身份是编剧","忘掉我的称呼"])
  assert.match(await answer(line),/只能在电脑/);
});

test("long text uses explicit paged reads without model repeats or split emoji", async()=>{
 let now=123,calls=0;
 const body="甲".repeat(3799)+"🐼"+"乙".repeat(4100);
 const answer=controls("unused",async text=>{
  calls++;
  return text==="普通问题"?body:"其他内容";
 },false,{now:()=>now});
 const send=async(text,receipt=true)=>{
  const result=await answer(text,++now);
  assert.ok(result.length<=4000);
  assert.ok(result.isWellFormed());
  if(receipt)answer.delivered(result);
  return result;
 };
 const first=await send("普通问题");
 const second=await send("下一页");
 assert.equal(await send("上一页"),first);
 assert.equal(await send("下一页"),second);
 const third=await send("继续阅读");
 assert.equal([first,second,third].map(page=>page.split("\n")[1]).join(""),body);
 assert.equal(calls,1);
 await send("普通问题",false);
 assert.match(await send("下一页"),/过期/);
 await send("普通问题");
 now+=300001;
 assert.match(await send("下一页"),/过期/);
 await send("普通问题");
 await send("/清空");
 assert.equal(await send("下一页"),"其他内容");
});

test("phone file and goal offers understand ordinary conversation",async t=>{
 const home=mkdtempSync(join(tmpdir(),"lulu-talk-"));
 t.after(()=>rmSync(home,{recursive:true,force:true}));
 let at=0;
 const ask=controls(home,async()=>"普通对话",true,{now:()=>at,valid:async()=>true,conversational:true});
 const send=async text=>{
 const out=await ask(text,++at);
 if(typeof out==="string"){
 assert.doesNotMatch(out,/备用指令|确认码|回复「|\/确认操作/);
 ask.delivered(out);
 }
 return out;
 };
 await send("/写文件 测试.txt hello");
 assert.match(await send("嗯，那就这么办吧"),/已写入/);
 await send("把测试.txt发到我的微信上");
 assert.equal(await send("可以，但先别发"),"普通对话");
 await send("把测试.txt发到我的微信上");
 assert.equal((await send("好啊，发过来吧")).data.toString(),"hello");
 await send("我下个月要面试，帮我安排一下");
 assert.match(await send("就这么安排吧"),/0\/12/);
});

test("conversational voice is an owner turn without a file command", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "lulu-voice-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const turns = [];
	const answer = controls(home, async text => {
		turns.push(text);
		return "篮球";
	}, true, { conversational: true, valid: async () => true });
	const speech = "我喜欢什么运动，噜噜？";
	assert.equal(await answer.media({ type: 3, voice_item: { text: speech } }, Date.now()), "篮球");
	assert.deepEqual(turns, [speech]);
});
