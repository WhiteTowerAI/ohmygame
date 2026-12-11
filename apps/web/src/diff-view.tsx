// A file's change line by line, as OhMyGame's shared diff view: a turn's changes in the chat and the code panel's
// Git changes show it the same way.
import { Fragment } from "react";

export interface DiffLine {
  kind: "same" | "added" | "removed";
  text: string;
  before?: number;
  after?: number;
}

/** One file's change as the engine gives it (`omg chat diff`, `omg file diff`): lines for text, sizes otherwise. */
export interface FileDiff {
  path: string;
  change?: "added" | "modified" | "removed" | "renamed";
  from?: string;
  added: number;
  removed: number;
  hunks?: DiffLine[][];
  binary?: true;
  large?: true;
  clipped?: true;
  unsupported?: true;
  bytes: { before?: number; after?: number };
}

const SIGNS = { same: " ", added: "+", removed: "-" } as const;

export function DiffHunks({ hunks }: { hunks: DiffLine[][] }) {
  const lines = hunks.flat();
  const hasBefore = lines.some((line) => line.before !== undefined);
  const hasAfter = lines.some((line) => line.after !== undefined);
  const single = !(hasBefore && hasAfter);
  return (
    <div className="turn-change-diff">
      {hunks.map((hunk, index) => (
        <Fragment key={index}>
          {index > 0 ? <hr className="turn-change-gap" /> : null}
          {hunk.map((line, row) => (
            <div key={row} className={`turn-change-line${single ? " turn-change-line-single" : ""} turn-change-line-${line.kind}`}>
              {!single || hasBefore ? <span className="turn-change-line-number">{line.before}</span> : null}
              {!single || hasAfter ? <span className="turn-change-line-number">{line.after}</span> : null}
              <span className="turn-change-line-sign">{SIGNS[line.kind]}</span>
              <span className="turn-change-line-text">{line.text}</span>
            </div>
          ))}
        </Fragment>
      ))}
    </div>
  );
}

/** Lines (or sizes for binary/large files) added and removed; either side can be omitted (e.g. +N on an added file). */
export function ChangeCounts({ added, removed }: { added?: number | string; removed?: number | string }) {
  return (
    <span className="change-counts">
      {added !== undefined ? <span className={`change-count-added${added === 0 ? " is-zero" : ""}`}>+{added}</span> : null}
      {removed !== undefined ? <span className={`change-count-removed${removed === 0 ? " is-zero" : ""}`}>−{removed}</span> : null}
    </span>
  );
}
