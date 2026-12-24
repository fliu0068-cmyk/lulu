import test from "node:test";
import assert from "node:assert/strict";
import { blockers, issueNumbers, issuesReady, packageVersion } from "./policy.mjs";

const sha = "a".repeat(40), head = "b".repeat(40), digest = "c".repeat(64);
const day = n => new Date(Date.UTC(2026, 11, n)).toISOString();

function fixture() {
  const pr = {
    number: 4, body: "Refs #3", created_at: day(2), merged_at: day(5),
    base: { ref: "main" }, head: { sha: head }, merge_commit_sha: sha,
    user: { login: "author" }, draft: false, state: "closed",
  };
  const runs = ["push", "pull_request"].flatMap(event =>
    ["ci", "lulu"].map((name, i) => ({
      id: i + 1, path: ".github/workflows/" + name + ".yml", event,
      head_sha: event === "push" ? sha : head,
      head_branch: event === "push" ? "main" : "feature", pull_requests: [{ number: 4 }],
      status: "completed", conclusion: "success", updated_at: day(event === "push" ? 6 : 3),
      jobs: [{ name: i ? "Lulu Mac and WeChat" : "test (py3.12)", conclusion: "success" }],
    })),
  );
  return {
    tag: "v1.0.5", packageTag: "v1.0.5", candidate: sha, main: sha, checkout: sha, dirty: false, pr, runs, digest,
    tags: [], release: null, issues: [{ number: 3, created_at: day(1), state: "open" }],
    reviews: [{ id: 1, state: "APPROVED", author_association: "COLLABORATOR",
      user: { login: "reviewer" }, commit_id: head, submitted_at: day(4) }],
    comments: [],
    evidence: {
      tag: "v1.0.5", commit: sha, sha256: digest, issues: { 3: "Verified in the fixture" },
      mac: "Image and signature verified", upgrade: "Profile preserved",
      rollback: "Restore previous installer", phone: "unverified", phoneNotes: "No delivery claim",
    },
  };
}

test("an unrelated open issue does not block a reviewed candidate", () => {
  const f = fixture();
  f.issues.push({ number: 8, state: "open", created_at: day(1) });
  assert.deepEqual(blockers(f), []);
});

test("checks the package script version rather than trusting the proposed tag", () => {
  assert.equal(packageVersion("version=1.0.5\n"), "v1.0.5");
  assert.equal(packageVersion("plutil -replace CFBundleShortVersionString -string 1.0.3 file"), "v1.0.3");
  assert.equal(packageVersion("# version=1.0.4"), null);
});

test("v1.0.4 shape: a draft and successful Python run after publication cannot qualify", () => {
  const f = fixture();
  f.main = "d".repeat(40);
  f.release = { published_at: day(1) };
  f.tags = ["v1.0.5"];
  f.pr = { ...f.pr, state: "open", merged_at: null, draft: true };
  f.runs = [f.runs[2]];
  assert.match(blockers(f).join(" "), /TAG_EXISTS.*NOT_MAIN.*NO_MERGED_PR.*MAIN_CI.*MAIN_LULU/);
});

test("issue mentions in prose, comments, and fenced examples are not links", () => {
  assert.deepEqual(issueNumbers("See #1\n<!--\nRefs #2\n-->\n```\nRefs #3\n```\nRefs #4, #5\nCloses #5"), [4, 5]);
  const f = fixture();
  assert.equal(issuesReady(f.pr, [{ ...f.issues[0], pull_request: {} }]), false);
  assert.equal(issuesReady(f.pr, [{ ...f.issues[0], created_at: day(3) }]), false);
  assert.equal(issuesReady({ ...f.pr, body: "Refs #999" }, f.issues), false);
});

for (const [reason, mutate] of Object.entries({
  NOT_MAIN: f => { f.main = head; },
  CHECKOUT: f => { f.dirty = true; },
  VERSION: f => { f.packageTag = "v1.0.3"; },
  NO_MERGED_PR: f => { f.pr.merge_commit_sha = head; },
  ISSUE: f => { f.pr.body = "No issue"; },
  REVIEW: f => { f.reviews[0].commit_id = sha; },
  PR_CI: f => { f.runs[2].pull_requests = [{ number: 999 }]; },
  PR_LULU: f => { f.runs[3].updated_at = day(6); },
  MAIN_CI: f => { f.runs[0].head_sha = head; },
  MAIN_LULU: f => { f.runs[1].jobs[0].conclusion = "skipped"; },
  PACKAGE: f => { f.digest = "d".repeat(64); },
  EVIDENCE: f => { f.evidence.commit = head; },
  SCOPE: f => { f.evidence.issues = {}; },
  PHONE: f => { delete f.evidence.phoneNotes; },
})) test("blocks " + reason, () => {
  const f = fixture();
  mutate(f);
  assert.ok(blockers(f).includes(reason));
});

test("a later failing run or request for changes supersedes a green result", () => {
  const f = fixture();
  f.runs.push({ ...f.runs[1], id: 100, conclusion: "failure" });
  f.reviews.push({ ...f.reviews[0], id: 100, state: "CHANGES_REQUESTED" });
  assert.ok(blockers(f).includes("MAIN_LULU"));
  assert.ok(blockers(f).includes("REVIEW"));
});

test("a solo maintainer can record an explicit review for this head before merge", () => {
  const f = fixture();
  f.reviews = [];
  const comment = { author_association: "OWNER", user: { type: "User" },
    body: "/lulu-reviewed " + head + " Checked delivery and refusal", created_at: day(4), updated_at: day(4) };
  f.comments.push(comment);
  assert.deepEqual(blockers(f), []);
  comment.updated_at = day(6);
  assert.ok(blockers(f).includes("REVIEW"));
});

test("missing evidence and results from the wrong tag fail closed", () => {
  const f = fixture();
  f.evidence = null;
  f.digest = null;
  assert.ok(blockers(f).includes("EVIDENCE"));
  assert.ok(blockers(f).includes("PACKAGE"));
  f.evidence = { ...fixture().evidence, tag: "v1.0.3" };
  assert.ok(blockers(f).includes("EVIDENCE"));
});

function archivedPR() {
  // GitHub's run for the merged #17 has an empty pull_requests array.
  const f = fixture();
  f.pr.head.ref = "feature";
  f.pr.head.repo = { full_name: "example/lulu" };
  f.headPulls = [f.pr];
  Object.assign(f.runs[2], {
    pull_requests: [], head_repository: f.pr.head.repo, created_at: day(3),
  });
  return f;
}

test("a merged PR with a missing run backlink can be uniquely attributed", () => {
  assert.deepEqual(blockers(archivedPR()), []);
});

test("never guess a run from the SHA alone or override an explicit PR number", () => {
  for (const change of [
    { head_repository: { full_name: "other/lulu" } },
    { head_branch: "other" }, { created_at: day(1) },
    { pull_requests: [{ number: 5 }] }, { head_sha: sha },
  ]) {
    const f = archivedPR();
    Object.assign(f.runs[2], change);
    assert.ok(blockers(f).includes("PR_CI"));
  }
  const f = archivedPR();
  f.headPulls.push({ ...f.pr, number: 5 });
  assert.ok(blockers(f).includes("PR_CI"));
  f.headPulls = [];
  assert.ok(blockers(f).includes("PR_CI"));
});
