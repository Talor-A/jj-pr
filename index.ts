#!/usr/bin/env node
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { constructRevset } from "./lib/revset";
import ora, { type Ora } from "ora";
import {
  combineStdoutAndStderr,
  exec,
  execToSchema,
  execWithStdin,
  mapToStdout,
  shellQuote,
  succeeds,
} from "./lib/exec";
import { help, parseCli, type CliArgs } from "./lib/args";
import { completionScript, isShell, SHELLS } from "./lib/completion";
import {
  detectMergedAncestors,
  type MergedAncestorDetection,
  type MergedAncestorPr,
} from "./lib/merged-prs";
import {
  jjLogBookmarksCommand,
  parsePrStackSection,
  proposedBookmarkRevset,
  PR_STACK_SECTION_PATTERN,
  renderStackMarkdown,
  type PlannedBookmark,
  type ResolvedBookmark,
  type StackEntry,
} from "./lib/pr-stack";
import { parsePushPreview, type PushMove } from "./lib/push-plan";
import {
  JJLogItemJsonSchema,
  PrStateSchema,
  PullRequestListSchema,
  PullRequestSchema,
  PullRequestStackListSchema,
  RepoSchema,
  type PullRequest,
} from "./lib/schema";
import pkg from "./package.json";

import {
  jj,
  jjCommand,
  jjStdoutLines,
  parseUnintegratedOperationId,
} from "./lib/jj";
import { lines, unique } from "./lib/utils";

let _bookmarkPrefix: string | undefined;
// Resolved bookmark prefix for newly-created bookmarks. Prefers the
// `jj-pr.bookmark-prefix` config key (layered from the user's jj config),
// falling back to `<user>/jj/` derived from `user.email`.
async function getBookmarkPrefix(): Promise<string> {
  if (_bookmarkPrefix !== undefined) return _bookmarkPrefix;

  const configured = await jj(`config get jj-pr.bookmark-prefix`)
    .then(mapToStdout)
    .then((s) => s.trim())
    .catch(() => ""); // key unset -> jj exits non-zero

  let prefix = configured;
  if (!prefix) {
    const email = await jj(`config get user.email`)
      .then(mapToStdout)
      .then((s) => s.trim())
      .catch(() => "");
    const user = email.split("@")[0];
    if (!user) {
      throw new Error(
        "Cannot determine a bookmark prefix: set `jj-pr.bookmark-prefix` " +
        "or `user.email` in your jj config.",
      );
    }
    prefix = `${user}/jj/`;
  }

  // Normalize so both "ta/jj" and "ta/jj/" work.
  _bookmarkPrefix = prefix.endsWith("/") ? prefix : `${prefix}/`;
  return _bookmarkPrefix;
}

async function confirm(
  message: string = "proceed? (⏎ / n)",
  /** @default true */
  acceptEmpty: boolean = true,
): Promise<boolean> {
  const rl = createInterface({ input: stdin, output: stdout });
  let reply: string;
  try {
    reply = await rl.question(`${message} `);
  } catch (error) {
    // Ctrl+C (or closing stdin) rejects the pending question with an
    // AbortError. Treat it as a "no" so the caller prints "Aborted." instead
    // of node dumping an uncaught-exception stack trace.
    if (isAbortError(error)) return false;
    throw error;
  } finally {
    rl.close();
  }
  if (reply === "") return acceptEmpty;
  return /^[Yy]/.test(reply);
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (("code" in error && error.code === "ABORT_ERR") ||
      ("name" in error && error.name === "AbortError"))
  );
}

export function bodyWithoutPrStack(body: string): string {
  // GitHub returns PR bodies with CRLF line endings, but we author them with
  // LF. Normalize first so the pattern matches on round-trips; otherwise the
  // old section is left in place and a duplicate gets appended.
  const stripped = body
    .replace(/\r\n/g, "\n")
    .replace(PR_STACK_SECTION_PATTERN, "")
    .trimEnd();

  return stripped.length > 0 ? `${stripped}\n\n` : "";
}

export function bookmarkHead(bookmark: string): string {
  const remoteIndex = bookmark.lastIndexOf("@");
  return remoteIndex === -1 ? bookmark : bookmark.slice(0, remoteIndex);
}

export async function bookmarkHeadsForChange(
  change: string,
): Promise<string[]> {
  const bookmarks = lines((await exec(jjLogBookmarksCommand(change))).stdout);

  return unique(bookmarks.map(bookmarkHead));
}

async function localBookmarkHeadsForChange(change: string): Promise<string[]> {
  return unique(
    await jjStdoutLines(
      `log -r ${shellQuote(change)} --no-graph -T 'local_bookmarks.map(|b| b.name()).join("\\n") ++ "\\n"'`,
    ),
  );
}

const prsByHead = new Map<string, PullRequest>();
const prsByNumber = new Map<number, PullRequest>();

function cachePr(pr: PullRequest, head?: string): PullRequest {
  if (head) {
    prsByHead.set(head, pr);
  }
  prsByNumber.set(pr.number, pr);
  return pr;
}

