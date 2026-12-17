import test from "node:test";
import assert from "node:assert/strict";
import { webTools, validDomain } from "./web-tools.mjs";
const host = "class.example.org",
	source = "https://" + host + "/",
	signal = new AbortController().signal;
function setup() {
	const state = {
		allow: true,
		live: true,
		visits: [],
		page: {
			pid: "1",
			source,
			rows: [
				{
					key: "a",
					role: "AXLink",
					label: "学习进度",
					destination: source + "details",
				},
				{
					key: "b",
					role: "AXLink",
					label: "外部链接",
					destination: "https://other.example.org/",
				},
				{
					key: "c",
					role: "AXLink",
					label: "退出",
					destination: source + "logout",
				},
				{ role: "AXStaticText", label: "secret code" },
			],
		},
	};
	const invoke = webTools({
		check: async () => state.allow,
		live: async () => state.live,
		read: async () => state.page,
		browser: async () => ({ path: "/System/Applications/Calculator.app" }),
		navigate: async (a, url) => state.visits.push(url),
	});
	state.read = () => invoke("read_website", { host, terms: ["进度"] }, signal);
	state.follow = (ref) => invoke("follow_web_link", { ref }, signal);
	return state;
}
test("web host takes a domain, never credentials, local addresses or paths", () => {
	for (const h of [
		"localhost",
		"a.local",
		"127.0.0.1",
		"x@site.com",
		"site.com/a",
		"site.com:8080",
		"file:///tmp",
	])
		assert.equal(validDomain(h), false);
	assert.ok(validDomain(host));
});
test("only verified same-site links are offered, no credentials or URLs", async () => {
	const s = setup(),
		p = await s.read();
	assert.equal(p.entries.length, 1);
	assert.doesNotMatch(JSON.stringify(p.entries), /https|secret/);
	const ref = p.entries[0].ref;
	s.page.pid = "2";
	assert.equal((await s.follow(ref)).status, "stale");
	assert.equal((await s.follow(ref)).status, "stale");
	assert.deepEqual(s.visits, []);
});
test("no scope or stale binding cannot trigger navigation", async () => {
	const s = setup(),
		p = await s.read();
	s.allow = false;
	assert.equal((await s.follow(p.entries[0].ref)).status, "scope_denied");
	s.allow = true;
	s.live = false;
	assert.equal((await s.read()).status, "binding_changed");
	assert.deepEqual(s.visits, []);
});
test("navigation receipt alone cannot establish a changed page", async () => {
	const s = setup(),
		p = await s.read();
	assert.equal((await s.follow(p.entries[0].ref)).status, "unchanged");
	assert.deepEqual(s.visits, [source + "details"]);
});
