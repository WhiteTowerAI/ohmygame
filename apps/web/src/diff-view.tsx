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
  change?: "added" | "modified" | "removed";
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
  return (
    <div className="turn-change-diff">
      {hunks.map((hunk, index) => (
        <Fragment key={index}>
          {index > 0 ? <hr className="turn-change-gap" /> : null}
          {hunk.map((line, row) => (
            <div key={row} className={`turn-change-line turn-change-line-${line.kind}`}>
              <span className="turn-change-line-number">{line.before}</span>
              <span className="turn-change-line-number">{line.after}</span>
              <span className="turn-change-line-sign">{SIGNS[line.kind]}</span>
              <span className="turn-change-line-text">{line.text}</span>
            </div>
          ))}
        </Fragment>
      ))}
    </div>
  );
}

/** Lines added and removed, as OhMyGame's. */
export function ChangeCounts({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="change-counts">
      <span className={`change-count-added${added ? "" : " is-zero"}`}>+{added}</span>
      <span className={`change-count-removed${removed ? "" : " is-zero"}`}>−{removed}</span>
    </span>
  );
}