async function prForHead(head: string): Promise<PullRequest | undefined> {
  if (prsByHead.has(head)) {
    return prsByHead.get(head);
  }

  const existingPrs = await execToSchema(
    PullRequestListSchema,
    `gh pr list --head ${head} --json number,title,baseRefName,body`,
  );

  if (existingPrs[0]) {
    cachePr(existingPrs[0], head);
  }

  return existingPrs[0];
}

async function prForNumber(number: number): Promise<PullRequest> {
  const cached = prsByNumber.get(number);
  if (cached) {
    return cached;
  }

  return cachePr(
    await execToSchema(
      PullRequestSchema,
      `gh pr view ${String(number)} --json number,title,baseRefName,body`,
    ),
  );
}

async function preferredBookmarkHead(change: string): Promise<{
  head?: string;
  existingPr?: PullRequest;
}> {
  const bookmarkHeads = await bookmarkHeadsForChange(change);

  for (const head of bookmarkHeads) {
    const existingPr = await prForHead(head);
    if (existingPr) {
      return { head, existingPr };
    }
  }

  // Without a PR, a bookmark is only a usable head if it is local, since
  // that is what jj-pr can push -- its name doesn't matter (the configured
  // prefix only names bookmarks jj-pr invents). A remote-only bookmark
  // without a PR (deleted locally, or someone else's ref parked on the
  // commit) is treated as no bookmark at all, so the change gets a fresh
  // one, identically on every run.
  const localHeads = await localBookmarkHeadsForChange(change);
  return { head: bookmarkHeads.find((head) => localHeads.includes(head)) };
}

function sanitizeBookmarkDescription(
  description: string,
  fallback: string,
): string {
  // Only the summary line belongs in a bookmark name; stripping the newlines
  // out of a multi-line description would glue the body onto it.
  const slug = (description.split(/\r?\n/)[0] || fallback)
    .replace(/ /g, "-")
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .replace(/--+/g, "-")
    .slice(0, 50)
    .replace(/-+$/g, "");

  return slug || fallback;
}

// A push plan keeps jj's original preview as a fallback for output from a
// future jj version that we cannot yet summarize. Recognized bookmark moves
// are rendered from the structured records below instead.
interface PushPlan {
  raw: string;
  moves: PushMove[];
}

// Gather half: read-only. Returns the push plan, or null when jj reports
// nothing to push. When an operation is provided, previews the exact staged
// repository state. Strips jj's dry-run disclaimer line from `raw`.
async function planPush(
  revset: string,
  operation?: string,
): Promise<PushPlan | null> {
  const atOperation = operation
    ? `--at-op ${shellQuote(operation)} `
    : "";
  const output = await jj(
    `${atOperation}git push --dry-run -r ${shellQuote(revset)}`,
  )
    .then(combineStdoutAndStderr)
    .then((s) => s.trim());
  if (output.endsWith("Nothing changed.")) return null;
  const raw = output.replace("\nDry-run requested, not pushing.", "");
  return { raw, moves: parsePushPreview(raw) };
}

// Gather half: read-only. `jj git push -r` only pushes bookmarks that already
// track the remote; a bookmark the user created locally and never pushed is
// skipped with a warning ("Refusing to create new remote bookmark ...") that
// still ends in "Nothing changed.", so planPush sees nothing to push and the
// later `gh pr create` fails with "Head ref must be a branch". Returns the
// subset of `names` that exist as local bookmarks but track no real remote
// (the `git` pseudo-remote doesn't count); those need an explicit
// `git push --bookmark`, which is allowed to create the remote ref.
async function untrackedLocalBookmarks(
  revset: string,
  names: string[],
): Promise<string[]> {
  if (names.length === 0) return [];
  const entries = await jjStdoutLines(
    `bookmark list --all-remotes -r '(${revset})' -T 'name ++ "\t" ++ remote ++ "\t" ++ if(remote, tracked, present) ++ "\n"'`,
  );
  const localPresent = new Set<string>();
  const tracked = new Set<string>();
  for (const entry of entries) {
    const [name, remote, flag] = entry.split("\t");
    if (!name || flag !== "true") continue;
    if (!remote) localPresent.add(name);
    else if (remote !== "git") tracked.add(name);
  }
  return names.filter(
    (name) => localPresent.has(name) && !tracked.has(name),
  );
}

async function ensureTrunk(): Promise<string> {
  const trunk = await jj(`bookmark list -r 'trunk()' -T 'name ++ "\n"'`)
    .then(mapToStdout)
    .then((x) => x.trim())
    .then(lines);
  if (!trunk[0]) {
    throw new Error("Unable to find trunk bookmark");
  }

  if (trunk.includes("main")) {
    return "main";
  }
  if (trunk.includes("master")) {
    return "master";
  }
  return trunk[0];
}

async function handleFix(spinner: Ora, revset: string, dryRun: boolean) {
  if (dryRun) return;

  spinner.start();
  spinner.text = "";

  const hasFixTools = await succeeds(jjCommand(`config get fix.tools`));

  if (hasFixTools) {
    spinner.text = "fixing...";
    await jj(`fix -s '(${revset}) & mutable()'`);
  }
}

