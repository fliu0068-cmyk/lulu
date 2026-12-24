// The same policy is used by the PR check, the read-only CLI and offline tests.
const before = (at, limit) => Date.parse(at) <= Date.parse(limit);
// Do not count unchanged guide prompts as evidence. A Markdown URL is a valid reference.
function text(value) {
  const note = typeof value === "string" ? value.trim() : "";
  return !!note && !/^<(?!https?:\/\/)[^<>]+>$/iu.test(note);
}
const sha = /^[0-9a-f]{40}$/;
const digest = /^[0-9a-f]{64}$/;

export function packageVersion(script) {
  // Recognize the legacy literal and the current shared variable without running shell code.
  const declarations = [...script.matchAll(/^[ \t]*version=(.*)$/gm)];
  if (declarations.length > 1) return null;
  const declared = declarations[0]?.[1].trim();
  const fields = [...script.matchAll(/^[ \t]*plutil -replace CFBundle(?:ShortVersionString|Version) -string (\S+)/gm)]
    .map(match => match[1] === '"$version"' ? declared : match[1]);
  const value = declared ?? fields[0];
  return /^\d+\.\d+\.\d+$/.test(value) && fields.every(v => v === value) ? "v" + value : null;
}

export function issueNumbers(body = "") {
  const plain = (body || "").replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  const ids = new Set();
  let fence;
  for (const line of plain.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = undefined;
      continue;
    }
    if (fence || !/^ {0,3}(?:refs|closes|fixes|resolves)\s+#[1-9]\d*(?:\s*,\s*#[1-9]\d*)*\s*$/i.test(line)) continue;
    for (const id of line.matchAll(/#(\d+)/g)) ids.add(Number(id[1]));
  }
  return [...ids];
}

export function issuesReady(pr, issues) {
  const ids = issueNumbers(pr.body);
  return ids.length > 0 && ids.every(id => issues.some(issue =>
    issue.number === id && !issue.pull_request && before(issue.created_at, pr.created_at)));
}

export function mergedCandidate(pr, candidate, cutoff) {
  return pr?.base?.ref === "main" && pr.state === "closed" && pr.draft === false &&
    sha.test(pr.head?.sha) && pr.merge_commit_sha === candidate &&
    before(pr.created_at, pr.merged_at) && before(pr.merged_at, cutoff);
}

function reviewed(pr, reviews, comments) {
  const latest = new Map();
  for (const r of reviews) {
    if (!["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state) ||
        !["MEMBER", "COLLABORATOR", "OWNER"].includes(r.author_association) ||
        !r.user?.login || r.user.login === pr.user?.login ||
        !before(pr.created_at, r.submitted_at) || !before(r.submitted_at, pr.merged_at)) continue;
    const previous = latest.get(r.user.login);
    if (!previous || r.id > previous.id) latest.set(r.user.login, r);
  }
  const decisions = [...latest.values()];
  if (decisions.some(r => r.state === "CHANGES_REQUESTED")) return false;
  if (pr.user?.login && decisions.some(r => r.state === "APPROVED" &&
      r.user.type === "User" && r.commit_id === pr.head.sha)) return true;
  // A solo owner cannot approve their own PR in GitHub. Require a human record
  // tied to the full head, never a checkbox, a bot, or an edit after merge.
  const prefix = "/lulu-reviewed " + pr.head.sha + " ";
  return comments.some(c => {
    if (c.author_association !== "OWNER" || c.user?.type !== "User" ||
        !before(pr.created_at, c.created_at) || !before(c.updated_at, pr.merged_at) ||
        !c.body?.startsWith(prefix)) return false;
    const note = c.body.slice(prefix.length).split(/[\r\n]/, 1)[0].trim();
    return text(note) && note !== "实际检查过的行为和风险";
  });
}

function belongsToPR(run, pr, headPulls) {
  if (!Array.isArray(run.pull_requests)) return false;
  if (run.pull_requests.length) return run.pull_requests.some(p => p.number === pr.number);
  // GitHub can drop run backlinks after a merge. Only use the head's
  // independent association when repo, branch, SHA and time identify one PR.
  const repo = run.head_repository?.full_name;
  if (!repo || !run.head_branch || !before(pr.created_at, run.created_at) ||
      !before(run.created_at, pr.merged_at) || pr.head.ref !== run.head_branch ||
      pr.head.repo?.full_name !== repo) return false;
  const matches = headPulls.filter(p => p.head?.sha === run.head_sha &&
    p.head.ref === run.head_branch && p.head.repo?.full_name === repo &&
    before(p.created_at, run.created_at) && (!p.closed_at || before(run.created_at, p.closed_at)));
  return matches.length === 1 && matches[0].number === pr.number;
}

export function latestRun(runs, workflow, commit, pr, headPulls = []) {
  return runs.filter(r => r.head_sha === commit && r.path === ".github/workflows/" + workflow + ".yml" &&
    (pr ? r.event === "pull_request" && belongsToPR(r, pr, headPulls)
      : r.event === "push" && r.head_branch === "main"))
    .sort((a, b) => b.id - a.id)[0];
}

// A job can be green with conditional steps skipped. Match the evidence used
// for this release explicitly, including the PR-only issue check.
function requiredChecks(jobs, workflow, pr, localMacNote) {
  // Only the entire hosted Mac job may be omitted, with a matching, recorded
  // repository switch and separate evidence for this exact commit.
  const macs = jobs.filter(job => job.name === "Lulu Mac and WeChat");
  const mac = macs.length === 1 ? macs[0] : undefined;
  const local = workflow === "lulu" && mac?.conclusion === "skipped" &&
    !mac.steps?.length && text(localMacNote);
  if (!jobs.every(job => job.conclusion === "success" || (local && job === mac))) return false;
  const completed = (name, required) => {
    const matches = jobs.filter(job => job.name === name);
    const steps = matches[0]?.steps;
    return matches.length === 1 && Array.isArray(steps) && required.every(label => {
      const named = steps.filter(step => step.name === label);
      return named.length === 1 && named[0].conclusion === "success";
    });
  };
  if (workflow === "ci") return ["test (py3.11)", "test (py3.12)"].every(name => completed(name, [
    "Unit tests (deterministic mock LLM)",
    "Build sdist + wheel and check metadata",
    "Install wheel in a clean venv and smoke the CLI",
  ]));
  if (!completed("Lulu release evidence", [
    "Check release policy fixtures",
    ...(pr ? ["Verify the PR refers to a pre-existing issue"] : []),
    ...(local ? ["Record hosted Mac exception"] : []),
  ])) return false;
  return local || completed("Lulu Mac and WeChat", [
    "Check Apple Silicon",
    "Install pinned dependencies",
    "Prepare the pinned Electron executable",
    "Typecheck the embedded app",
    "Test setup and simulated WeChat",
    "Run the embedded test suite",
  ]);
}

function passed(f, workflow, commit, pr, cutoff) {
  const run = latestRun(f.runs, workflow, commit, pr, f.headPulls);
  return run?.status === "completed" && run.conclusion === "success" &&
    before(run.updated_at, cutoff) && run.jobs?.length > 0 &&
    requiredChecks(run.jobs, workflow, pr, f.evidence?.localMacChecks?.[commit]);
}

export function blockers(f) {
  const failures = [];
  const need = (ok, reason) => { if (!ok) failures.push(reason); };
  const cutoff = f.release?.published_at || new Date().toISOString();
  const { candidate, pr, evidence: e } = f;
  need(!f.release && !f.tags.includes(f.tag), "TAG_EXISTS");
  need(sha.test(candidate) && candidate === f.main, "NOT_MAIN");
  need(!f.dirty && f.checkout === candidate, "CHECKOUT");
  need(f.packageTag === f.tag, "VERSION");
  const merged = mergedCandidate(pr, candidate, cutoff);
  need(merged, "NO_MERGED_PR");
  if (merged) {
    need(issuesReady(pr, f.issues), "ISSUE");
    need(reviewed(pr, f.reviews, f.comments), "REVIEW");
    for (const name of ["ci", "lulu"])
      need(passed(f, name, pr.head.sha, pr, pr.merged_at), "PR_" + name.toUpperCase());
    need(issueNumbers(pr.body).every(id => text(e?.issues?.[id])), "SCOPE");
  }
  for (const name of ["ci", "lulu"])
    need(passed(f, name, candidate, null, cutoff), "MAIN_" + name.toUpperCase());
  need(e?.tag === f.tag && e.commit === candidate && [e.mac, e.upgrade, e.rollback].every(text), "EVIDENCE");
  need(digest.test(f.digest) && f.digest === e?.sha256, "PACKAGE");
  need(["verified", "unverified"].includes(e?.phone) && text(e?.phoneNotes), "PHONE");
  return failures;
}
