use std::collections::HashMap;
use std::path::PathBuf;

use helix_core::{Rope, Transaction};
use serde::{Deserialize, Serialize};
use thiserror::Error;

pub type DocumentId = u64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EditAuthor {
    User,
    Agent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AgentEditMode {
    /// Apply external MCP edits directly to the live Rope buffer and record inverse diff.
    Direct,
    /// Stage external MCP edits for inline review before committing to the live Rope buffer.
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
    #[error("nothing to undo on document {0}")]
    NothingToUndo(DocumentId),
}

#[derive(Debug, Clone)]
pub struct DiffHistoryEntry {
    pub author: EditAuthor,
    pub version_before: u64,
    pub version_after: u64,
    inverse: Transaction,
}

#[derive(Debug)]
pub struct Document {
    id: DocumentId,
    path: Option<PathBuf>,
    rope: Rope,
    version: u64,
    dirty: bool,
    history: Vec<DiffHistoryEntry>,
}

impl Document {
    pub fn new(id: DocumentId, path: Option<PathBuf>, content: &str) -> Self {
        Self {
            id,
            path,
            rope: Rope::from_str(content),
            version: 0,
            dirty: false,
            history: Vec::new(),
        }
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

    pub fn is_dirty(&self) -> bool {
        self.dirty
    }

    pub fn history(&self) -> &[DiffHistoryEntry] {
        &self.history
    }

    /// Applies a single char-range replacement atomically via `helix_core::Transaction`.
    pub fn apply_edit(
        &mut self,
        author: EditAuthor,
        expected_version: Option<u64>,
        start_char: usize,
        end_char: usize,
        replacement: &str,
    ) -> Result<u64, EditorError> {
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

        let tx = Transaction::change(
            &self.rope,
            [(start_char, end_char, Some(replacement.into()))].into_iter(),
        );
        let inverse = tx.invert(&self.rope);
        tx.apply(&mut self.rope);

        let version_before = self.version;
        self.version += 1;
        self.dirty = true;
        self.history.push(DiffHistoryEntry {
            author,
            version_before,
            version_after: self.version,
            inverse,
        });

        Ok(self.version)
    }

    /// Reverts the most recent edit (whether authored by User or Agent).
    pub fn undo(&mut self) -> Result<EditAuthor, EditorError> {
        let entry = self
            .history
            .pop()
            .ok_or(EditorError::NothingToUndo(self.id))?;
        entry.inverse.apply(&mut self.rope);
        self.version += 1;
        self.dirty = !self.history.is_empty();
        Ok(entry.author)
    }
}

#[derive(Debug, Default)]
pub struct DocumentStore {
    next_id: DocumentId,
    mode: AgentEditMode,
    documents: HashMap<DocumentId, Document>,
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
        self.next_id += 1;
        let id = self.next_id;
        self.documents.insert(id, Document::new(id, path, content));
        id
    }

    pub fn get(&self, id: DocumentId) -> Option<&Document> {
        self.documents.get(&id)
    }

    pub fn get_mut(&mut self, id: DocumentId) -> Option<&mut Document> {
        self.documents.get_mut(&id)
    }

    /// Evicts an inactive, clean document from RAM (used by `kava-memguard`).
    pub fn evict_if_clean(&mut self, id: DocumentId) -> bool {
        let is_clean = self
            .documents
            .get(&id)
            .map(|doc| !doc.is_dirty())
            .unwrap_or(false);
        if is_clean {
            self.documents.remove(&id);
            true
        } else {
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_version_check_and_undo() {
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

        let undone_author = doc.undo().unwrap();
        assert_eq!(undone_author, EditAuthor::Agent);
        assert_eq!(doc.rope().to_string(), "class Main {}");
        assert!(!doc.is_dirty());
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
}
