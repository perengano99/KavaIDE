use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::anyhow;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FileGitState {
    Modified,
    Added,
    Deleted,
    Renamed,
    Untracked,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitFileEntry {
    pub path: PathBuf,
    pub staged: bool,
    pub state: FileGitState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitStatus {
    pub is_repo: bool,
    pub branch: String,
    pub ahead: u32,
    pub behind: u32,
    pub entries: Vec<GitFileEntry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DiffLineKind {
    Context,
    Added,
    Removed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffLine {
    pub kind: DiffLineKind,
    pub old_line: Option<u32>,
    pub new_line: Option<u32>,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffHunk {
    pub header: String,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitDiffResult {
    pub path: String,
    pub staged: bool,
    pub hunks: Vec<DiffHunk>,
}

pub fn git_status(root: &Path) -> GitStatus {
    let out = Command::new("git")
        .args(["status", "--porcelain=v1", "-b", "-uall"])
        .current_dir(root)
        .output();

    let Ok(output) = out else {
        return GitStatus {
            is_repo: false,
            branch: String::new(),
            ahead: 0,
            behind: 0,
            entries: Vec::new(),
        };
    };

    if !output.status.success() {
        return GitStatus {
            is_repo: false,
            branch: String::new(),
            ahead: 0,
            behind: 0,
            entries: Vec::new(),
        };
    }

    let raw = String::from_utf8_lossy(&output.stdout);
    parse_porcelain_v1(&raw)
}

pub fn parse_porcelain_v1(output: &str) -> GitStatus {
    let mut branch = String::from("HEAD");
    let mut ahead = 0u32;
    let mut behind = 0u32;
    let mut entries = Vec::new();

    for line in output.lines() {
        if let Some(rest) = line.strip_prefix("## ") {
            let (b, a, bh) = parse_branch_header(rest);
            branch = b;
            ahead = a;
            behind = bh;
            continue;
        }
        if line.len() < 4 {
            continue;
        }
        let mut chars = line.chars();
        let x = chars.next().unwrap_or(' ');
        let y = chars.next().unwrap_or(' ');
        let path_part = &line[3..];
        let clean_path = if let Some((_, new_p)) = path_part.split_once(" -> ") {
            new_p.trim_matches('"')
        } else {
            path_part.trim_matches('"')
        };

        if x == '?' && y == '?' {
            entries.push(GitFileEntry {
                path: PathBuf::from(clean_path),
                staged: false,
                state: FileGitState::Untracked,
            });
            continue;
        }

        if x != ' ' && x != '?' {
            entries.push(GitFileEntry {
                path: PathBuf::from(clean_path),
                staged: true,
                state: char_to_state(x),
            });
        }
        if y != ' ' && y != '?' {
            entries.push(GitFileEntry {
                path: PathBuf::from(clean_path),
                staged: false,
                state: char_to_state(y),
            });
        }
    }

    GitStatus {
        is_repo: true,
        branch,
        ahead,
        behind,
        entries,
    }
}

fn parse_branch_header(header: &str) -> (String, u32, u32) {
    let main_part = header.split("...").next().unwrap_or(header);
    let branch = main_part
        .split(" [")
        .next()
        .unwrap_or(main_part)
        .trim()
        .strip_prefix("No commits yet on ")
        .unwrap_or(main_part.split(" [").next().unwrap_or(main_part).trim())
        .to_string();

    let mut ahead = 0;
    let mut behind = 0;
    if let (Some(l), Some(r)) = (header.rfind('['), header.rfind(']')) {
        if r > l {
            for seg in header[l + 1..r].split(',') {
                let s = seg.trim();
                if let Some(n) = s.strip_prefix("ahead ") {
                    ahead = n.trim().parse().unwrap_or(0);
                } else if let Some(n) = s.strip_prefix("behind ") {
                    behind = n.trim().parse().unwrap_or(0);
                }
            }
        }
    }
    (branch, ahead, behind)
}

fn char_to_state(c: char) -> FileGitState {
    match c {
        'A' => FileGitState::Added,
        'D' => FileGitState::Deleted,
        'R' | 'C' => FileGitState::Renamed,
        _ => FileGitState::Modified,
    }
}

pub fn git_diff(root: &Path, rel_path: &str, staged: bool) -> anyhow::Result<GitDiffResult> {
    let mut args = vec!["diff", "--no-color", "--unified=3"];
    if staged {
        args.push("--cached");
    }
    args.push("--");
    args.push(rel_path);

    let out = Command::new("git").args(&args).current_dir(root).output()?;
    let raw = String::from_utf8_lossy(&out.stdout).into_owned();
    if raw.trim().is_empty() && !staged {
        let full = root.join(rel_path);
        if full.is_file() {
            let status = git_status(root);
            let is_untracked = status.entries.iter().any(|e| {
                !e.staged
                    && e.state == FileGitState::Untracked
                    && e.path.to_string_lossy().replace('\\', "/") == rel_path.replace('\\', "/")
            });
            if is_untracked {
                let content = std::fs::read_to_string(&full).unwrap_or_default();
                let lines: Vec<DiffLine> = content
                    .lines()
                    .enumerate()
                    .map(|(i, l)| DiffLine {
                        kind: DiffLineKind::Added,
                        old_line: None,
                        new_line: Some((i + 1) as u32),
                        content: l.to_string(),
                    })
                    .collect();
                let count = lines.len();
                return Ok(GitDiffResult {
                    path: rel_path.to_string(),
                    staged,
                    hunks: vec![DiffHunk {
                        header: format!("@@ -0,0 +1,{count} @@ (untracked)"),
                        lines,
                    }],
                });
            }
        }
    }

    Ok(parse_unified_diff(rel_path, staged, &raw))
}

pub fn parse_unified_diff(path: &str, staged: bool, raw: &str) -> GitDiffResult {
    let mut hunks = Vec::new();
    let mut current: Option<DiffHunk> = None;
    let mut old_ln = 0u32;
    let mut new_ln = 0u32;

    for line in raw.lines() {
        if line.starts_with("@@ ") {
            if let Some(h) = current.take() {
                hunks.push(h);
            }
            let (o, n) = parse_hunk_starts(line);
            old_ln = o;
            new_ln = n;
            current = Some(DiffHunk {
                header: line.to_string(),
                lines: Vec::new(),
            });
            continue;
        }
        let Some(ref mut hunk) = current else {
            continue;
        };
        if let Some(rest) = line.strip_prefix('+') {
            hunk.lines.push(DiffLine {
                kind: DiffLineKind::Added,
                old_line: None,
                new_line: Some(new_ln),
                content: rest.to_string(),
            });
            new_ln += 1;
        } else if let Some(rest) = line.strip_prefix('-') {
            hunk.lines.push(DiffLine {
                kind: DiffLineKind::Removed,
                old_line: Some(old_ln),
                new_line: None,
                content: rest.to_string(),
            });
            old_ln += 1;
        } else if let Some(rest) = line.strip_prefix(' ') {
            hunk.lines.push(DiffLine {
                kind: DiffLineKind::Context,
                old_line: Some(old_ln),
                new_line: Some(new_ln),
                content: rest.to_string(),
            });
            old_ln += 1;
            new_ln += 1;
        }
    }
    if let Some(h) = current {
        hunks.push(h);
    }

    GitDiffResult {
        path: path.to_string(),
        staged,
        hunks,
    }
}

fn parse_hunk_starts(header: &str) -> (u32, u32) {
    let inner = header
        .strip_prefix("@@ ")
        .and_then(|s| s.split(" @@").next())
        .unwrap_or("");
    let mut parts = inner.split_whitespace();
    let old_start = parts
        .next()
        .and_then(|p| p.strip_prefix('-'))
        .and_then(|p| p.split(',').next())
        .and_then(|n| n.parse::<u32>().ok())
        .unwrap_or(1);
    let new_start = parts
        .next()
        .and_then(|p| p.strip_prefix('+'))
        .and_then(|p| p.split(',').next())
        .and_then(|n| n.parse::<u32>().ok())
        .unwrap_or(1);
    (old_start, new_start)
}

pub fn git_stage(root: &Path, paths: &[String]) -> anyhow::Result<()> {
    if paths.is_empty() {
        return Ok(());
    }
    let out = Command::new("git")
        .arg("add")
        .arg("--")
        .args(paths)
        .current_dir(root)
        .output()?;
    if !out.status.success() {
        return Err(anyhow!(String::from_utf8_lossy(&out.stderr).trim().to_string()));
    }
    Ok(())
}

pub fn git_unstage(root: &Path, paths: &[String]) -> anyhow::Result<()> {
    if paths.is_empty() {
        return Ok(());
    }
    let out = Command::new("git")
        .args(["reset", "HEAD", "--"])
        .args(paths)
        .current_dir(root)
        .output()?;
    if out.status.success() {
        return Ok(());
    }
    // Initial commit (no HEAD yet) fallback
    let fallback = Command::new("git")
        .args(["rm", "--cached", "--"])
        .args(paths)
        .current_dir(root)
        .output()?;
    if !fallback.status.success() {
        return Err(anyhow!(
            String::from_utf8_lossy(&out.stderr).trim().to_string()
        ));
    }
    Ok(())
}

pub fn git_commit(root: &Path, message: &str) -> anyhow::Result<String> {
    let trimmed = message.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("Commit message cannot be empty"));
    }
    let out = Command::new("git")
        .args(["commit", "-m", trimmed])
        .current_dir(root)
        .output()?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        let std = String::from_utf8_lossy(&out.stdout);
        return Err(anyhow!("{}{}", err.trim(), std.trim()));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

pub fn git_push(
    root: &Path,
    remote: Option<&str>,
    branch: Option<&str>,
) -> anyhow::Result<String> {
    let mut cmd = Command::new("git");
    cmd.arg("push").current_dir(root);
    if let Some(r) = remote.filter(|s| !s.trim().is_empty()) {
        cmd.arg(r.trim());
        if let Some(b) = branch.filter(|s| !s.trim().is_empty()) {
            cmd.arg(b.trim());
        }
    }
    let out = cmd.output()?;
    if !out.status.success() {
        return Err(anyhow!(String::from_utf8_lossy(&out.stderr).trim().to_string()));
    }
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout).trim(),
        String::from_utf8_lossy(&out.stderr).trim()
    );
    Ok(combined.trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_porcelain_branch_and_mixed_states() {
        let raw = "\
## main...origin/main [ahead 2, behind 1]
MM src/Main.java
A  src/New.java
 D src/Old.java
R  src/A.java -> src/B.java
?? notes.txt
";
        let status = parse_porcelain_v1(raw);
        assert!(status.is_repo);
        assert_eq!(status.branch, "main");
        assert_eq!(status.ahead, 2);
        assert_eq!(status.behind, 1);
        assert_eq!(status.entries.len(), 6);
        assert!(status
            .entries
            .iter()
            .any(|e| e.staged && e.state == FileGitState::Modified && e.path == Path::new("src/Main.java")));
        assert!(status
            .entries
            .iter()
            .any(|e| !e.staged && e.state == FileGitState::Modified && e.path == Path::new("src/Main.java")));
        assert!(status
            .entries
            .iter()
            .any(|e| e.staged && e.state == FileGitState::Renamed && e.path == Path::new("src/B.java")));
        assert!(status
            .entries
            .iter()
            .any(|e| !e.staged && e.state == FileGitState::Untracked && e.path == Path::new("notes.txt")));
    }

    #[test]
    fn parses_unified_diff_hunks_and_line_numbers() {
        let raw = "\
diff --git a/App.java b/App.java
--- a/App.java
+++ b/App.java
@@ -10,3 +10,4 @@ class App {
     int a = 1;
-    int b = 2;
+    int b = 3;
+    int c = 4;
     return;
";
        let diff = parse_unified_diff("App.java", false, raw);
        assert_eq!(diff.hunks.len(), 1);
        let lines = &diff.hunks[0].lines;
        assert_eq!(lines.len(), 5);
        assert_eq!(lines[0].old_line, Some(10));
        assert_eq!(lines[0].new_line, Some(10));
        assert_eq!(lines[1].kind, DiffLineKind::Removed);
        assert_eq!(lines[1].old_line, Some(11));
        assert_eq!(lines[2].kind, DiffLineKind::Added);
        assert_eq!(lines[2].new_line, Some(11));
        assert_eq!(lines[3].new_line, Some(12));
        assert_eq!(lines[4].old_line, Some(12));
        assert_eq!(lines[4].new_line, Some(13));
    }
}