// Resolves every change in the stack (oldest first) to the bookmark that
// will represent it, in one pass: an existing PR head wins, then a local
// bookmark, otherwise a name is invented. Names are reserved sequentially
// in stack order so a slug colliding with an existing bookmark (local or
// remote) or an earlier planned one gets a -2/-3/... suffix, rather than
// failing `git push --named` halfway through the stack.
async function resolveBookmarks(
  changes: string[],
): Promise<ResolvedBookmark[]> {
  const heads = await Promise.all(
    changes.map(async (change) => ({
      change,
      ...(await preferredBookmarkHead(change)),
    })),
  );

  const bookmarkPrefix = await getBookmarkPrefix();
  const taken = await takenBookmarkNames();
  const descriptions = new Map(
    await Promise.all(
      heads
        .filter(({ head }) => !head)
        .map(
          async ({ change }) =>
            [
              change,
              await execToSchema(
                JJLogItemJsonSchema,
                jjCommand(
                  `log -r ${shellQuote(change)} --no-graph -T 'json(self)'`,
                ),
              ),
            ] as const,
        ),
    ),
  );

  return heads.map(({ change, head, existingPr }): ResolvedBookmark => {
    if (head && existingPr) {
      return { kind: "pr", change, headBookmark: head, existingPr };
    }
    if (head) {
      return { kind: "local", change, headBookmark: head };
    }
    const item = descriptions.get(change)!;
    return {
      kind: "planned",
      change,
      headBookmark: uniqueBookmarkName(
        `${bookmarkPrefix}${sanitizeBookmarkDescription(item.description, item.change_id)}`,
        taken,
      ),
    };
  });
}

async function takenBookmarkNames(): Promise<Set<string>> {
  return new Set(
    await jjStdoutLines(`bookmark list --all-remotes -T 'name ++ "\\n"'`),
  );
}

function uniqueBookmarkName(base: string, taken: Set<string>): string {
  let name = base;
  for (let suffix = 2; taken.has(name); suffix++) {
    name = `${base}-${suffix}`;
  }
  taken.add(name);
  return name;
}

async function preferredProposedBookmarkHead(
  change: string,
  bookmarksAndPRs: ResolvedBookmark[],
  // Revset fragment excluding merged-PR heads (and their ancestry) from base
  // candidacy: pre-rebase they still sit between trunk and the change, but
  // the plan must match the post-rebase graph, where they are gone.
  excludeMerged: string = "",
): Promise<{
  head?: string;
  existingPr?: PullRequest;
}> {
  const plannedHeadsByChange = new Map(
    bookmarksAndPRs
      .filter((item) => item.kind === "planned")
      .map((item) => [item.change, item.headBookmark]),
  );
  const closestBookmarkChanges = await jjStdoutLines(
    `log --no-graph -r ${shellQuote(
      `heads(trunk()..${change}- & ${proposedBookmarkRevset(bookmarksAndPRs)}${excludeMerged})`,
    )} -T 'change_id ++ "\n"'`,
  );

  const bookmarkHeads = unique(
    (
      await Promise.all(
        closestBookmarkChanges.map(async (candidateChange) => [
          ...(plannedHeadsByChange.get(candidateChange)
            ? [plannedHeadsByChange.get(candidateChange)!]
            : []),
          ...(await bookmarkHeadsForChange(candidateChange)),
        ]),
      )
    ).flat(),
  );

  for (const head of bookmarkHeads) {
    const existingPr = await prForHead(head);
    if (existingPr) {
      return { head, existingPr };
    }
  }

  return { head: bookmarkHeads[0] };
}
interface PRPlanCreate {
  action: "create";
  headBookmark: string;
  baseBranch: string;
  existingPr?: undefined;
  change: string;
}
interface PRPlanUpdate {
  // base needs to move to a new branch
  action: "update";
  headBookmark: string;
  baseBranch: string;
  existingPr: PullRequest;
  change: string;
}
interface PRPlanNoop {
  // the base is already up-to-date
  action: "noop";
  headBookmark: string;
  baseBranch: string;
  existingPr: PullRequest;
  change: string;
}
type PRPlan = PRPlanCreate | PRPlanUpdate | PRPlanNoop;

interface NativeStackBaseUpdateBlocker {
  plan: PRPlanUpdate;
  stack: {
    number: number;
    position: number;
    size: number;
  };
}

async function createPrPlans(
  bookmarksAndPRs: ResolvedBookmark[],
  trunk: string,
  excludeMerged: string = "",
): Promise<PRPlan[]> {
  const plans = await Promise.all(
    bookmarksAndPRs.map(
      async ({ headBookmark, existingPr, change }): Promise<PRPlan> => {
        const baseBranch =
          (
            await preferredProposedBookmarkHead(
              change,
              bookmarksAndPRs,
              excludeMerged,
            )
          ).head ?? trunk;

        if (!existingPr) {
          return { action: "create", headBookmark, baseBranch, change };
        }
        if (existingPr.baseRefName === baseBranch) {
          return {
            action: "noop",
            headBookmark,
            baseBranch,
            existingPr,
            change,
          };
        }
        return {
          action: "update",
          headBookmark,
          baseBranch,
          existingPr,
          change,
        };
      },
    ),
  );
  return plans;
}

