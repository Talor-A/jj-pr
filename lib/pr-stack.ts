import { PROD_JJ_CONFIG } from "./config";
import { shellQuote } from "./exec";
import { REMOTE_BOOKMARK_SURVIVES_PUSH } from "./revset";
import type { PullRequest } from "./schema";

export function closestBookmarkBeforeChangeRevset(change: string): string {
  return `closest_bookmark(${change}-)`;
}

// Lists the bookmarks on a commit as GitHub will see them after jj-pr pushes:
// local bookmarks, plus remote bookmarks no local bookmark supersedes. A
// stale remote position (local moved elsewhere, not yet pushed) is skipped,
// so its name can't bind a PR to the wrong commit.
export function jjLogBookmarksCommand(
  revset: string,
  configFile: string = PROD_JJ_CONFIG,
): string {
  return `jj --config-file ${configFile} log -r ${shellQuote(revset)} --no-graph -T 'bookmarks.filter(|b| !b.remote() || ${REMOTE_BOOKMARK_SURVIVES_PUSH}).map(|b| b.name() ++ if(b.remote(), "@" ++ b.remote(), "")).join("\\n") ++ "\\n"'`;
}

// One entry per change in the stack, oldest first, answering: which
// bookmark represents this change on GitHub?
//   pr      — an existing bookmark that already has an open PR
//   local   — an existing local bookmark, pushable but PR-less
//   planned — no usable bookmark; jj-pr invented a name (not yet pushed)
export type ResolvedBookmark =
  | { kind: "pr"; change: string; headBookmark: string; existingPr: PullRequest }
  | { kind: "local"; change: string; headBookmark: string; existingPr?: undefined }
  | { kind: "planned"; change: string; headBookmark: string; existingPr?: undefined };

export type PlannedBookmark = Extract<ResolvedBookmark, { kind: "planned" }>;

export interface StackEntry {
  change: string;
  headBookmark: string;
  baseBranch: string;
  prNumber?: number; // absent until the PR exists
}

// Matches a generated "## PR Stack" section and the bullet list that follows.
// Global so every prior section is stripped (a body that already accumulated
// duplicates self-heals), and tolerant of trailing heading whitespace and
// extra blank lines after the heading. Bodies are normalized to LF before
// this runs, since GitHub returns PR bodies with CRLF.
export const PR_STACK_SECTION_PATTERN =
  /(?:^|\n)(?:<!-- GENERATED_PR_STACK -->\n)?## PR Stack[ \t]*\n\n*(?:[-*] .+(?:\n|$))+/gm;

export interface ParsedPrStack {
  above: number[]; // PRs listed above the trunk line: the live stack
  below: number[]; // merged PRs carried below the trunk line
}

// Reads PR numbers back out of a previously generated section, split at the
// trunk line. Only GitHub pull URLs count; `[new PR] ...` placeholders and
// the trunk line itself are structural. Returns undefined when the body has
// no section.
export function parsePrStackSection(body: string): ParsedPrStack | undefined {
  const sections = body.replace(/\r\n/g, "\n").match(PR_STACK_SECTION_PATTERN);
  const section = sections?.[sections.length - 1];
  if (section === undefined) return undefined;

  const numbersIn = (bullets: string[]) =>
    bullets.flatMap((line) => {
      const url = line.match(
        /https:\/\/github\.com\/[^/\s)>]+\/[^/\s)>]+\/pull\/(\d+)\b/,
      );
      return url ? [Number(url[1])] : [];
    });

  const bullets = section.split("\n").filter((line) => /^[-*] /.test(line));
  const trunkIndex = bullets.findIndex((line) => /^[-*] `[^`]+`$/.test(line));
  if (trunkIndex === -1) return { above: numbersIn(bullets), below: [] };
  return {
    above: numbersIn(bullets.slice(0, trunkIndex)),
    below: numbersIn(bullets.slice(trunkIndex + 1)),
  };
}

// Renders the "## PR Stack" section. Entries arrive oldest-first (stack
// order); the section lists newest-first, ending at trunk. Merged ancestor
// PRs stay listed below the trunk line -- their content landed in trunk, and
// GitHub renders the bare URLs with the purple merged badge.
export function renderStackMarkdown(
  entries: StackEntry[],
  trunk: string,
  nameWithOwner: string,
  mergedTail: number[] = [],
): string {
  const lines = ["## PR Stack"];
  let renderedRuns = 0;
  for (const run of stackRuns(entries)) {
    if (renderedRuns > 0) lines.push("- ...");
    for (const entry of run) {
      lines.push(formatStackEntry(entry, nameWithOwner));
    }
    renderedRuns += 1;
  }
  lines.push(`- \`${trunk}\``);
  for (const number of mergedTail) {
    lines.push(`- https://github.com/${nameWithOwner}/pull/${number}`);
  }
  return `${lines.join("\n")}\n`;
}

function formatStackEntry(entry: StackEntry, nameWithOwner: string): string {
  return entry.prNumber !== undefined
    ? `- https://github.com/${nameWithOwner}/pull/${entry.prNumber}`
    : `- [new PR] ${entry.headBookmark}`;
}

function stackRuns(entries: StackEntry[]): StackEntry[][] {
  const entriesByHead = new Map(
    entries.map((entry) => [entry.headBookmark, entry]),
  );
  const childrenByBase = new Map<string, StackEntry[]>();
  for (const entry of entries) {
    const children = childrenByBase.get(entry.baseBranch) ?? [];
    children.push(entry);
    childrenByBase.set(entry.baseBranch, children);
  }

  const rendered = new Set<string>();
  const runs: StackEntry[][] = [];
  for (const entry of [...entries].reverse()) {
    if (rendered.has(entry.change)) continue;

    const run: StackEntry[] = [];
    let current: StackEntry | undefined = entry;
    while (current && !rendered.has(current.change)) {
      run.push(current);
      rendered.add(current.change);

      const parent = entriesByHead.get(current.baseBranch);
      if (parent === undefined) break;
      if ((childrenByBase.get(parent.headBookmark) ?? []).length !== 1) break;
      current = parent;
    }
    runs.push(run);
  }
  return runs;
}

// Revset of base-branch candidates: real bookmarks plus changes whose
// bookmarks are only planned (not yet pushed, e.g. during a dry run). With no
// planned changes this degenerates to `bookmarks()`, so
// `heads(trunk()..X & proposedBookmarkRevset(...))` stays equivalent to the
// `closest_bookmark(X)` alias in config.toml.
export function proposedBookmarkRevset(
  bookmarks: ResolvedBookmark[],
): string {
  const plannedNewChanges = bookmarks
    .filter((item) => item.kind === "planned")
    .map((item) => item.change);
  if (plannedNewChanges.length === 0) return "bookmarks()";
  return `(bookmarks() | ${plannedNewChanges.join(" | ")})`;
}
