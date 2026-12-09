/**
 * this function returns both:
 * * bookmarks that are pushable
 * * the closest pushable commit to the provided commit
 *
 * thus, each returned change in the revset either has a bookmark assigned to it,
 * or needs a new bookmark created.
 *
 * `staleCommits` are commits held in `bookmark_heads_in_stack` only by stale
 * remote bookmarks (see STALE_BOOKMARK_COMMIT_TEMPLATE). They are removed
 * from the bookmark half only: a stale commit that is also the closest
 * pushable commit stays, and gets a bookmark of its own.
 */
export function constructRevset(
  maybeNewCommitToPush: string,
  staleCommits: string[] = [],
): string {
  const bookmarkHeads =
    staleCommits.length === 0
      ? `bookmark_heads_in_stack(${maybeNewCommitToPush})`
      : `(bookmark_heads_in_stack(${maybeNewCommitToPush}) ~ (${staleCommits.join(" | ")}))`;
  return `${bookmarkHeads} | closest_pushable(${maybeNewCommitToPush})`;
}

// Template predicate: is this remote bookmark one jj-pr's push leaves in
// place? `jj git push -r` moves each tracked bookmark to its local position
// and never pushes deletions, so after the push a remote bookmark is where
// GitHub sees the branch only when no local bookmark tracks it: it is
// untracked (someone else's branch), or its local bookmark was deleted and
// the deletion not pushed. A tracked remote bookmark whose local bookmark
// exists is stale; the local position supersedes it.
export const REMOTE_BOOKMARK_SURVIVES_PUSH = "!b.tracking_present()";

// Prints the commit id of each commit whose bookmarks are all stale remote
// bookmarks: no local bookmark, and every remote bookmark is superseded by a
// local one elsewhere (e.g. `jj tug` moved it forward, not yet pushed).
// `bookmark_heads_in_stack` matches `remote_bookmarks()`, so without this
// such a commit becomes a second stack entry for the same branch. No revset
// can express "remote bookmark whose local bookmark is present", hence a
// template over the (small) stack instead of listing every bookmark.
export const STALE_BOOKMARK_COMMIT_TEMPLATE = `if(!local_bookmarks && !remote_bookmarks.filter(|b| ${REMOTE_BOOKMARK_SURVIVES_PUSH}), commit_id ++ "\\n")`;

export const DEFAULT_LOG_REVSET =
  "present(@) | ancestors(immutable_heads().., 2) | trunk()";
