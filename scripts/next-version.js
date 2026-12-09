// Works out the next release version from Conventional Commits.
//
//   node scripts/next-version.js            version for HEAD, as key=value lines
//                                           (CI appends them to $GITHUB_OUTPUT)
//   node scripts/next-version.js --check A..B
//                                           fails if a commit in A..B isn't a
//                                           Conventional Commit
//   node scripts/next-version.js --check-title "PR title"
//                                           the same for a PR title, which
//                                           becomes the message of a squash merge
//
// The last release is the highest vMAJOR.MINOR.PATCH tag reachable from HEAD.
// Commits since then decide the bump: a breaking change ("feat!:", "fix(x)!:"
// or a "BREAKING CHANGE:" footer) bumps MAJOR, any "feat" bumps MINOR, and
// anything else bumps PATCH, so every merge to main still publishes an image.
// With no release tag yet, the first version is 1.0.<CI run number>, which
// carries on from the run-number versions published before this script.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const TYPES = ["feat", "fix", "perf", "refactor", "docs", "test", "build", "ci", "chore", "style", "revert"];
const LEVELS = ["patch", "minor", "major"];
const HEADER = /^(?<type>[a-z]+)(?:\((?<scope>[^()\r\n]+)\))?(?<bang>!)?: \S/;
const BREAKING_FOOTER = /^BREAKING[ -]CHANGE: /m;
const TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

// Parses one commit message. Returns null if it isn't a Conventional Commit.
// Git's own revert and merge messages count, as their commits wrap ones
// that were checked.
export function parseCommit(message) {
  const [subject] = message.split("\n");
  if (/^(Revert|Merge) /.test(subject)) return { type: subject.split(" ")[0].toLowerCase(), breaking: false };
  const m = HEADER.exec(subject);
  if (!m || !TYPES.includes(m.groups.type)) return null;
  return { type: m.groups.type, breaking: Boolean(m.groups.bang) || BREAKING_FOOTER.test(message) };
}

export function bumpLevel(messages) {
  let level = 0;
  for (const message of messages) {
    const c = parseCommit(message);
    if (c?.breaking) return "major";
    if (c?.type === "feat") level = 1;
  }
  return LEVELS[level];
}

export function bump(version, level) {
  const [major, minor, patch] = version.split(".").map(Number);
  if (level === "major") return `${major + 1}.0.0`;
  if (level === "minor") return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

// Highest release among tag names, as "1.2.3", or null.
export function latestRelease(tags) {
  const parsed = tags.map((t) => TAG.exec(t.trim())?.slice(1).map(Number)).filter(Boolean);
  parsed.sort((a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2]);
  return parsed[0]?.join(".") ?? null;
}

// lastRelease: "1.2.3" or null; messages: commit messages since that release.
export function nextVersion(lastRelease, messages, runNumber = 0) {
  if (!lastRelease) return { version: `1.0.${runNumber}`, level: "first release", isNew: true };
  if (messages.length === 0) return { version: lastRelease, level: "none", isNew: false };
  const level = bumpLevel(messages);
  return { version: bump(lastRelease, level), level, isNew: true };
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
// Full messages of the commits in a range, oldest first, each ending in NUL.
const messagesIn = (range, ...opts) =>
  git("log", "--reverse", "--format=%B%x00", ...opts, range)
    .split("\0")
    .map((m) => m.trim())
    .filter(Boolean);

function explain(bad) {
  for (const m of bad) console.error(`::error::Not a Conventional Commit: "${m.split("\n")[0]}"`);
  if (bad.length) {
    console.error(`Start each commit with a type (${TYPES.join(", ")}), e.g. "feat: add X" or "fix(live): Y".`);
    console.error(`Add "!" after the type ("feat!: ...") for a breaking change.`);
    process.exit(1);
  }
}

function check(range) {
  explain(messagesIn(range, "--no-merges").filter((m) => !parseCommit(m)));
  console.log(`All commits are Conventional Commits; they would make a ${bumpLevel(messagesIn(range))} release.`);
}

function checkTitle(title) {
  explain(parseCommit(title) && !title.startsWith("Merge ") ? [] : [title]);
  console.log(`PR title is a Conventional Commit; squash-merged, it would make a ${bumpLevel([title])} release.`);
}

function release() {
  const last = latestRelease(git("tag", "--merged", "HEAD", "--list", "v*").split("\n"));
  const messages = last ? messagesIn(`v${last}..HEAD`) : [];
  const { version, level, isNew } = nextVersion(last, messages, Number(process.env.GITHUB_RUN_NUMBER ?? 0));
  console.error(`Last release: ${last ?? "none"}; ${messages.length} commit(s) since; bump: ${level}; version: ${version}`);
  const [major, minor] = version.split(".");
  console.log(`version=${version}`);
  console.log(`minor=${major}.${minor}`);
  console.log(`tag=v${version}`);
  console.log(`new=${isNew}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [flag, arg] = process.argv.slice(2);
  if (flag === "--check") check(arg);
  else if (flag === "--check-title") checkTitle(arg);
  else release();
}
