import { test } from "node:test";
import assert from "node:assert/strict";
import { previewBinary } from "./preview.mjs";
test("all packaged launch aliases resolve to the current desktop", () => {
	assert.equal(previewBinary(undefined), undefined);
	for (const arch of ["arm64", "x64"]) {
		for (const launch of ["packaged", "candidate", "independent"]) {
			assert.ok(
				previewBinary(launch, arch).endsWith(
					`/release/mac-${arch}-preview-independent/噜噜预览.app/Contents/MacOS/噜噜预览`,
				),
			);
		}
	}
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
