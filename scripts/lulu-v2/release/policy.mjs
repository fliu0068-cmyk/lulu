// The same policy is used by the PR check, the read-only CLI and offline tests.
const before = (at, limit) => Date.parse(at) <= Date.parse(limit);
const text = value => typeof value === "string" && !!value.trim();
const sha = /^[0-9a-f]{40}$/;
const digest = /^[0-9a-f]{64}$/;

export function packageVersion(script) {
  const version = /^(?:version=([0-9]+\.[0-9]+\.[0-9]+)|plutil -replace CFBundleShortVersionString -string ([0-9]+\.[0-9]+\.[0-9]+) )/m.exec(script);
  return version ? "v" + (version[1] || version[2]) : null;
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
        !r.user?.login || r.user.login === pr.user?.login || !before(r.submitted_at, pr.merged_at)) continue;
    const previous = latest.get(r.user.login);
    if (!previous || r.id > previous.id) latest.set(r.user.login, r);
  }
  const decisions = [...latest.values()];
  if (decisions.some(r => r.state === "CHANGES_REQUESTED")) return false;
  if (decisions.some(r => r.state === "APPROVED" && r.commit_id === pr.head.sha)) return true;
  // A solo owner cannot approve their own PR in GitHub. Require a human record
  // tied to the full head, never a checkbox, a bot, or an edit after merge.
  const prefix = "/lulu-reviewed " + pr.head.sha + " ";
  return comments.some(c => c.author_association === "OWNER" && c.user?.type === "User" &&
    before(pr.created_at, c.created_at) && before(c.updated_at, pr.merged_at) &&
    c.body?.startsWith(prefix) && text(c.body.slice(prefix.length)));
}

export function latestRun(runs, workflow, commit, pr) {
  return runs.filter(r => r.head_sha === commit && r.path === ".github/workflows/" + workflow + ".yml" &&
    (pr ? r.event === "pull_request" && r.pull_requests?.some(p => p.number === pr.number)
      : r.event === "push" && r.head_branch === "main"))
    .sort((a, b) => b.id - a.id)[0];
}

function passed(runs, workflow, commit, pr, cutoff) {
  const run = latestRun(runs, workflow, commit, pr);
  return run?.status === "completed" && run.conclusion === "success" &&
    before(run.updated_at, cutoff) && run.jobs?.length > 0 &&
    run.jobs.every(job => job.conclusion === "success") &&
    (workflow !== "lulu" || run.jobs.some(job => job.name === "Lulu Mac and WeChat"));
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
      need(passed(f.runs, name, pr.head.sha, pr, pr.merged_at), "PR_" + name.toUpperCase());
    need(issueNumbers(pr.body).every(id => text(e?.issues?.[id])), "SCOPE");
  }
  for (const name of ["ci", "lulu"])
    need(passed(f.runs, name, candidate, null, cutoff), "MAIN_" + name.toUpperCase());
  need(e?.tag === f.tag && e.commit === candidate && [e.mac, e.upgrade, e.rollback].every(text), "EVIDENCE");
  need(digest.test(f.digest) && f.digest === e?.sha256, "PACKAGE");
  need(["verified", "unverified"].includes(e?.phone) && text(e?.phoneNotes), "PHONE");
  return failures;
}
