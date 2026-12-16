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
