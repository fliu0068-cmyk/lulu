import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { blockers, issueNumbers, issuesReady, packageVersion } from "./policy.mjs";

const sha = "a".repeat(40), head = "b".repeat(40), digest = "c".repeat(64);
const day = n => new Date(Date.UTC(2026, 11, n)).toISOString();

function jobs(workflow, event) {
  const success = name => ({ name, conclusion: "success" });
  if (workflow === "ci") return ["3.11", "3.12"].map(v => ({
    ...success("test (py" + v + ")"),
    steps: [
      success("Unit tests (deterministic mock LLM)"),
      success("Build sdist + wheel and check metadata"),
      success("Install wheel in a clean venv and smoke the CLI"),
    ],
  }));
  return [{
    ...success("Lulu Mac and WeChat"),
    steps: [
      success("Check Apple Silicon"),
      success("Install pinned dependencies"),
      success("Prepare the pinned Electron executable"),
      success("Typecheck the embedded app"),
      success("Test setup and simulated WeChat"),
      success("Run the embedded test suite"),
    ],
  }, {
    ...success("Lulu release evidence"),
    steps: [
      success("Check release policy fixtures"),
      { name: "Verify the PR refers to a pre-existing issue",
        conclusion: event === "pull_request" ? "success" : "skipped" },
    ],
  }];
}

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
      jobs: jobs(name, event),
    })),
  );
  return {
    tag: "v1.0.5", packageTag: "v1.0.5", candidate: sha, main: sha, checkout: sha, dirty: false, pr, runs, digest,
    tags: [], release: null, issues: [{ number: 3, created_at: day(1), state: "open" }],
    reviews: [{ id: 1, state: "APPROVED", author_association: "COLLABORATOR",
      user: { login: "reviewer", type: "User" }, commit_id: head, submitted_at: day(4) }],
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

test("only an unambiguous stable version can identify a release", () => {
  for (const script of [
    "version=1.0.5-rc.1", "version=1.0.5extra", "version=1.0.5.0",
    "version=1.0.5\nversion=1.0.6", "version=1.0.5\nversion=$OTHER",
    "version=1.0.5\nplutil -replace CFBundleShortVersionString -string 1.0.6 file",
  ]) assert.equal(packageVersion(script), null, script);
  assert.equal(packageVersion('version=1.0.5\nplutil -replace CFBundleShortVersionString -string "$version" file'), "v1.0.5");
});

test("a bot or an unidentified approver cannot supply the human review", () => {
  for (const type of ["Bot", undefined]) {
    const f = fixture();
    f.reviews[0].user.type = type;
    assert.ok(blockers(f).includes("REVIEW"));
  }
});

test("a review before the PR was opened is not evidence for it", () => {
  const f = fixture();
  f.reviews[0].submitted_at = day(1);
  assert.ok(blockers(f).includes("REVIEW"));
});

test("both Python versions and their actual test steps must pass on the PR and main", () => {
  for (const [index, reason] of [[0, "MAIN_CI"], [2, "PR_CI"]]) {
    for (const change of [
      jobs => jobs.shift(),
      jobs => { jobs[1].name = "lint"; },
      jobs => { jobs[0].steps[0].conclusion = "skipped"; },
      jobs => { delete jobs[1].steps; },
    ]) {
      const f = fixture();
      change(f.runs[index].jobs);
      assert.ok(blockers(f).includes(reason));
    }
  }
});

test("a nominally green Mac job cannot omit its checks or skip the PR-only link check", () => {
  for (const [index, reason] of [[1, "MAIN_LULU"], [3, "PR_LULU"]]) {
    for (const change of [
      job => { job.steps = []; },
      job => { job.steps.at(-1).conclusion = "skipped"; },
      job => { job.steps = job.steps.filter(step => step.name !== "Test setup and simulated WeChat"); },
      job => { job.steps.find(step => step.name === "Typecheck the embedded app").conclusion = "cancelled"; },
    ]) {
      const f = fixture();
      change(f.runs[index].jobs[0]);
      assert.ok(blockers(f).includes(reason));
    }
  }
  const f = fixture();
  f.runs[3].jobs[1].steps[1].conclusion = "skipped";
  assert.deepEqual(blockers(f), ["PR_LULU"]);
});

test("a green job cannot skip dependencies or Electron setup on either commit", () => {
  for (const [index, reason] of [[1, "MAIN_LULU"], [3, "PR_LULU"]]) {
    for (const name of ["Install pinned dependencies", "Prepare the pinned Electron executable"]) {
      const f = fixture();
      f.runs[index].jobs[0].steps.find(step => step.name === name).conclusion = "skipped";
      assert.deepEqual(blockers(f), [reason]);
    }
  }
});

test("policy and Mac jobs run independently but neither alone qualifies", () => {
  for (const index of [0, 1]) {
    const f = fixture();
    f.runs[3].jobs.splice(index, 1);
    assert.deepEqual(blockers(f), ["PR_LULU"]);
  }
  const f = fixture();
  f.runs[1].jobs[0].steps[0].conclusion = "skipped";
  assert.deepEqual(blockers(f), ["MAIN_LULU"]);
});

function hostedMacPaused(f, index) {
  const run = f.runs[index];
  const [mac, evidence] = run.jobs;
  mac.conclusion = "skipped";
  mac.steps = [];
  evidence.steps.push({ name: "Record hosted Mac exception", conclusion: "success" });
  f.evidence.localMacChecks ??= {};
  f.evidence.localMacChecks[run.head_sha] = "arm64 typecheck, channel and app tests passed locally";
}

test("a declared Mac outage can use separate local results on the PR, main or both", () => {
  for (const indices of [[1], [3], [1, 3]]) {
    const f = fixture();
    for (const index of indices) hostedMacPaused(f, index);
    assert.deepEqual(blockers(f), []);
  }
});

test("an exception cannot excuse a failed Mac job, a missing announcement or another skipped check", () => {
  for (const [index, reason] of [[1, "MAIN_LULU"], [3, "PR_LULU"]]) {
    for (const change of [
      jobs => { jobs[0].conclusion = "cancelled"; },
      jobs => { jobs[0].conclusion = "failure"; },
      jobs => { jobs[0].steps.push({ name: "Check Apple Silicon", conclusion: "failure" }); },
      jobs => { jobs[1].steps.pop(); },
      jobs => { jobs[1].steps.at(-1).conclusion = "skipped"; },
      jobs => { jobs[1].steps[0].conclusion = "skipped"; },
      jobs => { jobs.push({ name: "Extra check", conclusion: "skipped" }); },
      jobs => { jobs.push({ ...jobs[0] }); },
      jobs => { jobs.shift(); },
    ]) {
      const f = fixture();
      hostedMacPaused(f, index);
      change(f.runs[index].jobs);
      assert.deepEqual(blockers(f), [reason]);
    }
  }
});

test("a local Mac note cannot be inherited from another commit or replace the Python jobs", () => {
  for (const [index, reason] of [[1, "MAIN_LULU"], [3, "PR_LULU"]]) {
    for (const note of [undefined, " ", "<本机检查结果>"]) {
      const f = fixture();
      hostedMacPaused(f, 1);
      hostedMacPaused(f, 3);
      f.evidence.localMacChecks[f.runs[index].head_sha] = note;
      assert.deepEqual(blockers(f), [reason]);
    }
  }
  const f = fixture();
  hostedMacPaused(f, 1);
  f.runs[0].jobs[1].conclusion = "skipped";
  assert.deepEqual(blockers(f), ["MAIN_CI"]);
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

test("copying the guide's review prompt cannot stand in for a maintainer's own notes", () => {
  const f = fixture();
  f.reviews = [];
  for (const note of ["实际检查过的行为和风险", " <实际检查过的行为和风险> ", " ", "\nother text"]) {
    f.comments = [{ author_association: "OWNER", user: { type: "User" },
      body: "/lulu-reviewed " + head + " " + note, created_at: day(4), updated_at: day(4) }];
    assert.deepEqual(blockers(f), ["REVIEW"]);
  }
});

test("the release record from the guide still needs real notes after filling in SHA and digest", () => {
  const guide = readFileSync(new URL("../../../docs/lulu-release.md", import.meta.url), "utf8");
  const template = JSON.parse(guide.match(/```json\s+([\s\S]+?)```/)[1]);
  for (const field of ["mac", "upgrade", "rollback", "phoneNotes", "issues"]) {
    const f = fixture();
    if (field === "issues") f.evidence.issues[3] = template.issues["19"];
    else f.evidence[field] = template[field];
    const reason = field === "issues" ? "SCOPE" : field === "phoneNotes" ? "PHONE" : "EVIDENCE";
    assert.deepEqual(blockers(f), [reason], field);
  }
  const f = fixture();
  f.evidence.issues[3] = "<https://example.org/result>";
  assert.deepEqual(blockers(f), []);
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
