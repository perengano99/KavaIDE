import { useCallback, useEffect, useState } from "react";
import { Icon } from "../icons/Icon";
import { Tooltip } from "./Tooltip";
import {
  gitCommit,
  gitDiff,
  GitDiffResult,
  GitFileEntry,
  gitPush,
  gitStage,
  gitStatus,
  GitStatus,
  gitUnstage,
} from "../api/tauri";

interface GitPanelProps {
  workspaceKey: string;
  onOpenFile: (path: string, line?: number) => void;
}

function stateBadge(state: GitFileEntry["state"]): string {
  if (state === "Added")
    return "A";
  if (state === "Deleted")
    return "D";
  if (state === "Renamed")
    return "R";
  if (state === "Untracked")
    return "U";
  return "M";
}

export function GitPanel({ workspaceKey, onOpenFile }: GitPanelProps) {
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [diff, setDiff] = useState<GitDiffResult | null>(null);
  const [commitMsg, setCommitMsg] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const s = await gitStatus();
    setStatus(s);
  }, []);

  useEffect(() => {
    refresh().catch(() => {});
  }, [workspaceKey, refresh]);

  const handleSelectEntry = async (entry: GitFileEntry) => {
    try {
      const d = await gitDiff(entry.path, entry.staged);
      setDiff(d);
    } catch (e) {
      setNotice(String(e));
    }
  };

  const handleStage = async (path: string) => {
    await gitStage([path]);
    await refresh();
  };

  const handleUnstage = async (path: string) => {
    await gitUnstage([path]);
    await refresh();
  };

  const handleCommit = async () => {
    if (!commitMsg.trim())
      return;
    try {
      const out = await gitCommit(commitMsg);
      setCommitMsg("");
      setDiff(null);
      setNotice(out || "Committed");
      await refresh();
    } catch (e) {
      setNotice(String(e));
    }
  };

  const handlePush = async () => {
    try {
      const out = await gitPush();
      setNotice(out || "Pushed");
      await refresh();
    } catch (e) {
      setNotice(String(e));
    }
  };

  if (!status || !status.is_repo)
    return (
      <div className="side-panel">
        <div className="side-section">
          <div className="side-header">
            <span>Git</span>
            <Tooltip content="Refrescar" side="left">
              <button
                type="button"
                className="kava-icon-btn sm"
                onClick={() => refresh()}
                aria-label="Refrescar"
              >
                <Icon name="action.refresh" size="sm" />
              </button>
            </Tooltip>
          </div>
          <div className="empty-hint">Not a Git repository.</div>
        </div>
      </div>
    );

  const staged = status.entries.filter((e) => e.staged);
  const unstaged = status.entries.filter((e) => !e.staged);

  return (
    <div className="side-panel git-panel">
      <div className="side-section">
        <div className="side-header">
          <span>
            {status.branch}
            {status.ahead > 0 ? ` ↑${status.ahead}` : ""}
            {status.behind > 0 ? ` ↓${status.behind}` : ""}
          </span>
          <div className="git-actions">
            <Tooltip content="Refrescar estado Git" side="bottom">
              <button
                type="button"
                className="kava-icon-btn sm"
                onClick={() => refresh()}
                aria-label="Refrescar"
              >
                <Icon name="action.refresh" size="sm" />
              </button>
            </Tooltip>
            <Tooltip content="Push a remoto" side="bottom">
              <button
                type="button"
                className="kava-icon-btn sm"
                onClick={handlePush}
                aria-label="Push"
              >
                <Icon name="git.push" size="sm" tone="accent" />
              </button>
            </Tooltip>
          </div>
        </div>

        <div className="git-commit-box">
          <input
            value={commitMsg}
            onChange={(e) => setCommitMsg(e.target.value)}
            placeholder="Commit message..."
          />
          <button
            disabled={staged.length === 0 || !commitMsg.trim()}
            onClick={handleCommit}
          >
            Commit
          </button>
        </div>

        {notice && (
          <div className="git-notice" onClick={() => setNotice(null)}>
            {notice}
          </div>
        )}
      </div>

      <div className="side-section">
        <div className="side-header">
          <span>Staged ({staged.length})</span>
        </div>
        {staged.map((e) => (
          <div key={`s-${e.path}`} className="git-file-row">
            <span className={`git-badge state-${e.state.toLowerCase()}`}>
              {stateBadge(e.state)}
            </span>
            <span className="git-path" onClick={() => handleSelectEntry(e)}>
              {e.path}
            </span>
            <Tooltip content="Abrir archivo" side="left">
              <button
                type="button"
                className="kava-icon-btn xs"
                onClick={() => onOpenFile(e.path)}
                aria-label="Abrir"
              >
                <Icon name="action.external-link" size="xs" />
              </button>
            </Tooltip>
            <Tooltip content="Unstage" side="left">
              <button
                type="button"
                className="kava-icon-btn xs"
                onClick={() => handleUnstage(e.path)}
                aria-label="Unstage"
              >
                <Icon name="git.unstage" size="xs" tone="warn" />
              </button>
            </Tooltip>
          </div>
        ))}
      </div>

      <div className="side-section">
        <div className="side-header">
          <span>Changes ({unstaged.length})</span>
          {unstaged.length > 0 && (
            <Tooltip content="Stage All" side="left">
              <button
                type="button"
                className="kava-icon-btn xs"
                onClick={() => gitStage(unstaged.map((u) => u.path)).then(refresh)}
                aria-label="Stage All"
              >
                <Icon name="git.stage" size="xs" tone="git-add" />
              </button>
            </Tooltip>
          )}
        </div>
        {unstaged.map((e) => (
          <div key={`u-${e.path}`} className="git-file-row">
            <span className={`git-badge state-${e.state.toLowerCase()}`}>
              {stateBadge(e.state)}
            </span>
            <span className="git-path" onClick={() => handleSelectEntry(e)}>
              {e.path}
            </span>
            <Tooltip content="Abrir archivo" side="left">
              <button
                type="button"
                className="kava-icon-btn xs"
                onClick={() => onOpenFile(e.path)}
                aria-label="Abrir"
              >
                <Icon name="action.external-link" size="xs" />
              </button>
            </Tooltip>
            <Tooltip content="Stage" side="left">
              <button
                type="button"
                className="kava-icon-btn xs"
                onClick={() => handleStage(e.path)}
                aria-label="Stage"
              >
                <Icon name="git.stage" size="xs" tone="git-add" />
              </button>
            </Tooltip>
          </div>
        ))}
      </div>

      {diff && (
        <div className="side-section git-diff-view">
          <div className="side-header">
            <span>
              Diff: {diff.path} ({diff.staged ? "staged" : "working"})
            </span>
            <Tooltip content="Cerrar diff" side="left">
              <button
                type="button"
                className="kava-icon-btn xs"
                onClick={() => setDiff(null)}
                aria-label="Cerrar diff"
              >
                <Icon name="action.close" size="xs" />
              </button>
            </Tooltip>
          </div>
          {diff.hunks.length === 0 && <div className="empty-hint">No diff lines.</div>}
          {diff.hunks.map((h, hIdx) => (
            <div key={hIdx} className="diff-hunk">
              <div className="diff-hunk-hdr">{h.header}</div>
              {h.lines.map((l, lIdx) => (
                <div key={lIdx} className={`diff-line diff-${l.kind.toLowerCase()}`}>
                  <span className="diff-ln">{l.old_line ?? ""}</span>
                  <span className="diff-ln">{l.new_line ?? ""}</span>
                  <span className="diff-code">
                    {l.kind === "Added" ? "+" : l.kind === "Removed" ? "-" : " "}
                    {l.content}
                  </span>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