// The current base-update path uses `gh pr edit`, whose GraphQL mutation
// rejects pull requests that belong to a native GitHub stack. Detect those
// updates while the run is still read-only so an earlier PR creation or push
// cannot succeed before the base update fails.
async function nativeStackBaseUpdateBlockers(
  plans: PRPlan[],
  nameWithOwner: string,
): Promise<NativeStackBaseUpdateBlocker[]> {
  const updates = plans.filter(
    (plan): plan is PRPlanUpdate => plan.action === "update",
  );

  return (
    await Promise.all(
      updates.map(async (plan) => {
        const stacks = await execToSchema(
          PullRequestStackListSchema,
          `gh api ${shellQuote(
            `repos/${nameWithOwner}/stacks?pull_request=${plan.existingPr.number}`,
          )} -H ${shellQuote("X-GitHub-Api-Version: 2026-03-10")}`,
        );
        const stack = stacks[0];
        if (stack === undefined) return undefined;

        const position = stack.pull_requests.findIndex(
          (pr) => pr.number === plan.existingPr.number,
        );
        if (position === -1) {
          throw new Error(
            `GitHub returned stack #${stack.number} without requested PR #${plan.existingPr.number}`,
          );
        }

        return {
          plan,
          stack: {
            number: stack.number,
            position: position + 1,
            size: stack.pull_requests.length,
          },
        };
      }),
    )
  ).filter((blocker) => blocker !== undefined);
}

function plansToString(plans: PRPlan[]): string {
  type GroupedPlans = {
    create: PRPlanCreate[];
    update: PRPlanUpdate[];
    noop: PRPlanNoop[];
  };
  const groupedPlans: GroupedPlans = { create: [], update: [], noop: [] };
  plans.forEach((plan) => {
    switch (plan.action) {
      case "create":
        groupedPlans.create.push(plan);
        break;
      case "update":
        groupedPlans.update.push(plan);
        break;
      case "noop":
        groupedPlans.noop.push(plan);
        break;
    }
  });
  let result = "";

  if (!groupedPlans.create.length && !groupedPlans.update.length)
    return `all PRs already up-to-date.`;

  if (groupedPlans.create.length) {
    result += `create these PRs:\n`;
    result += groupedPlans.create
      .map((plan) => `${plan.headBookmark} -> ${plan.baseBranch}`)
      .join("\n");
    result += "\n";
  }

  if (groupedPlans.update.length) {
    result += `update these PR base branches:\n`;
    result += groupedPlans.update
      .map(
        (plan) =>
          `${plan.existingPr.number} ${plan.baseBranch} (from ${plan.existingPr?.baseRefName})`,
      )
      .join("\n");
    result += "\n";
  }

  if (groupedPlans.noop.length) {
    result += `PRs already up-to-date:\n`;
    result += groupedPlans.noop
      .map((plan) => `${plan.headBookmark} (base: ${plan.baseBranch})`)
      .join("\n");
    result += "\n";
  }
  return result;
}

function prPlanLabel(plan: PRPlan): string {
  return plan.existingPr
    ? `#${plan.existingPr.number} ${plan.existingPr.title}`
    : plan.headBookmark;
}

