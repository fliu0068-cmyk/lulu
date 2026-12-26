#!/usr/bin/env node
// Only GET requests. No write token, tag, upload or publish operation is needed.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { blockers, issueNumbers, issuesReady, latestRun, mergedCandidate, packageVersion } from "./policy.mjs";
import { verifyMacImage } from "./image.mjs";

const repo = "fliu0068-cmyk/lulu";
const jsonFile = file => JSON.parse(readFileSync(file, "utf8"));
const run = (cmd, args) => execFileSync(cmd, args, {
  encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024,
}).trim();
function get(path, pages = false) {
  const args = ["api", "--hostname", "github.com", "--method", "GET", "repos/" + repo + "/" + path];
  if (pages) args.push("--paginate", "--slurp");
  try {
    return JSON.parse(run("gh", args));
  } catch {
    throw Error("GitHub read failed for " + path + ". Check gh access and retry.");
  }
}
const list = (path, key) => get(path + (path.includes("?") ? "&" : "?") + "per_page=100", true)
  .flatMap(page => key ? page[key] : page);
const issuesFor = pr => issueNumbers(pr.body).map(n => get("issues/" + n));
const shaPattern = /^[0-9a-f]{40}$/;

async function digestFor(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || !stat.size) throw Error("Missing regular DMG");
  const h = createHash("sha256");
  for await (const chunk of createReadStream(file)) h.update(chunk);
  const digest = h.digest("hex");
  if (readFileSync(file + ".sha256", "utf8").trim() !== digest + "  Lulu-arm64.dmg")
    throw Error("The .sha256 file does not match the release image.");
  return digest;
}

function checkIssue(number) {
  if (!/^[1-9]\d*$/.test(number)) throw Error("Expected a Lulu issue number");
  const issue = get("issues/" + number);
  if (issue.pull_request || issue.state !== "open") throw Error("An open Lulu issue is required");
  console.log("Open issue #" + number + " · confirm scope and acceptance criteria before editing.");
}

function checkPr() {
  const event = jsonFile(process.env.GITHUB_EVENT_PATH);
  const pr = event.pull_request;
  if (event.repository?.full_name !== repo || !pr || !issuesReady(pr, issuesFor(pr)))
    throw Error("Add a standalone Refs #N line for a Lulu issue opened before the PR.");
  console.log("Linked issues:", issueNumbers(pr.body).join(", "));
}

async function checkRelease(tag, record) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw Error("Expected vMAJOR.MINOR.PATCH");
  const main = get("commits/main").sha;
  const tags = list("git/matching-refs/tags/" + tag).map(ref => ref.ref.slice(10));
  const release = list("releases").find(r => r.tag_name === tag);
  const candidate = tags.includes(tag) ? get("commits/" + tag).sha : main;
  if (!shaPattern.test(candidate)) throw Error("Invalid GitHub commit");
  const cutoff = release?.published_at || new Date().toISOString();
  const pulls = list("commits/" + candidate + "/pulls");
  const pr = pulls.find(p => mergedCandidate(p, candidate, cutoff));
  const headPulls = pr ? list("commits/" + pr.head.sha + "/pulls") : [];
  const evidence = record ? jsonFile(record) : null;
  console.log("Release", tag, "· candidate", candidate, "· main", main);
  console.log("Associated PRs:", pulls.map(p => "#" + p.number + " " +
    (p.merged_at ? "merged " + p.merged_at : p.state) +
    (release?.published_at && p.created_at > release.published_at ? " (opened after release)" : ""))
    .join(", ") || "none");
  if (pr) console.log("Merged PR #" + pr.number, "· issues", issueNumbers(pr.body).join(", "));
  const runs = [];
  for (const link of [null, ...(pr ? [pr] : [])]) {
    const commit = link ? link.head.sha : candidate;
    const found = list("actions/runs?head_sha=" + commit + "&event=" + (link ? "pull_request" : "push"), "workflow_runs");
    for (const name of ["ci", "lulu"]) {
      const r = latestRun(found, name, commit, link, headPulls);
      if (!r) continue;
      r.jobs = list("actions/runs/" + r.id + "/jobs?filter=latest", "jobs");
      console.log(r.event, name, r.status, r.conclusion, "attempt", r.run_attempt, r.html_url);
      if (name === "lulu" && r.jobs.some(j => j.name === "Lulu Mac and WeChat" && j.conclusion === "skipped"))
        console.log("Hosted Mac skipped. Check localMacChecks for", commit);
      runs.push(r);
    }
  }
  const image = record && join(dirname(resolve(record)), "Lulu-arm64.dmg");
  const reasons = blockers({
    tag, candidate, main, tags, release, pr, runs, evidence, headPulls,
    checkout: run("git", ["rev-parse", "HEAD"]),
    packageTag: packageVersion(readFileSync("scripts/lulu-v2/setup/package.sh", "utf8")),
    dirty: !!run("git", ["status", "--porcelain", "--untracked-files=all"]),
    digest: image ? await digestFor(image) : null,
    issues: pr ? issuesFor(pr) : [],
    reviews: pr ? list("pulls/" + pr.number + "/reviews") : [],
    comments: pr ? list("issues/" + pr.number + "/comments") : [],
  });
  if (!reasons.length) {
    try {
      verifyMacImage(image, tag);
      if (await digestFor(image) !== evidence.sha256) throw Error("File changed during verification");
    } catch (error) {
      console.error("Image verification failed:", error.message);
      reasons.push("PACKAGE");
    }
  }
  // A moving base invalidates the decision regardless of the earlier checks.
  if (!reasons.length && get("commits/main").sha !== main) reasons.push("MAIN_MOVED");
  if (reasons.length) throw Error("Blocked: " + reasons.join(", ") + ". See docs/lulu-release.md.");
  console.log("Phone:", evidence.phone, "· SHA-256:", evidence.sha256);
  console.log("Checks passed. Confirm release scope and authorization separately. No publication performed.");
}

const [mode, arg, ...extra] = process.argv.slice(2);
try {
  if (extra.length || !mode) throw Error("Usage: preflight.mjs --issue N | --pr | vX.Y.Z [record.json]");
  if (mode === "--issue") checkIssue(arg);
  else if (mode === "--pr") checkPr();
  else await checkRelease(mode, arg);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
