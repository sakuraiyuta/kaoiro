#!/usr/bin/env node
// Plans schema-2 release tags and renders their notes. Reads only: no tags,
// pushes or fetches (docs/plans/issue-709-release-reduction.md section 3.3).
import { execChildSync } from "./child-process-environment.mjs";
import { dirname, posix } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BUILD_REPOSITORY_ID, formatLandingVersion, parseLandingVersion,
  validateReleaseRecord } from "./build-identity.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const SHA = /^[0-9a-f]{40}$/;
const CALVER_TAG = /^v\d{4}\.\d{2}\.\d{2}\./;
const REGULAR_BLOB = /^100(?:644|755) blob /;
// Include definitions in containers and with multiline labels.
const LINK = /(\]\(|(?<!\]\[[^\]]*)\]:)([ \t]*(?:\r?\n[ \t]*)?)([^\s)]*)/g;

function git(args, cwd, raw = false, maxBuffer) {
  const result = execChildSync("git", "git", args, {
    cwd, stdio: ["ignore", "pipe", "pipe"], timeout: 15_000, maxBuffer,
  });
  return raw ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    .decode(result) : result.toString("utf8").trim();
}

function refuse(message) {
  throw new Error(`release tag refused: ${message}`);
}

function requireCommit(cwd, revision) {
  if (!SHA.test(revision) || git(
    ["rev-parse", "--verify", `${revision}^{commit}`], cwd) !== revision) {
    refuse("revision must be a full 40-hex commit in this checkout");
  }
}

function isInlineImage(text, offset) {
  const before = text.slice(0, offset);
  let depth = 1;
  for (const match of [...before.matchAll(/\\[\\[\]]|[\[\]]/g)].reverse()) {
    if (match[0] === "]") depth++;
    if (match[0] === "[" && --depth === 0) {
      return /(?:^|[^\\])(?:\\\\)*!$/.test(before.slice(0, match.index));
    }
  }
  return false;
}