function mergedPrsToString(merged: MergedAncestorPr[]): string {
  if (merged.length === 0) return "";

  return `these PRs have merged:\n${merged
    .map((pr) => `#${pr.prNumber} ${pr.title}`)
    .join("\n")}\n`;
}

function rebasePlansToString(
  plans: PRPlan[],
  rebasedChanges: string[],
): string {
  const rebased = new Set(rebasedChanges);
  const plansByHead = new Map(plans.map((plan) => [plan.headBookmark, plan]));
  const affected = plans.filter((plan) => rebased.has(plan.change));

  if (affected.length === 0) return "";

  return `rebase these PRs:\n${affected
    .map((plan) => {
      const base = plansByHead.get(plan.baseBranch);
      return `${prPlanLabel(plan)} -> ${base ? prPlanLabel(base) : plan.baseBranch}`;
    })
    .join("\n")}\n`;
}

function pushPlansToString(push: PushPlan, plans: PRPlan[]): string {
  if (push.moves.length === 0) return push.raw;

  const plansByHead = new Map(plans.map((plan) => [plan.headBookmark, plan]));
  const lines = push.moves.map((move) => {
    const plan = plansByHead.get(move.bookmark);
    const label = plan ? prPlanLabel(plan) : move.bookmark;

    switch (move.kind) {
      case "new":
        return `${label}: create`;
      case "forward":
        return `${label}: move forward`;
      case "sideways":
        return `${label}: move sideways`;
      case "backward":
        return `${label}: move backward`;
      case "delete":
        return `${label}: delete`;
      case "unknown":
        return move.raw.trim();
    }
  });

  return `push these branches:\n${lines.join("\n")}`;
}

// Stack entries in `changes` order (oldest first). Plans for changes with an
// existing PR carry its number; planned-but-uncreated PRs have none.
function stackEntriesForPlans(
  plans: PRPlan[],
  changes: string[],
): StackEntry[] {
  const plansByChange = new Map(plans.map((plan) => [plan.change, plan]));
  return changes.flatMap((change) => {
    const plan = plansByChange.get(change);
    if (plan === undefined) {
      return [];
    }
    return [
      {
        change,
        headBookmark: plan.headBookmark,
        baseBranch: plan.baseBranch,
        prNumber: plan.existingPr?.number,
      },
    ];
  });
}

// `gh pr create --fill` derives the title/body from local git commits, which
// don't exist in a non-colocated workspace (jj only auto-exports bookmarks to
// git refs in colocated checkouts). Build them from the jj description instead.
async function prTitleAndBody(
  change: string,
  fallbackTitle: string,
): Promise<{ title: string; body: string }> {
  const item = await execToSchema(
    JJLogItemJsonSchema,
    jjCommand(`log -r ${shellQuote(change)} --no-graph -T 'json(self)'`),
  );
  const [summary = "", ...rest] = item.description.split(/\r?\n/);
  return {
    title: summary.trim() || fallbackTitle,
    body: unwrapHardWrappedText(rest.join("\n")),
  };
}

// Lines that start a new markdown block rather than continuing a wrapped
// prose line: list items, headings, blockquotes, code fences.
const MARKDOWN_BLOCK_START = /^\s*([-*+]\s|\d+[.)]\s|#{1,6}\s|>|```|~~~)/;
const CODE_FENCE = /^\s*(```|~~~)/;

// jj/git commit messages are conventionally hard-wrapped at ~80 chars. Join
// wrapped lines back into paragraphs so the PR body renders as intended
// markdown. Blank lines stay as paragraph breaks, lines that look like list
// items/headings/etc. start a new line instead of being joined into the
// previous one, and fenced code blocks are passed through verbatim.
export function unwrapHardWrappedText(text: string): string {
  const lines = text.trim().split(/\r?\n/);
  const out: string[] = [];
  let inCodeFence = false;
  if (lines.some((line) => line.length > 80)) return text;

  for (const line of lines) {
    if (inCodeFence) {
      out.push(line);
      if (CODE_FENCE.test(line)) inCodeFence = false;
      continue;
    }
    if (CODE_FENCE.test(line)) {
      inCodeFence = true;
      out.push(line);
      continue;
    }
    const trimmed = line.trim();
    const prev = out.at(-1);
    if (
      trimmed !== "" &&
      prev !== undefined &&
      prev !== "" &&
      !MARKDOWN_BLOCK_START.test(line)
    ) {
      out[out.length - 1] = `${prev} ${trimmed}`;
    } else {
      out.push(trimmed);
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

async function alignPRs(spinner: Ora, plans: PRPlan[]) {
  const prsByChange = new Map<string, { number: number; body: string }>();

  for (const plan of plans) {
    if (plan.action === "noop") {
      prsByChange.set(plan.change, {
        number: plan.existingPr.number,
        body: plan.existingPr.body ?? "",
      });
      continue;
    }

    const { action, headBookmark, baseBranch, existingPr, change } = plan;

    if (action === "update") {
      spinner.text = `updating base branch for ${headBookmark}...`;
      await exec(`gh pr edit ${existingPr.number} --base ${baseBranch}`);

      prsByChange.set(change, {
        number: existingPr.number,
        body: existingPr.body ?? "",
      });

      continue;
    }

    if (action === "create") {
      spinner.text = `creating new PR for ${headBookmark}...`;
      const { title, body } = await prTitleAndBody(change, headBookmark);
      await execWithStdin(
        `gh pr create --head ${headBookmark} --base ${baseBranch} --draft --title ${shellQuote(title)} --body-file -`,
        body,
      );

      const createdPrs = await execToSchema(
        PullRequestListSchema,
        `gh pr list --head ${headBookmark} --json number,title,baseRefName,body`,
      );
      if (!createdPrs[0]) {
        throw new Error(`Unable to find PR created for ${headBookmark}`);
      }

      const createdPr = cachePr(createdPrs[0], headBookmark);
      prsByChange.set(change, {
        number: createdPr.number,
        body: createdPr.body ?? "",
      });
    }
  }
  return prsByChange;
}

// Assembles the merged-PR tail for the stack section: PRs detected as merged
// this run, then entries displaced from the live stack and confirmed merged
// via one `gh pr view` each (covers a stack the user already rebased by
// hand), then entries already carried below the trunk line, which need no
// lookup -- once below the line, always carried.
async function mergedTailFor(
  detection: MergedAncestorDetection,
  liveStackNumbers: Set<number>,
  bodies: string[],
): Promise<number[]> {
  const parsed = bodies.flatMap((body) => parsePrStackSection(body) ?? []);
  const carried = parsed.flatMap((section) => section.below);
  const detected = detection.merged.map((m) => m.prNumber);
  const displaced = unique(parsed.flatMap((section) => section.above)).filter(
    (number) =>
      !liveStackNumbers.has(number) &&
      !detected.includes(number) &&
      !carried.includes(number),
  );

  const displacedMerged: number[] = [];
  for (const number of displaced) {
    const state = await execToSchema(
      PrStateSchema,
      `gh pr view ${String(number)} --json number,state`,
    ).catch(() => undefined);
    if (state?.state === "MERGED") displacedMerged.push(number);
  }

  return unique([...detected, ...displacedMerged, ...carried]);
}

async function changesRewrittenByOperation(
  changes: string[],
  operation?: string,
): Promise<string[]> {
  if (operation === undefined || changes.length === 0) return [];

  const revset = changes.join(" | ");
  const template = `'change_id ++ "\\t" ++ commit_id ++ "\\n"'`;
  const commitIds = async (atOperation: string = "") =>
    new Map(
      (
        await jjStdoutLines(
          `${atOperation}log --no-graph -r ${shellQuote(revset)} -T ${template}`,
        )
      ).map((line) => {
        const [change, commit] = line.split("\t");
        return [change!, commit!] as const;
      }),
    );

  const [before, after] = await Promise.all([
    commitIds(),
    commitIds(`--at-op ${shellQuote(operation)} `),
  ]);
  return changes.filter(
    (change) =>
      before.get(change) !== undefined &&
      after.get(change) !== undefined &&
      before.get(change) !== after.get(change),
  );
}

// Builds the rebased repository state without making it visible. Each rebase
// starts from the operation produced by the previous one, preserving the
// sequential behavior executePlan used to have for multiple stranded stacks.
async function stageRebases(
  rebases: MergedAncestorPr[],
): Promise<string | undefined> {
  let operation: string | undefined;

  for (const source of rebases) {
    const atOperation = operation
      ? `--at-op ${shellQuote(operation)} `
      : "";
    const sourceRevset = `${source.headRefOid}+ & mutable()`;
    const result = await jj(
      `${atOperation}rebase -s ${shellQuote(sourceRevset)} ` +
        "-d 'trunk()' --no-integrate-operation",
    );
    const nextOperation = parseUnintegratedOperationId(result.stderr);
    if (nextOperation !== undefined) {
      operation = nextOperation;
      continue;
    }
    if (!result.stderr.includes("No revisions to rebase.")) {
      throw new Error(
        `jj rebase did not report its unintegrated operation id:\n${result.stderr.trim()}`,
      );
    }
  }

  return operation;
}

// Everything a run would make visible locally or change remotely, gathered so
// it can be rendered and confirmed as a whole.
interface ExecutionPlan {
  revset: string;
  pushPreview: PushPlan | null; // from planPush
  mergedPrs: MergedAncestorPr[]; // merged ancestors removed from the live stack
  rebases: MergedAncestorPr[]; // stranded stacks to rebase onto trunk first
  rebaseOperation?: string; // exact staged result to integrate after confirmation
  rebasedChanges: string[]; // changes rewritten by the staged operation
  mergedTail: number[]; // merged ancestor PRs kept below the trunk line
  newBookmarks: PlannedBookmark[]; // named but NOT yet pushed
  untrackedHeads: string[]; // pre-existing local head bookmarks tracking no remote
  prPlans: PRPlan[];
  nativeStackBaseUpdateBlockers: NativeStackBaseUpdateBlocker[];
  changes: string[]; // oldest-first change ids
  trunk: string;
  nameWithOwner: string;
}

async function executePlan(spinner: Ora, plan: ExecutionPlan): Promise<void> {
  spinner.start();

  if (plan.rebaseOperation !== undefined) {
    spinner.text = "applying rebased changes...";
    await jj(`op integrate ${shellQuote(plan.rebaseOperation)}`);
    // Integrating exposes the new @ but does not update its workspace checkout.
    await jj("workspace update-stale");
  }
  if (plan.rebases.length > 0) {
    const conflicted = await jjStdoutLines(
      `log --no-graph -r ${shellQuote(`(${plan.revset}) & conflicts()`)} -T 'change_id.short() ++ "\n"'`,
    );
    if (conflicted.length > 0) {
      spinner.stop();
      console.error(
        `rebase produced conflicts in: ${conflicted.join(", ")}\n` +
        "resolve them and re-run jj pr; nothing was pushed.",
      );
      process.exit(1);
    }
  }

  // Keep the rebase fallback until planPush distinguishes a harmless refusal
  // to create an untracked remote bookmark from a rewritten commit that jj
  // refuses to push. Both currently end in "Nothing changed." and map to null.
  if (plan.pushPreview !== null || plan.rebases.length > 0) {
    spinner.text = "pushing...";
    const pushOutput = await jj(`git push -r '${plan.revset}'`).then(
      combineStdoutAndStderr,
    );
    // After a rebase the bookmarks always moved, so a "Nothing changed."
    // push means jj refused to push them (e.g. "Won't push bookmark ...:
    // commit has no author and/or committer set") -- jj reports that as a
    // warning with exit 0, so surface it or the run silently claims success.
    if (
      plan.rebases.length > 0 &&
      pushOutput.trim().endsWith("Nothing changed.")
    ) {
      spinner.stop();
      console.error(
        `rebase succeeded but the push moved nothing:\n${pushOutput.trim()}\n` +
        "the remote still has the pre-rebase commits; nothing else was updated.",
      );
      process.exit(1);
    }
  }

  await Promise.all([
    ...plan.newBookmarks.map(async ({ headBookmark, change }) => {
      spinner.text = `pushing ${headBookmark}...`;
      await jj(`git push --named ${headBookmark}=${change}`);
    }),
    ...plan.untrackedHeads.map(async (name) => {
      spinner.text = `pushing ${name}...`;
      await jj(`git push --bookmark ${shellQuote(name)}`);
    }),
  ]);

  const prInfo = await alignPRs(spinner, plan.prPlans);

  const stackMarkdown = renderStackMarkdown(
    stackEntriesForPlans(plan.prPlans, plan.changes).map((entry) => ({
      ...entry,
      prNumber: prInfo.get(entry.change)?.number,
    })),
    plan.trunk,
    plan.nameWithOwner,
    plan.mergedTail,
  );

  spinner.text = "updating descriptions...";

  const results = await Promise.allSettled(
    plan.changes.map(async (change) => {
      const number = prInfo.get(change)?.number;
      if (number === undefined) {
        return;
      }

      const current = await prForNumber(number);
      const currentBody = current.body ?? "";
      const newBody = `${bodyWithoutPrStack(currentBody)}${stackMarkdown}`;

      if (newBody === currentBody) return;
      spinner.text = `updating description for PR #${number}...`;
      await execWithStdin(`gh pr edit ${number} --body-file -`, newBody);
      current.body = newBody;
      cachePr(current);
    }),
  );

  spinner.stop();

  results.forEach((result, index) => {
    if (result.status !== "rejected") return;
    const change = plan.changes[index];
    const number =
      change === undefined ? undefined : prInfo.get(change)?.number;
    const message =
      result.reason instanceof Error
        ? result.reason.message
        : String(result.reason);
    console.error(`failed to update description for PR #${number}: ${message}`);
    process.exitCode = 1;
  });

  console.log(stackMarkdown);
}

