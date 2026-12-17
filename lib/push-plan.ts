interface PushMoveBase {
  bookmark: string;
  raw: string;
}

export type PushMove = PushMoveBase &
  (
    | { kind: "new"; to: string } // jj says "add to <sha>"
    | { kind: "forward" | "sideways" | "backward"; from: string; to: string }
    | { kind: "delete"; from: string }
    | { kind: "unknown" }
  );

export type PushMoveKind = PushMove["kind"];

//   bookmark: foo [add to 7059ff5e606e]
//   bookmark: foo [move forward from 7059ff5e606e to f0d06d4a6bea]
//   bookmark: foo [move sideways from 7059ff5e606e to 8eda643fe5f7]
//   bookmark: foo [move backward from 8eda643fe5f7 to b78c7fbedec5]
//   bookmark: foo [delete from 8eda643fe5f7]
const BOOKMARK_LINE = /^\s*bookmark:\s*(\S+)\s*\[(.+)\]\s*$/;
const ADD = /^add to (\S+)$/;
const MOVE = /^move (forward|sideways|backward) from (\S+) to (\S+)$/;
const DELETE = /^delete from (\S+)$/;

/**
 * Parses each indented `bookmark: <name> [<verb> ...]` line into a PushMove.
 *
 * Unrecognized lines are returned as `kind: "unknown"`.
 */
export function parsePushPreview(output: string): PushMove[] {
  const moves: PushMove[] = [];
  for (const line of output.split("\n")) {
    const match = line.match(BOOKMARK_LINE);
    if (!match) continue;
    const [, bookmark, verb] = match;
    moves.push(parseVerb(bookmark!, verb!, line));
  }
  return moves;
}

function parseVerb(bookmark: string, verb: string, raw: string): PushMove {
  const add = verb.match(ADD);
  if (add) return { bookmark, kind: "new", to: add[1]!, raw };

  const move = verb.match(MOVE);
  if (move) {
    const kind = move[1] as "forward" | "sideways" | "backward";
    return { bookmark, kind, from: move[2]!, to: move[3]!, raw };
  }

  const del = verb.match(DELETE);
  if (del) return { bookmark, kind: "delete", from: del[1]!, raw };

  return { bookmark, kind: "unknown", raw };
}

export interface PushPlan {
  raw: string;
  moves: PushMove[];
}

/**
 * @param output the output of `jj push --dry-run`
 */
export function parseDryRunPush(output: string): PushPlan | null {
  const raw = output
    .split("\n")
    .filter((line) => line.trim() !== "Dry-run requested, not pushing.")
    .join("\n")
    .trim();
  if (raw === "" || raw.endsWith("Nothing changed.")) return null;
  return { raw, moves: parsePushPreview(raw) };
}