export function renderNote(text, { repo, tag, files }) {
  const note = `docs/release/${tag}.md`;
  return text.replace(LINK, (match, lead, gap, dest, offset) => {
    if (/^https?:\/\//i.test(dest)) return match;
    const [, path, fragment = ""] = /^([\w./-]*)(#[^\s()]+)?$/.exec(dest) ?? [];
    const line = text.slice(0, offset + lead.length + gap.length)
      .split("\n").length;
    const where = `${note}:${line} at ${tag}`;
    if (path === undefined || path.startsWith("/") || (!path && !fragment) ||
        (lead === "](" && (isInlineImage(text, offset) ||
          !/^\s*\)/.test(text.slice(offset + match.length))))) {
      refuse(`${where}: unsupported link destination ${JSON.stringify(dest)}`);
    }
    const target = path ? posix.join(posix.dirname(note), path) : note;
    if (!files.has(target)) refuse(`${where}: no such file: ${target}`);
    if (!repo) return match;
    const base = `https://github.com/${repo}/blob/${tag}`;
    return `${lead}${gap}${base}/${target}${fragment}`;
  });
}

function renderNoteAt(cwd, revision, tag, repo) {
  const note = `docs/release/${tag}.md`;
  const entry = git(["ls-tree", "--full-tree", revision, "--", note], cwd);
  if (!entry) return undefined;
  if (!REGULAR_BLOB.test(entry)) refuse(`${note} is not a file at ${tag}`);
  const tree = git(["ls-tree", "-rz", "--full-tree", revision], cwd, true,
    16 * 1024 * 1024);
  const files = new Set(tree.split("\0").filter((row) => REGULAR_BLOB.test(row))
    .map((row) => row.slice(row.indexOf("\t") + 1)));
  return renderNote(git(["show", `${revision}:${note}`], cwd, true),
    { repo, tag, files });
}

/** Returns `{ name, record, commands }` for the next release tag of `revision`
 *  on `day` (UTC `YYYY-MM-DD`), or throws when the revision cannot be released
 *  under a new tag. */
export function planReleaseTag(cwd = repoRoot, { revision, day = new Date().toISOString().slice(0, 10) } = {}) {
  if (git(["status", "--porcelain"], cwd) !== "") refuse("the checkout is dirty");
  const head = git(["rev-parse", "HEAD"], cwd);
  const target = revision ?? head;
  requireCommit(cwd, target);
  // The claim is checked by its canonical name, whatever it points at, as the
  // reader does; an unreadable namespace makes git() throw and refuses.
  if (git(["for-each-ref", "--format=%(objectname)", `refs/tags/identity/landing/${target}`], cwd) !== "") {
    refuse(`a landing claim exists for ${target}`);
  }
  const local = git(["tag", "--points-at", target], cwd).split("\n").filter(Boolean);
  const localTag = local.find((name) => CALVER_TAG.test(name));
  if (localTag) refuse(`already tagged as ${localTag}`);

  const remote = git(["ls-remote", "--tags", "origin"], cwd).split("\n").filter(Boolean).map((row) => {
    const [object, ref] = row.split("\t");
    if (!SHA.test(object) || !ref?.startsWith("refs/tags/")) refuse("cannot read the origin tag inventory");
    return { object, ref: ref.slice("refs/tags/".length) };
  });
  if (remote.some(({ ref }) => ref === `identity/landing/${target}`)) refuse(`a landing claim exists on origin for ${target}`);
  const remoteTag = remote.find(({ object, ref }) => object === target && CALVER_TAG.test(ref.replace(/\^\{\}$/, "")));
  if (remoteTag) refuse(`already tagged on origin as ${remoteTag.ref.replace(/\^\{\}$/, "")}`);

  const prefix = `v${formatLandingVersion(day, 1).slice(0, -2)}.`;
  const used = remote.map(({ ref }) => ref).filter((ref) => ref.startsWith(prefix))
    .map((ref) => ref.slice(prefix.length)).filter((n) => /^[1-9][0-9]{0,5}$/.test(n)).map(Number);
  const version = formatLandingVersion(day, Math.max(0, ...used) + 1);
  const record = validateReleaseRecord({ schema: 2, kind: "release", repository_id: BUILD_REPOSITORY_ID,
    revision: target, branch: "develop", version });
  const name = `v${version}`;
  return { name, record, commands: [
    `git tag -a -m '${JSON.stringify(record)}' ${name} ${target}`,
    `git push origin refs/tags/${name}`,
  ] };
}

function main() {
  const [action, ...args] = process.argv.slice(2);
  if (action === "render-note") {
    const [repo, tag, revision] = args;
    if (args.length !== 3 || !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
        !tag.startsWith("v") || !parseLandingVersion(tag.slice(1))) {
      refuse("usage: release-tag.mjs render-note <owner/repo> <tag> <commit>");
    }
    const cwd = process.cwd();
    requireCommit(cwd, revision);
    const note = renderNoteAt(cwd, revision, tag, repo);
    if (note === undefined) refuse(`docs/release/${tag}.md is missing`);
    process.stdout.write(note);
    return;
  }
  if (action !== "plan") {
    throw new Error("usage: release-tag.mjs plan [--revision <40-hex>] " +
      "[--day YYYY-MM-DD] [--repo <dir>]");
  }
  let cwd = repoRoot;
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const value = args[i + 1];
    if (!["--revision", "--day", "--repo"].includes(args[i])) throw new Error(`unsupported option: ${args[i]}`);
    if (!value || value.startsWith("-")) throw new Error(`${args[i]} requires a value`);
    if (args[i] === "--repo") cwd = value;
    else if (args[i] === "--revision") options.revision = value;
    else options.day = value;
    i++;
  }
  const plan = planReleaseTag(cwd, options);
  if (renderNoteAt(cwd, plan.record.revision, plan.name) === undefined) {
    process.stderr.write(`docs/release/${plan.name}.md is missing at the ` +
      "planned commit; links were not checked.\n");
  }
  process.stdout.write([
    `tag: ${plan.name}`,
    `record: ${JSON.stringify(plan.record)}`,
    "Commands for the release operator:",
    ...plan.commands,
    "",
  ].join("\n"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch (error) {
    process.stderr.write(`release-tag: ${error.message}\n`);
    process.exitCode = 78;
  }
}
