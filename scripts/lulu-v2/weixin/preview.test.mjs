import { test } from "node:test";
import assert from "node:assert/strict";
import { previewBinary } from "./preview.mjs";
test("candidate selection leaves the regular launcher and dev path alone", () => {
	assert.equal(previewBinary(undefined), undefined);
	assert.match(
		previewBinary("packaged", "arm64"),
		/mac-arm64-preview\/噜噜预览.app/u,
	);
	assert.match(
		previewBinary("candidate", "arm64"),
		/mac-arm64-preview-candidate\/噜噜预览.app/u,
	);
});

test("unresponsive host or delayed connection cannot hang the desktop readiness check", async () => {
	const { desktopReady } = await import("./preview.mjs");
	const pending = Promise.withResolvers();
	let closed = 0,
		checks = 0;
	const client = {
		host: {
			status: () => {
				checks++;
				return new Promise(() => {});
			},
		},
		close: () => closed++,
	};
	assert.equal(
		await desktopReady("none", {
			connect: () => pending.promise,
			timeoutMs: 10,
		}),
		false,
	);
	pending.resolve(client);
	await pending.promise;
	assert.equal(closed, 1);
	assert.equal(checks, 0);
	assert.equal(
		await desktopReady("none", { connect: async () => client, timeoutMs: 10 }),
		false,
	);
	assert.equal(closed, 2);
	assert.equal(checks, 1);
});