async function doFetch(spinner: Ora) {
  spinner.start();
  spinner.text = "fetching...";
  await exec(`jj git fetch`);
  spinner.stop();
}

// Expands the user-supplied -r value into a revset covering every revision it
// resolves to. constructRevset collapses a compound revset like "a|b" to its
// heads, which silently drops explicitly selected revisions; resolving to
// concrete change ids first and expanding each one preserves them all.
async function constructRevsetForRevision(revision: string): Promise<string> {
  const revisions = await jjStdoutLines(
    `log --no-graph --reversed -r ${shellQuote(revision)} -T 'change_id ++ "\n"'`,
  );

  if (revisions.length === 0) {
    return "";
  }

  return revisions.map(constructRevset).join(" | ");
}

export async function main(spinner: Ora, args: CliArgs) {
  const trunk = await ensureTrunk();

  await doFetch(spinner);

  const userRevset = await constructRevsetForRevision(args.revision);
  if (!userRevset) {
    spinner.text = "nothing to do.";
    spinner.stopAndPersist();
    process.exit(0);
  }

  const repo = await execToSchema(
    RepoSchema,
    `gh repo view --json nameWithOwner`,
  );

  // Read-only: probes the stack's base commits against GitHub to find PRs
  // that merged underneath it (see lib/merged-prs.ts).
  spinner.start();
  spinner.text = "checking for merged ancestor PRs...";
  const detection = await detectMergedAncestors(userRevset, repo.nameWithOwner);

  // Plan everything as if the rebase already ran: merged heads and their
  // ancestry drop out of the working revset (their content landed in trunk),
  // so bookmark and base planning match the post-rebase graph. The exact
  // rebase is staged below and only integrated after the confirm prompt.
  const excludeMerged =
    detection.rebaseSources.length > 0
      ? ` & ~::(${detection.rebaseSources.map((m) => m.headRefOid).join(" | ")})`
      : "";
  const revset =
    excludeMerged === "" ? userRevset : `(${userRevset})${excludeMerged}`;

  await handleFix(spinner, revset, args.dryRun);

  // Compute the exact rebase now, but leave it outside the visible operation
  // log until the user confirms the complete plan. Planning still uses the
  // current graph for now; the push preview opts into the staged operation.
  spinner.start();
  spinner.text = "planning rebases...";
  const rebaseOperation = await stageRebases(detection.rebaseSources);

  // Gather: read-only. Nothing below may touch the repo, the remote, or
  // GitHub until the whole plan has been rendered and confirmed.
  spinner.start();
  spinner.text = "planning push...";
  const pushPreview = await planPush(revset, rebaseOperation);

  spinner.text = "gathering changes...";
  const changes = await jjStdoutLines(
    `log --no-graph --reversed -r '(${revset}) & mutable()' -T 'change_id ++ "\n"'`,
  );

  if (!changes.length) {
    spinner.text = "nothing to do.";
    spinner.stopAndPersist();
    process.exit(0);
  }

  const rebasedChanges = await changesRewrittenByOperation(
    changes,
    rebaseOperation,
  );

  const bookmarksAndPRs = await resolveBookmarks(changes);
  const newBookmarks = bookmarksAndPRs.filter(
    (bookmark) => bookmark.kind === "planned",
  );

  spinner.text = "planning pr changes...";
  const prPlans = await createPrPlans(bookmarksAndPRs, trunk, excludeMerged);

  // this should never happen.
  if (prPlans.length === 0) {
    throw new Error("no plans to execute");
  }

  const baseUpdateBlockers = await nativeStackBaseUpdateBlockers(
    prPlans,
    repo.nameWithOwner,
  );

  const newBookmarkNames = new Set(newBookmarks.map((b) => b.headBookmark));
  const untrackedHeads = await untrackedLocalBookmarks(
    revset,
    unique(prPlans.map((prPlan) => prPlan.headBookmark)).filter(
      (name) => !newBookmarkNames.has(name),
    ),
  );

  const existingPrBodies = prPlans.flatMap((prPlan) =>
    prPlan.existingPr?.body ? [prPlan.existingPr.body] : [],
  );
  const mergedTail = await mergedTailFor(
    detection,
    new Set(
      prPlans.flatMap((prPlan) =>
        prPlan.existingPr ? [prPlan.existingPr.number] : [],
      ),
    ),
    existingPrBodies,
  );

  const plan: ExecutionPlan = {
    revset,
    pushPreview,
    mergedPrs: detection.merged,
    rebases: detection.rebaseSources,
    rebaseOperation,
    rebasedChanges,
    mergedTail,
    newBookmarks,
    untrackedHeads,
    prPlans,
    nativeStackBaseUpdateBlockers: baseUpdateBlockers,
    changes,
    trunk,
    nameWithOwner: repo.nameWithOwner,
  };

  // Render: one summary of everything the run would do.
  spinner.stop();
  const mergedSummary = mergedPrsToString(plan.mergedPrs);
  if (mergedSummary) console.log(mergedSummary);
  const rebaseSummary = rebasePlansToString(
    plan.prPlans,
    plan.rebasedChanges,
  );
  if (rebaseSummary) console.log(rebaseSummary);
  if (plan.pushPreview !== null) {
    console.log(pushPlansToString(plan.pushPreview, plan.prPlans));
  }
  if (plan.newBookmarks.length > 0) {
    console.log(
      `New bookmarks:\n${plan.newBookmarks.map((b) => b.headBookmark).join("\n")}`,
    );
  }
  if (plan.untrackedHeads.length > 0) {
    console.log(
      `Local bookmarks not on the remote yet:\n${plan.untrackedHeads.join("\n")}`,
    );
  }
  console.log(plansToString(plan.prPlans));

  if (plan.nativeStackBaseUpdateBlockers.length > 0) {
    console.error(
      "cannot apply this plan because jj-pr's current base-update path does not support pull requests in native GitHub stacks:",
    );
    for (const { plan: blocked, stack } of plan.nativeStackBaseUpdateBlockers) {
      console.error(
        `  PR #${blocked.existingPr.number}: ${blocked.existingPr.baseRefName} -> ${blocked.baseBranch}; ` +
          `stack #${stack.number}, position ${stack.position} of ${stack.size}`,
      );
    }
    console.error(
      "jj-pr cannot yet change base branches for pull requests in a native GitHub stack; no changes were applied.",
    );
    process.exit(1);
  }

  if (args.dryRun) {
    const stackMarkdown = renderStackMarkdown(
      stackEntriesForPlans(plan.prPlans, plan.changes),
      plan.trunk,
      plan.nameWithOwner,
      plan.mergedTail,
    );
    console.log(stackMarkdown);
    for (const prPlan of plan.prPlans) {
      if (prPlan.existingPr === undefined) continue;
      const currentBody = prPlan.existingPr.body ?? "";
      const newBody = `${bodyWithoutPrStack(currentBody)}${stackMarkdown}`;
      if (newBody !== currentBody) {
        console.log(
          `would update description for PR #${prPlan.existingPr.number}`,
        );
      }
    }
    return;
  }

  // Confirm: one prompt covering the rebases, pushes, PR creations, and
  // retargets. Description upkeep alone (everything already up-to-date)
  // needs none.
  const onlyDescriptionUpkeep =
    plan.pushPreview === null &&
    plan.rebases.length === 0 &&
    plan.newBookmarks.length === 0 &&
    plan.untrackedHeads.length === 0 &&
    plan.prPlans.every((prPlan) => prPlan.action === "noop");
  if (!onlyDescriptionUpkeep) {
    const confirmed = args.yes || await confirm("apply these changes? (⏎ / n)");
    if (!confirmed) {
      console.log("Aborted.");
      process.exit(1);
    }
  }

  await executePlan(spinner, plan);
}

if (import.meta.main) {
  const rawArgs = process.argv.slice(2);
  if (rawArgs[0] === "completion") {
    const shell = rawArgs[1];
    if (!shell || !isShell(shell)) {
      console.error(`Usage: jj-pr completion <${SHELLS.join("|")}>`);
      process.exit(1);
    }
    console.log(completionScript(shell));
    process.exit(0);
  }

  const spinner = ora("").start();
  try {
    const args = parseCli(rawArgs);

    if (args.version) {
      spinner.stop();
      console.log(pkg.version);
      process.exit(0);
    }

    if (args.help) {
      spinner.stop();
      console.log(help());
      process.exit(0);
    }

    if (args.dryRun) {
      spinner.stop();
      console.log("dry run starting...");
      spinner.start();
    }

    await main(spinner, args);
  } finally {
    spinner.stop();
  }
}
