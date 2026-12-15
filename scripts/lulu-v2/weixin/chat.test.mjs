import test from "node:test";
import assert from "node:assert/strict";
import { chat } from "./chat.mjs";
test("includes only six recent turns and clears on demand", async () => {
	const calls = [];
	const ask = chat(async (messages) => {
		calls.push(messages);
		return "收到";
	});
	for (let i = 0; i < 8; i++) await ask(String(i));
	assert.equal(calls[7].length, 14);
	assert.equal(calls[7][1].content, "1");
	assert.equal(calls[7][0].role, "system");
	assert.match(calls[7][0].content, /噜噜/);
	await ask("/清空");
	await ask("/帮助");
	await ask("新话题");
	assert.equal(calls.length, 9);
	assert.equal(calls[8].length, 2);
});
test("does not retry failures or leak details, and stops at 30 requests", async () => {
	let n = 0;
	const ask = chat(async () => {
		n++;
		throw Error("hidden");
	});
	assert.doesNotMatch(await ask("你好"), /hidden/);
	assert.equal(n, 1);
	for (let i = 0; i < 29; i++) await ask("再说一次");
	assert.match(await ask("再来"), /30/);
	assert.equal(n, 30);
});
