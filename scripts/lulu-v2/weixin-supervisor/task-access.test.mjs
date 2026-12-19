import assert from "node:assert/strict";
import test from "node:test";
import { taskAccess } from "./task-access.mjs";

test("a ready handoff keeps commands for other tasks out of the active session", async () => {
	const sends = [];
	let now = 10;
	const access = taskAccess({
		now: () => now,
		clean: (t) => t,
		call: async (args) => {
			if (args.op === "discover")
				return {
					state: "ok",
					tasks: [{ id: "12345678-task", version: "invited" }],
				};
			if (args.op === "grant")
				return { state: "text", token: "fixture", version: "ready" };
			assert.equal(args.op, "send");
			sends.push(args);
			return { state: "queued" };
		},
	});
	const offer = await access.handle("接管 12345678", now);
	access.delivered(offer);
	const grant = await access.handle(offer.match(/授权 \d{6}/u)[0], ++now);
	access.delivered(grant);
	const request = "c".repeat(64);
	for (const text of [
		"恢复 #2 另一项目",
		"重发上一份附件",
		"附件「项目资料.txt」未收到",
		"以后回答详细",
		"以后叫我小林",
		"核对回答方式",
		"恢复任务 2，整理文件",
		"提交补充 #2",
		"清空补充 #2",
		"创建任务：整理",
		"新建 内容",
		"批量新建\nA\nB",
		"放弃草稿",
		"查看授权",
		"今日用量",
		"/待审批",
	]) {
		assert.match(await access.handle(text, ++now, request, text), /不转发/);
	}
	assert.deepEqual(sends, []);
	const body = "  请解释新建文件的步骤\n  保留换行 ";
	await access.handle(body.trim(), ++now, request, body);
	assert.equal(sends.length, 1);
	assert.equal(sends[0].id, "12345678-task");
	assert.equal(sends[0].text, body);
});

for (const scope of ["read", "text"])
	test(
		"cancellation preempts an earlier queued " + scope + " grant",
		async () => {
			let now = 10;
			const ops = [];
			const access = taskAccess({
				now: () => now,
				clean: (s) => s,
				call: async ({ op }) => {
					ops.push(op);
					return {
						state: "ok",
						tasks: [{ id: "12345678-task", stage: "working", version: "v" }],
					};
				},
			});
			const message = await access.offer("12345678", scope);
			access.delivered(message);
			assert.ok(access.interrupt("取消"));
			assert.match(
				await access.handle(message.match(/授权 \d{6}/u)[0], ++now),
				/未授权/,
			);
			assert.match(await access.handle("取消", ++now), /已取消申请/);
			assert.deepEqual(ops, ["discover"]);
			assert.equal(access.busy(), false);
		},
	);

for (const scope of ["read", "text"])
	test(
		"a cancelled in-flight " +
			scope +
			" grant is revoked before it can be used",
		async () => {
			let now = 10;
			const gate = Promise.withResolvers();
			const ops = [];
			const access = taskAccess({
				now: () => now,
				clean: (s) => s,
				call: async (args) => {
					ops.push(args.op);
					if (args.op === "discover")
						return {
							state: "ok",
							tasks: [{ id: "12345678-task", version: "v" }],
						};
					if (args.op === "grant") return gate.promise;
					assert.equal(args.token, "granted");
					return { state: "ok" };
				},
			});
			const message = await access.offer("12345678", scope);
			access.delivered(message);
			const applying = access.handle(message.match(/授权 \d{6}/u)[0], ++now);
			assert.ok(access.interrupt("取消"));
			gate.resolve({
				state: scope === "text" ? "text" : "readonly",
				version: "new",
				token: "granted",
			});
			assert.match(await applying, /撤销/);
			await access.handle("取消", ++now);
			assert.equal(access.busy(), false);
			assert.match(await access.handle("转接进度", ++now), /没有已授权/);
			assert.deepEqual(ops, ["discover", "grant", "revoke"]);
		},
	);
test("cancellation while discovering a running task discards a late offer", async () => {
	const gate = Promise.withResolvers();
	const access = taskAccess({ clean: (s) => s, call: () => gate.promise });
	const offer = access.offer("12345678", "text");
	assert.ok(access.busy());
	assert.ok(access.interrupt("取消"));
	gate.resolve({
		state: "ok",
		tasks: [{ id: "12345678-task", version: "new", stage: "working" }],
	});
	assert.doesNotMatch(await offer, /授权 \d{6}/u);
	assert.match(await access.handle("取消", Date.now()), /已取消申请/);
	assert.equal(access.busy(), false);
});
for (const scope of ["read", "text"])
	test(
		"a failed " + scope + " withdrawal retains only a retry capability",
		async () => {
			let now = 42;
			const ops = [],
				fences = [];
			const access = taskAccess({
				now: () => now,
				clean: (x) => x,
				fence: (x) => fences.push(x),
				call: async (args) => {
					ops.push(args);
					if (args.op === "discover")
						return {
							state: "ok",
							tasks: [{ id: "12345678-test", version: "offer" }],
						};
					if (args.op === "grant")
						return {
							state: scope === "text" ? "text" : "readonly",
							version: "v",
							token: "private-token",
						};
					if (args.op === "revoke" && ops.length === 3)
						throw Error("simulated");
					return { state: "ok" };
				},
			});
			const preview = await access.offer("12345678", scope);
			access.delivered(preview);
			const granted = await access.handle(
				preview.match(/授权 \d{6}/u)[0],
				++now,
			);
			access.delivered(granted);
			assert.equal(access.interrupt("返回噜噜"), true);
			assert.match(await access.handle("返回噜噜", ++now), /未核实电脑端撤权/);
			assert.equal(fences.at(-1), true);
			assert.match(
				await access.handle("private text", ++now, "d".repeat(64)),
				/没有转发/,
			);
			assert.match(await access.handle("转接进度", ++now), /没有转发/);
			assert.match(await access.handle("撤销转接", ++now), /已撤销/);
			assert.deepEqual(
				ops.map((x) => x.op),
				["discover", "grant", "revoke", "revoke"],
			);
			assert.deepEqual(ops[2], {
				op: "revoke",
				id: "12345678-test",
				token: "private-token",
			});
			assert.deepEqual(ops[2], ops[3]);
			assert.equal(fences.at(-1), false);
			assert.equal(access.busy(), false);
		},
	);
