use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use helix_core::{Rope, Transaction};
use serde::{Deserialize, Serialize};
use thiserror::Error;

pub type DocumentId = u64;
pub type PendingEditId = u64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EditAuthor {
    User,
    Agent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AgentEditMode {
    /// Apply external MCP edits directly to live Rope buffer and record inverse diff.
    Direct,
    /// Stage external MCP edits for inline review before committing to live Rope buffer.
    Review,
}

impl Default for AgentEditMode {
    fn default() -> Self {
        Self::Direct
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum EditorError {
    #[error("document {0} not found")]
    DocumentNotFound(DocumentId),
    #[error("version conflict on document {id}: expected {expected}, actual {actual}")]
    VersionConflict {
        id: DocumentId,
        expected: u64,
        actual: u64,
    },
    #[error("char range {start}..{end} out of bounds for length {len}")]
    RangeOutOfBounds {
        start: usize,
        end: usize,
        len: usize,
    },
    #[error("byte offset {byte} out of bounds for byte length {len_bytes}")]
    ByteOutOfBounds { byte: usize, len_bytes: usize },
    #[error("nothing to undo on document {0}")]
    NothingToUndo(DocumentId),
    #[error("nothing to redo on document {0}")]
    NothingToRedo(DocumentId),
    #[error("document {0} has no backing file path")]
    DocumentHasNoPath(DocumentId),
    #[error("document {0} is read-only")]
    ReadOnly(DocumentId),
    #[error("pending edit {0} not found")]
    PendingEditNotFound(PendingEditId),
    #[error("I/O error on {path}: {message}")]
    Io { path: PathBuf, message: String },
}

const MAX_HISTORY: usize = 300;
const COALESCE_WINDOW_MS: u64 = 600;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EditKind {
    Insert,
    Delete,
    Replace,
    Atomic,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UndoRedoOutcome {
    pub author: EditAuthor,
    pub version: u64,
    pub caret_char: usize,
    pub can_undo: bool,
    pub can_redo: bool,
    pub dirty: bool,
}

#[derive(Debug, Clone)]
pub struct DiffHistoryEntry {
    pub author: EditAuthor,
    pub version_before: u64,
    pub version_after: u64,
    pub timestamp_ms: u64,
    pub description: Option<String>,
    pub start_line: usize,
    pub end_line: usize,
    pub line_delta: isize,
    pub caret_before: usize,
    pub caret_after: usize,
    kind: EditKind,
    ended_with_space: bool,
    inverse: Vec<Transaction>,
    forward: Vec<Transaction>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EditHistoryItem {
    pub author: EditAuthor,
    pub version_before: u64,
    pub version_after: u64,
    pub timestamp_ms: u64,
    pub start_line: usize,
    pub end_line: usize,
    pub line_delta: isize,
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuthorLineMark {
    pub id: u64,
    pub author: EditAuthor,
    pub start_line: usize,
    pub end_line: usize,
    pub version: u64,
    pub timestamp_ms: u64,
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ViewportSlice {
    pub doc_id: DocumentId,
    pub version: u64,
    pub total_lines: usize,
    pub start_line: usize,
    pub lines: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DocumentSummary {
    pub id: DocumentId,
    pub path: Option<PathBuf>,
    pub version: u64,
    pub dirty: bool,
    pub total_lines: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingAgentEdit {
    pub id: PendingEditId,
    pub doc_id: DocumentId,
    pub expected_version: Option<u64>,
    pub start_char: usize,
    pub end_char: usize,
    pub replacement: String,
    pub original_snippet: String,
    pub description: Option<String>,
    pub timestamp_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum AgentEditOutcome {
    Applied { version: u64 },
    Staged { pending_id: PendingEditId },
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn normalize_path(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if raw.contains('!') {
        return path.to_path_buf();
    }
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn shift_marks(marks: &mut [AuthorLineMark], pivot_line: usize, delta: isize) {
    if delta == 0 {
        return;
    }
    for mark in marks {
        if mark.start_line > pivot_line {
            mark.start_line = (mark.start_line as isize + delta).max(0) as usize;
            mark.end_line = (mark.end_line as isize + delta).max(mark.start_line as isize) as usize;
        } else if mark.end_line >= pivot_line {
            mark.end_line = (mark.end_line as isize + delta).max(mark.start_line as isize) as usize;
        }
    }
}

#[derive(Debug)]
pub struct Document {
    id: DocumentId,
    path: Option<PathBuf>,
    rope: Rope,
    version: u64,
    saved_version: u64,
    read_only: bool,
    last_accessed_ms: u64,
    history: VecDeque<DiffHistoryEntry>,
    redo_stack: Vec<DiffHistoryEntry>,
    author_marks: Vec<AuthorLineMark>,
    next_mark_id: u64,
}

impl Document {
    pub fn new(id: DocumentId, path: Option<PathBuf>, content: &str) -> Self {
        Self {
            id,
            path,
            rope: Rope::from_str(content),
            version: 0,
            saved_version: 0,
            read_only: false,
            last_accessed_ms: now_ms(),
            history: VecDeque::new(),
            redo_stack: Vec::new(),
            author_marks: Vec::new(),
            next_mark_id: 1,
        }
    }

    pub fn last_accessed_ms(&self) -> u64 {
        self.last_accessed_ms
    }

    pub fn touch(&mut self) {
        self.last_accessed_ms = now_ms();
    }

    pub fn id(&self) -> DocumentId {
        self.id
    }

    pub fn path(&self) -> Option<&PathBuf> {
        self.path.as_ref()
    }

    pub fn rope(&self) -> &Rope {
        &self.rope
    }

    pub fn version(&self) -> u64 {
        self.version
    }

    pub fn saved_version(&self) -> u64 {
        self.saved_version
    }

    pub fn is_dirty(&self) -> bool {
        self.version != self.saved_version
    }

    pub fn is_read_only(&self) -> bool {
        self.read_only
    }

    pub fn set_read_only(&mut self, read_only: bool) {
        self.read_only = read_only;
    }

    pub fn mark_saved(&mut self) {
        self.saved_version = self.version;
        self.touch();
    }

    pub fn can_undo(&self) -> bool {
        !self.history.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo_stack.is_empty()
    }

    pub fn history(&self) -> &VecDeque<DiffHistoryEntry> {
        &self.history
    }

    pub fn history_items(&self) -> Vec<EditHistoryItem> {
        self.history
            .iter()
            .map(|e| EditHistoryItem {
                author: e.author,
                version_before: e.version_before,
                version_after: e.version_after,
                timestamp_ms: e.timestamp_ms,
                start_line: e.start_line,
                end_line: e.end_line,
                line_delta: e.line_delta,
                description: e.description.clone(),
            })
            .collect()
    }

    pub fn history_items_since(&self, since_version: Option<u64>, limit: usize) -> Vec<EditHistoryItem> {
        let iter = self.history.iter().filter(|e| {
            since_version.map_or(true, |v| e.version_after > v)
        });
        let items: Vec<EditHistoryItem> = iter
            .map(|e| EditHistoryItem {
                author: e.author,
                version_before: e.version_before,
                version_after: e.version_after,
                timestamp_ms: e.timestamp_ms,
                start_line: e.start_line,
                end_line: e.end_line,
                line_delta: e.line_delta,
                description: e.description.clone(),
            })
            .collect();
        if limit == 0 || items.len() <= limit {
            items
        } else {
            items[items.len() - limit..].to_vec()
        }
    }

    pub fn author_marks(&self, author: Option<EditAuthor>) -> Vec<AuthorLineMark> {
        self.author_marks
            .iter()
            .filter(|m| author.map_or(true, |a| m.author == a))
            .cloned()
            .collect()
    }

    pub fn dismiss_author_marks(&mut self, author: Option<EditAuthor>) {
        match author {
            Some(a) => self.author_marks.retain(|m| m.author != a),
            None => self.author_marks.clear(),
        }
    }

    /// Converts byte offset into char index.
    pub fn byte_to_char(&self, byte_idx: usize) -> Result<usize, EditorError> {
        let len_bytes = self.rope.len_bytes();
        if byte_idx > len_bytes {
            return Err(EditorError::ByteOutOfBounds {
                byte: byte_idx,
                len_bytes,
            });
        }
        Ok(self.rope.byte_to_char(byte_idx))
    }

    /// Converts 0-based (line, char_col) into clamped char index (before trailing `\r`/`\n`).
    pub fn line_col_to_char(&self, line: usize, col: usize) -> usize {
        let total_lines = self.rope.len_lines();
        if total_lines == 0 {
            return 0;
        }
        let clamped_line = line.min(total_lines - 1);
        let line_slice = self.rope.line(clamped_line);
        let mut content_len = line_slice.len_chars();
        if content_len > 0 && line_slice.char(content_len - 1) == '\n' {
            content_len -= 1;
            if content_len > 0 && line_slice.char(content_len - 1) == '\r' {
                content_len -= 1;
            }
        }
        let line_start = self.rope.line_to_char(clamped_line);
        line_start + col.min(content_len)
    }

    /// Converts char index into 0-based (line, char_col).
    pub fn char_to_line_col(&self, char_idx: usize) -> (usize, usize) {
        let clamped = char_idx.min(self.rope.len_chars());
        let line = self.rope.char_to_line(clamped);
        let line_start = self.rope.line_to_char(line);
        (line, clamped - line_start)
    }

    /// Returns only requested viewport lines without trailing line endings.
    pub fn viewport_lines(&self, start_line: usize, line_count: usize) -> ViewportSlice {
        let total_lines = self.rope.len_lines();
        let clamped_start = if total_lines == 0 {
            0
        } else {
            start_line.min(total_lines - 1)
        };
        let end_line = clamped_start.saturating_add(line_count).min(total_lines);

        let mut lines = Vec::with_capacity(end_line.saturating_sub(clamped_start));
        for idx in clamped_start..end_line {
            let mut text = self.rope.line(idx).to_string();
            if text.ends_with('\n') {
                text.pop();
                if text.ends_with('\r') {
                    text.pop();
                }
            }
            lines.push(text);
        }

        ViewportSlice {
            doc_id: self.id,
            version: self.version,
            total_lines,
            start_line: clamped_start,
            lines,
        }
    }

    /// Applies single char-range replacement atomically via `helix_core::Transaction`.
    pub fn apply_edit(
        &mut self,
        author: EditAuthor,
        expected_version: Option<u64>,
        start_char: usize,
        end_char: usize,
        replacement: &str,
    ) -> Result<u64, EditorError> {
        self.apply_edit_described(author, expected_version, start_char, end_char, replacement, None)
    }

    /// Applies single char-range replacement with optional history description.
    pub fn apply_edit_described(
        &mut self,
        author: EditAuthor,
        expected_version: Option<u64>,
        start_char: usize,
        end_char: usize,
        replacement: &str,
        description: Option<String>,
    ) -> Result<u64, EditorError> {
        self.apply_edit_with_options(
            author,
            expected_version,
            start_char,
            end_char,
            replacement,
            description,
            false,
        )
    }

    /// Applies single char-range replacement with smart undo coalescing and optional barrier.
    pub fn apply_edit_with_options(
        &mut self,
        author: EditAuthor,
        expected_version: Option<u64>,
        start_char: usize,
        end_char: usize,
        replacement: &str,
        description: Option<String>,
        force_barrier: bool,
    ) -> Result<u64, EditorError> {
        if self.read_only {
            return Err(EditorError::ReadOnly(self.id));
        }
        if let Some(expected) = expected_version {
            if expected != self.version {
                return Err(EditorError::VersionConflict {
                    id: self.id,
                    expected,
                    actual: self.version,
                });
            }
        }

        let len = self.rope.len_chars();
        if start_char > end_char || end_char > len {
            return Err(EditorError::RangeOutOfBounds {
                start: start_char,
                end: end_char,
                len,
            });
        }

        let deleted_has_newline = start_char < end_char
            && self.rope.slice(start_char..end_char).chars().any(|c| c == '\n');
        let rep_char_len = replacement.chars().count();
        let caret_before = end_char;
        let caret_after = start_char + rep_char_len;

        let kind = if force_barrier
            || author != EditAuthor::User
            || deleted_has_newline
            || replacement.contains('\n')
            || rep_char_len > 8
        {
            EditKind::Atomic
        } else if start_char == end_char && rep_char_len > 0 {
            EditKind::Insert
        } else if start_char < end_char && rep_char_len == 0 {
            EditKind::Delete
        } else {
            EditKind::Replace
        };

        let tx = Transaction::change(
            &self.rope,
            [(start_char, end_char, Some(replacement.into()))].into_iter(),
        );
        let start_line = self.rope.char_to_line(start_char);
        let old_end_line = self.rope.char_to_line(end_char);
        let old_line_count = self.rope.len_lines();

        let inverse = tx.invert(&self.rope);
        tx.apply(&mut self.rope);

        let new_line_count = self.rope.len_lines();
        let line_delta = new_line_count as isize - old_line_count as isize;
        let end_line = self
            .rope
            .char_to_line(caret_after.min(self.rope.len_chars()))
            .max(start_line);

        shift_marks(&mut self.author_marks, old_end_line, line_delta);

        let version_before = self.version;
        self.version += 1;
        let now = now_ms();
        self.last_accessed_ms = now;
        self.redo_stack.clear();

        if author == EditAuthor::Agent {
            let mark_id = self.next_mark_id;
            self.next_mark_id += 1;
            self.author_marks.push(AuthorLineMark {
                id: mark_id,
                author,
                start_line,
                end_line,
                version: self.version,
                timestamp_ms: now,
                description: description.clone(),
            });
        }

        let ended_with_space = replacement.ends_with(char::is_whitespace);
        let can_coalesce = if let Some(last) = self.history.back() {
            let within_window = now.saturating_sub(last.timestamp_ms) <= COALESCE_WINDOW_MS;
            if !force_barrier
                && author == EditAuthor::User
                && last.author == EditAuthor::User
                && kind != EditKind::Atomic
                && last.kind == kind
                && within_window
            {
                match kind {
                    EditKind::Insert => {
                        let contiguous = start_char == last.caret_after;
                        let starts_new_word = last.ended_with_space
                            && !replacement.chars().all(char::is_whitespace);
                        contiguous && !starts_new_word
                    }
                    EditKind::Delete => {
                        end_char == last.caret_after || start_char == last.caret_after
                    }
                    _ => false,
                }
            } else {
                false
            }
        } else {
            false
        };

        if can_coalesce {
            if let Some(last) = self.history.back_mut() {
                last.forward.push(tx);
                last.inverse.push(inverse);
                last.version_after = self.version;
                last.timestamp_ms = now;
                last.start_line = last.start_line.min(start_line);
                last.end_line = last.end_line.max(end_line);
                last.line_delta += line_delta;
                last.caret_after = caret_after;
                last.ended_with_space = ended_with_space;
            }
        } else {
            self.history.push_back(DiffHistoryEntry {
                author,
                version_before,
                version_after: self.version,
                timestamp_ms: now,
                description,
                start_line,
                end_line,
                line_delta,
                caret_before,
                caret_after,
                kind,
                ended_with_space,
                inverse: vec![inverse],
                forward: vec![tx],
            });
            if self.history.len() > MAX_HISTORY {
                self.history.pop_front();
            }
        }

        Ok(self.version)
    }

    /// Reverts most recent edit group (authored by User or Agent).
    pub fn undo(&mut self) -> Result<UndoRedoOutcome, EditorError> {
        if self.read_only {
            return Err(EditorError::ReadOnly(self.id));
        }
        let entry = self
            .history
            .pop_back()
            .ok_or(EditorError::NothingToUndo(self.id))?;
        for inv in entry.inverse.iter().rev() {
            inv.apply(&mut self.rope);
        }
        self.author_marks.retain(|m| m.version != entry.version_after);
        shift_marks(&mut self.author_marks, entry.end_line, -entry.line_delta);
        self.version = entry.version_before;
        self.touch();
        let caret_char = entry.caret_before.min(self.rope.len_chars());
        let author = entry.author;
        self.redo_stack.push(entry);
        Ok(UndoRedoOutcome {
            author,
            version: self.version,
            caret_char,
            can_undo: !self.history.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
            dirty: self.is_dirty(),
        })
    }

    /// Re-applies most recently undone edit group.
    pub fn redo(&mut self) -> Result<UndoRedoOutcome, EditorError> {
        if self.read_only {
            return Err(EditorError::ReadOnly(self.id));
        }
        let entry = self
            .redo_stack
            .pop()
            .ok_or(EditorError::NothingToRedo(self.id))?;
        for fwd in &entry.forward {
            fwd.apply(&mut self.rope);
        }
        shift_marks(&mut self.author_marks, entry.start_line, entry.line_delta);
        if entry.author == EditAuthor::Agent {
            let mark_id = self.next_mark_id;
            self.next_mark_id += 1;
            self.author_marks.push(AuthorLineMark {
                id: mark_id,
                author: entry.author,
                start_line: entry.start_line,
                end_line: entry.end_line,
                version: entry.version_after,
                timestamp_ms: entry.timestamp_ms,
                description: entry.description.clone(),
            });
        }
        self.version = entry.version_after;
        self.touch();
        let caret_char = entry.caret_after.min(self.rope.len_chars());
        let author = entry.author;
        self.history.push_back(entry);
        Ok(UndoRedoOutcome {
            author,
            version: self.version,
            caret_char,
            can_undo: !self.history.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
            dirty: self.is_dirty(),
        })
    }
}

#[derive(Debug, Default)]
pub struct DocumentStore {
    next_id: DocumentId,
    next_pending_id: PendingEditId,
    mode: AgentEditMode,
    documents: HashMap<DocumentId, Document>,
    path_index: HashMap<PathBuf, DocumentId>,
    pending_edits: Vec<PendingAgentEdit>,
}

impl DocumentStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn mode(&self) -> AgentEditMode {
        self.mode
    }

    pub fn set_mode(&mut self, mode: AgentEditMode) {
        self.mode = mode;
    }

    pub fn open_document(&mut self, path: Option<PathBuf>, content: &str) -> DocumentId {
        if let Some(ref p) = path {
            let norm = normalize_path(p);
            if let Some(&existing_id) = self.path_index.get(&norm) {
                if let Some(doc) = self.documents.get_mut(&existing_id) {
                    doc.touch();
                }
                return existing_id;
            }
            self.next_id += 1;
            let id = self.next_id;
            self.path_index.insert(norm.clone(), id);
            self.documents.insert(id, Document::new(id, Some(norm), content));
            return id;
        }
        self.next_id += 1;
        let id = self.next_id;
        self.documents.insert(id, Document::new(id, None, content));
        id
    }

    /// Opens file from disk idempotently; returns existing `DocumentId` if already loaded.
    pub fn open_file(&mut self, path: PathBuf) -> Result<DocumentId, EditorError> {
        let norm = normalize_path(&path);
        if let Some(&existing_id) = self.path_index.get(&norm) {
            if let Some(doc) = self.documents.get_mut(&existing_id) {
                doc.touch();
            }
            return Ok(existing_id);
        }
        let content = std::fs::read_to_string(&norm).map_err(|e| EditorError::Io {
            path: norm.clone(),
            message: e.to_string(),
        })?;
        Ok(self.open_document(Some(norm), &content))
    }

    /// Opens an in-memory virtual document (e.g. decompiled `.class`) idempotently.
    pub fn open_virtual_document(
        &mut self,
        virtual_path: PathBuf,
        content: &str,
        read_only: bool,
    ) -> DocumentId {
        if let Some(&existing_id) = self.path_index.get(&virtual_path) {
            if let Some(doc) = self.documents.get_mut(&existing_id) {
                doc.set_read_only(read_only);
                doc.touch();
            }
            return existing_id;
        }
        self.next_id += 1;
        let id = self.next_id;
        let mut doc = Document::new(id, Some(virtual_path.clone()), content);
        doc.set_read_only(read_only);
        self.path_index.insert(virtual_path, id);
        self.documents.insert(id, doc);
        id
    }

    /// Writes document buffer to disk and resets dirty tracking.
    pub fn save_document(&mut self, id: DocumentId) -> Result<(), EditorError> {
        let doc = self
            .documents
            .get_mut(&id)
            .ok_or(EditorError::DocumentNotFound(id))?;
        if doc.is_read_only() {
            return Err(EditorError::ReadOnly(id));
        }
        let path = doc
            .path()
            .cloned()
            .ok_or(EditorError::DocumentHasNoPath(id))?;
        let text = doc.rope().to_string();
        std::fs::write(&path, text).map_err(|e| EditorError::Io {
            path,
            message: e.to_string(),
        })?;
        doc.mark_saved();
        Ok(())
    }

    pub fn find_by_path(&self, path: &Path) -> Option<DocumentId> {
        let norm = normalize_path(path);
        self.path_index.get(&norm).copied()
    }

    pub fn close_document(&mut self, id: DocumentId) -> bool {
        if let Some(doc) = self.documents.remove(&id) {
            if let Some(path) = doc.path() {
                self.path_index.remove(path);
            }
            self.pending_edits.retain(|p| p.doc_id != id);
            true
        } else {
            false
        }
    }

    pub fn list_documents(&self) -> Vec<DocumentSummary> {
        let mut docs: Vec<_> = self
            .documents
            .values()
            .map(|d| DocumentSummary {
                id: d.id(),
                path: d.path().cloned(),
                version: d.version(),
                dirty: d.is_dirty(),
                total_lines: d.rope().len_lines(),
            })
            .collect();
        docs.sort_by_key(|d| d.id);
        docs
    }

    pub fn get(&self, id: DocumentId) -> Option<&Document> {
        self.documents.get(&id)
    }

    pub fn get_mut(&mut self, id: DocumentId) -> Option<&mut Document> {
        let doc = self.documents.get_mut(&id)?;
        doc.touch();
        Some(doc)
    }

    pub fn touch(&mut self, id: DocumentId) {
        if let Some(doc) = self.documents.get_mut(&id) {
            doc.touch();
        }
    }

    pub fn author_marks(&self, id: DocumentId, author: Option<EditAuthor>) -> Vec<AuthorLineMark> {
        self.documents
            .get(&id)
            .map(|doc| doc.author_marks(author))
            .unwrap_or_default()
    }

    pub fn dismiss_author_marks(&mut self, id: DocumentId, author: Option<EditAuthor>) -> bool {
        let Some(doc) = self.documents.get_mut(&id) else {
            return false;
        };
        doc.dismiss_author_marks(author);
        true
    }

    pub fn edit_history_since(
        &self,
        id: DocumentId,
        since_version: Option<u64>,
        limit: usize,
    ) -> Vec<EditHistoryItem> {
        self.documents
            .get(&id)
            .map(|doc| doc.history_items_since(since_version, limit))
            .unwrap_or_default()
    }

    pub fn undo(&mut self, id: DocumentId) -> Result<UndoRedoOutcome, EditorError> {
        let doc = self
            .documents
            .get_mut(&id)
            .ok_or(EditorError::DocumentNotFound(id))?;
        doc.undo()
    }

    pub fn redo(&mut self, id: DocumentId) -> Result<UndoRedoOutcome, EditorError> {
        let doc = self
            .documents
            .get_mut(&id)
            .ok_or(EditorError::DocumentNotFound(id))?;
        doc.redo()
    }

    pub fn close_by_path(&mut self, path: &Path) -> Option<DocumentId> {
        let norm = normalize_path(path);
        let id = self.path_index.get(&norm).copied()?;
        if self.close_document(id) {
            Some(id)
        } else {
            None
        }
    }

    /// Applies edit immediately in `Direct` mode or stages in `Review` mode.
    pub fn apply_or_stage_agent_edit(
        &mut self,
        doc_id: DocumentId,
        expected_version: Option<u64>,
        start_char: usize,
        end_char: usize,
        replacement: &str,
        description: Option<String>,
    ) -> Result<AgentEditOutcome, EditorError> {
        match self.mode {
            AgentEditMode::Direct => {
                let doc = self
                    .documents
                    .get_mut(&doc_id)
                    .ok_or(EditorError::DocumentNotFound(doc_id))?;
                let version = doc.apply_edit_described(
                    EditAuthor::Agent,
                    expected_version,
                    start_char,
                    end_char,
                    replacement,
                    description,
                )?;
                Ok(AgentEditOutcome::Applied { version })
            }
            AgentEditMode::Review => {
                let doc = self
                    .documents
                    .get(&doc_id)
                    .ok_or(EditorError::DocumentNotFound(doc_id))?;
                if let Some(expected) = expected_version {
                    if expected != doc.version() {
                        return Err(EditorError::VersionConflict {
                            id: doc_id,
                            expected,
                            actual: doc.version(),
                        });
                    }
                }
                let len = doc.rope().len_chars();
                if start_char > end_char || end_char > len {
                    return Err(EditorError::RangeOutOfBounds {
                        start: start_char,
                        end: end_char,
                        len,
                    });
                }
                let original_snippet = doc.rope().slice(start_char..end_char).to_string();
                self.next_pending_id += 1;
                let pending_id = self.next_pending_id;
                self.pending_edits.push(PendingAgentEdit {
                    id: pending_id,
                    doc_id,
                    expected_version,
                    start_char,
                    end_char,
                    replacement: replacement.to_string(),
                    original_snippet,
                    description,
                    timestamp_ms: now_ms(),
                });
                Ok(AgentEditOutcome::Staged { pending_id })
            }
        }
    }

    pub fn pending_edits(&self, doc_id: Option<DocumentId>) -> Vec<PendingAgentEdit> {
        self.pending_edits
            .iter()
            .filter(|e| doc_id.map_or(true, |id| e.doc_id == id))
            .cloned()
            .collect()
    }

    pub fn approve_pending_edit(&mut self, pending_id: PendingEditId) -> Result<(DocumentId, u64), EditorError> {
        let pos = self
            .pending_edits
            .iter()
            .position(|e| e.id == pending_id)
            .ok_or(EditorError::PendingEditNotFound(pending_id))?;
        let pending = self.pending_edits.remove(pos);

        let doc = self
            .documents
            .get_mut(&pending.doc_id)
            .ok_or(EditorError::DocumentNotFound(pending.doc_id))?;
        let version = doc.apply_edit_described(
            EditAuthor::Agent,
            pending.expected_version,
            pending.start_char,
            pending.end_char,
            &pending.replacement,
            pending.description,
        )?;
        Ok((pending.doc_id, version))
    }

    pub fn reject_pending_edit(&mut self, pending_id: PendingEditId) -> Result<DocumentId, EditorError> {
        let pos = self
            .pending_edits
            .iter()
            .position(|e| e.id == pending_id)
            .ok_or(EditorError::PendingEditNotFound(pending_id))?;
        let pending = self.pending_edits.remove(pos);
        Ok(pending.doc_id)
    }

    /// Evicts inactive, clean document from RAM (used by `kava-memguard`).
    pub fn evict_if_clean(&mut self, id: DocumentId) -> bool {
        let is_clean = self
            .documents
            .get(&id)
            .map(|doc| !doc.is_dirty())
            .unwrap_or(false);
        if is_clean {
            self.close_document(id)
        } else {
            false
        }
    }

    /// Evicts clean documents untouched for >= `max_idle_ms`, skipping `active_doc_id`.
    pub fn evict_inactive_clean_docs(
        &mut self,
        active_doc_id: Option<DocumentId>,
        max_idle_ms: u64,
    ) -> Vec<(DocumentId, Option<PathBuf>)> {
        self.evict_inactive_clean_docs_at(active_doc_id, max_idle_ms, now_ms())
    }

    fn evict_inactive_clean_docs_at(
        &mut self,
        active_doc_id: Option<DocumentId>,
        max_idle_ms: u64,
        reference_now_ms: u64,
    ) -> Vec<(DocumentId, Option<PathBuf>)> {
        let targets: Vec<DocumentId> = self
            .documents
            .iter()
            .filter(|(&id, doc)| {
                Some(id) != active_doc_id
                    && !doc.is_dirty()
                    && reference_now_ms.saturating_sub(doc.last_accessed_ms) >= max_idle_ms
            })
            .map(|(&id, _)| id)
            .collect();

        let mut evicted = Vec::with_capacity(targets.len());
        for id in targets {
            let path = self.documents.get(&id).and_then(|d| d.path().cloned());
            if self.close_document(id) {
                evicted.push((id, path));
            }
        }
        evicted
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_version_check_undo_and_redo() {
        let mut store = DocumentStore::new();
        let id = store.open_document(None, "class Main {}");

        let doc = store.get_mut(id).unwrap();
        let v1 = doc
            .apply_edit(EditAuthor::Agent, Some(0), 6, 10, "Kava")
            .unwrap();
        assert_eq!(v1, 1);
        assert_eq!(doc.rope().to_string(), "class Kava {}");

        let conflict = doc.apply_edit(EditAuthor::Agent, Some(0), 0, 0, "// ");
        assert_eq!(
            conflict,
            Err(EditorError::VersionConflict {
                id,
                expected: 0,
                actual: 1
            })
        );

        let undone = doc.undo().unwrap();
        assert_eq!(undone.author, EditAuthor::Agent);
        assert_eq!(undone.caret_char, 10);
        assert!(!undone.dirty);
        assert_eq!(doc.rope().to_string(), "class Main {}");
        assert!(!doc.is_dirty());

        let redone = doc.redo().unwrap();
        assert_eq!(redone.author, EditAuthor::Agent);
        assert_eq!(redone.caret_char, 10);
        assert!(redone.dirty);
        assert_eq!(doc.rope().to_string(), "class Kava {}");
        assert!(doc.is_dirty());

        // New edit clears redo stack
        doc.undo().unwrap();
        doc.apply_edit(EditAuthor::User, Some(0), 6, 10, "App").unwrap();
        assert_eq!(doc.redo(), Err(EditorError::NothingToRedo(id)));
    }

    #[test]
    fn smart_undo_coalescing_barriers_and_caret() {
        let mut store = DocumentStore::new();
        let id = store.open_document(None, "");
        let doc = store.get_mut(id).unwrap();

        // Contiguous typing coalesces into 1 history entry
        for (i, ch) in "hola".chars().enumerate() {
            let s = ch.to_string();
            doc.apply_edit_with_options(EditAuthor::User, None, i, i, &s, None, false)
                .unwrap();
        }
        assert_eq!(doc.rope().to_string(), "hola");
        assert_eq!(doc.history().len(), 1);

        // Space + new word splits into a second group
        doc.apply_edit_with_options(EditAuthor::User, None, 4, 4, " ", None, false)
            .unwrap();
        doc.apply_edit_with_options(EditAuthor::User, None, 5, 5, "m", None, false)
            .unwrap();
        doc.apply_edit_with_options(EditAuthor::User, None, 6, 6, "u", None, false)
            .unwrap();
        assert_eq!(doc.rope().to_string(), "hola mu");
        assert_eq!(doc.history().len(), 2);

        // Force barrier creates a separate atomic group
        doc.apply_edit_with_options(EditAuthor::User, None, 7, 7, "!", None, true)
            .unwrap();
        assert_eq!(doc.history().len(), 3);

        let u1 = doc.undo().unwrap();
        assert_eq!(doc.rope().to_string(), "hola mu");
        assert_eq!(u1.caret_char, 7);
        assert!(u1.can_undo && u1.can_redo);

        let u2 = doc.undo().unwrap();
        assert_eq!(doc.rope().to_string(), "hola ");
        assert_eq!(u2.caret_char, 5);

        let u3 = doc.undo().unwrap();
        assert_eq!(doc.rope().to_string(), "");
        assert_eq!(u3.caret_char, 0);
        assert!(!u3.can_undo);
        assert!(!u3.dirty);

        let r1 = doc.redo().unwrap();
        assert_eq!(doc.rope().to_string(), "hola ");
        assert_eq!(r1.caret_char, 5);
        assert!(r1.dirty);
    }

    #[test]
    fn range_out_of_bounds_rejected_and_clean_eviction() {
        let mut store = DocumentStore::new();
        let id = store.open_document(None, "int x = 1;");

        let err = store
            .get_mut(id)
            .unwrap()
            .apply_edit(EditAuthor::User, None, 0, 99, "y");
        assert!(matches!(err, Err(EditorError::RangeOutOfBounds { .. })));

        assert!(store.evict_if_clean(id));
        assert!(store.get(id).is_none());
    }

    #[test]
    fn virtual_read_only_document_rejects_edits_and_save() {
        let mut store = DocumentStore::new();
        let vpath = PathBuf::from("C:\\libs\\demo.jar!com/acme/Service.class.java");
        let id = store.open_virtual_document(vpath.clone(), "public class Service {}", true);
        let id_again = store.open_virtual_document(vpath, "ignored", true);
        assert_eq!(id, id_again);

        let doc = store.get_mut(id).unwrap();
        assert!(doc.is_read_only());
        assert_eq!(
            doc.apply_edit(EditAuthor::User, None, 0, 0, "// "),
            Err(EditorError::ReadOnly(id))
        );
        assert_eq!(doc.undo(), Err(EditorError::ReadOnly(id)));
        assert_eq!(doc.redo(), Err(EditorError::ReadOnly(id)));
        assert_eq!(store.save_document(id), Err(EditorError::ReadOnly(id)));
    }

    #[test]
    fn open_file_idempotent_save_and_viewport() {
        let dir = tempfile::tempdir().unwrap();
        let file_path = dir.path().join("Main.java");
        std::fs::write(&file_path, "line1\nline2\nline3\n").unwrap();

        let mut store = DocumentStore::new();
        let id1 = store.open_file(file_path.clone()).unwrap();
        let id2 = store.open_file(file_path.clone()).unwrap();
        assert_eq!(id1, id2);

        let vp = store.get(id1).unwrap().viewport_lines(1, 2);
        assert_eq!(vp.lines, vec!["line2", "line3"]);

        store
            .get_mut(id1)
            .unwrap()
            .apply_edit(EditAuthor::User, Some(0), 0, 5, "first")
            .unwrap();
        assert!(store.get(id1).unwrap().is_dirty());

        store.save_document(id1).unwrap();
        assert!(!store.get(id1).unwrap().is_dirty());
        let saved = std::fs::read_to_string(&file_path).unwrap();
        assert_eq!(saved, "first\nline2\nline3\n");
    }

    #[test]
    fn review_mode_staging_approve_reject_and_version_conflict() {
        let mut store = DocumentStore::new();
        store.set_mode(AgentEditMode::Review);
        let id = store.open_document(None, "int a = 1;");

        let staged1 = store
            .apply_or_stage_agent_edit(id, Some(0), 4, 5, "b", Some("rename a".into()))
            .unwrap();
        let pending_id1 = match staged1 {
            AgentEditOutcome::Staged { pending_id } => pending_id,
            _ => panic!("expected staged"),
        };
        assert_eq!(store.get(id).unwrap().rope().to_string(), "int a = 1;");
        assert_eq!(store.pending_edits(Some(id)).len(), 1);

        // Reject removes pending without touching buffer
        assert_eq!(store.reject_pending_edit(pending_id1).unwrap(), id);
        assert!(store.pending_edits(Some(id)).is_empty());

        // Stage again, then mutate doc concurrently to trigger VersionConflict on approve
        let staged2 = store
            .apply_or_stage_agent_edit(id, Some(0), 4, 5, "c", None)
            .unwrap();
        let pending_id2 = match staged2 {
            AgentEditOutcome::Staged { pending_id } => pending_id,
            _ => panic!("expected staged"),
        };
        store
            .get_mut(id)
            .unwrap()
            .apply_edit(EditAuthor::User, Some(0), 8, 9, "2")
            .unwrap();

        let conflict = store.approve_pending_edit(pending_id2);
        assert!(matches!(conflict, Err(EditorError::VersionConflict { .. })));

        // Stage against version 1 and approve cleanly
        let staged3 = store
            .apply_or_stage_agent_edit(id, Some(1), 4, 5, "c", None)
            .unwrap();
        let pending_id3 = match staged3 {
            AgentEditOutcome::Staged { pending_id } => pending_id,
            _ => panic!("expected staged"),
        };
        let (doc_id, new_ver) = store.approve_pending_edit(pending_id3).unwrap();
        assert_eq!(doc_id, id);
        assert_eq!(new_ver, 2);
        assert_eq!(store.get(id).unwrap().rope().to_string(), "int c = 2;");
    }

    #[test]
    fn evict_inactive_skips_active_and_dirty_docs() {
        let mut store = DocumentStore::new();
        let active_id = store.open_document(Some(PathBuf::from("Active.java")), "class Active {}");
        let dirty_id = store.open_document(Some(PathBuf::from("Dirty.java")), "class Dirty {}");
        let idle_clean_id = store.open_document(Some(PathBuf::from("Idle.java")), "class Idle {}");

        store
            .get_mut(dirty_id)
            .unwrap()
            .apply_edit(EditAuthor::User, Some(0), 6, 11, "Changed")
            .unwrap();

        let future_now = now_ms() + 60_000;
        let evicted = store.evict_inactive_clean_docs_at(Some(active_id), 30_000, future_now);

        assert_eq!(evicted.len(), 1);
        assert_eq!(evicted[0].0, idle_clean_id);
        assert!(store.get(active_id).is_some());
        assert!(store.get(dirty_id).is_some());
        assert!(store.get(idle_clean_id).is_none());
    }

    #[test]
    fn crlf_line_col_clamps_before_line_ending_and_viewport_clamps_start() {
        let mut store = DocumentStore::new();
        let id = store.open_document(None, "ab\r\ncd\r\n");

        let doc = store.get_mut(id).unwrap();
        let start = doc.line_col_to_char(0, 99);
        assert_eq!(start, 2);
        doc.apply_edit(EditAuthor::User, Some(0), start, start, "!")
            .unwrap();
        assert_eq!(doc.rope().to_string(), "ab!\r\ncd\r\n");

        let vp = doc.viewport_lines(500, 10);
        assert_eq!(vp.start_line, 2);
        assert_eq!(vp.lines, vec![""]);
    }

    #[test]
    fn author_marks_shift_undo_redo_and_history_since() {
        let mut store = DocumentStore::new();
        let id = store.open_document(None, "line0\nline1\nline2\n");

        // Agent edits line 2 (index 12..17) with a 2-line replacement
        let outcome = store
            .apply_or_stage_agent_edit(
                id,
                Some(0),
                12,
                17,
                "agentA\nagentB",
                Some("expand line2".into()),
            )
            .unwrap();
        assert_eq!(outcome, AgentEditOutcome::Applied { version: 1 });
        let marks = store.author_marks(id, Some(EditAuthor::Agent));
        assert_eq!(marks.len(), 1);
        assert_eq!(marks[0].start_line, 2);
        assert_eq!(marks[0].end_line, 3);

        // User inserts a new line above (at char 0) -> Agent mark shifts down by +1
        store
            .get_mut(id)
            .unwrap()
            .apply_edit(EditAuthor::User, Some(1), 0, 0, "// user header\n")
            .unwrap();
        let shifted = store.author_marks(id, Some(EditAuthor::Agent));
        assert_eq!(shifted[0].start_line, 3);
        assert_eq!(shifted[0].end_line, 4);

        let since_v1 = store.edit_history_since(id, Some(1), 10);
        assert_eq!(since_v1.len(), 1);
        assert_eq!(since_v1[0].author, EditAuthor::User);

        // Undo User edit -> mark shifts back to 2..3
        store.undo(id).unwrap();
        let unshifted = store.author_marks(id, Some(EditAuthor::Agent));
        assert_eq!(unshifted[0].start_line, 2);
        assert_eq!(unshifted[0].end_line, 3);

        // Undo Agent edit -> mark removed; Redo -> mark restored
        store.undo(id).unwrap();
        assert!(store.author_marks(id, Some(EditAuthor::Agent)).is_empty());
        store.redo(id).unwrap();
        let restored = store.author_marks(id, Some(EditAuthor::Agent));
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].start_line, 2);
        assert_eq!(restored[0].end_line, 3);
    }
}
