use std::path::{Path, PathBuf};

/// Converts a local filesystem path into a normalized `file:///` URI compatible with Eclipse JDT.LS on Windows.
pub fn path_to_file_uri(path: &Path) -> String {
    let raw = path.to_string_lossy();
    // Strip Windows extended-length prefix (\\?\) produced by std::fs::canonicalize.
    let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    let forward = stripped.replace('\\', "/");

    let mut encoded = String::with_capacity(forward.len() + 16);
    for (idx, ch) in forward.char_indices() {
        if idx == 0 && ch.is_ascii_alphabetic() && forward.as_bytes().get(1) == Some(&b':') {
            encoded.push(ch.to_ascii_uppercase());
            continue;
        }
        match ch {
            ' ' => encoded.push_str("%20"),
            '#' => encoded.push_str("%23"),
            '?' => encoded.push_str("%3F"),
            '%' => encoded.push_str("%25"),
            _ => encoded.push(ch),
        }
    }

    if encoded.starts_with('/') {
        format!("file://{encoded}")
    } else {
        format!("file:///{encoded}")
    }
}

/// Converts a `file://` URI back to a local PathBuf; returns `None` for non-file schemes like `jdt://`.
pub fn file_uri_to_path(uri: &str) -> Option<PathBuf> {
    let rest = uri.strip_prefix("file://")?;
    let without_host = rest.strip_prefix("localhost").unwrap_or(rest);
    let trimmed = if without_host.starts_with('/')
        && without_host.as_bytes().get(2) == Some(&b':')
        || without_host
            .as_bytes()
            .get(2..5)
            .map(|b| b.eq_ignore_ascii_case(b"%3A"))
            .unwrap_or(false)
    {
        &without_host[1..]
    } else {
        without_host
    };

    let decoded = percent_decode(trimmed);
    #[cfg(windows)]
    let normalized = decoded.replace('/', "\\");
    #[cfg(not(windows))]
    let normalized = decoded;

    if normalized.is_empty() {
        None
    } else {
        Some(PathBuf::from(normalized))
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_uri_roundtrip_and_jdt_ignored() {
        let p = Path::new(r"\\?\c:\Users\My User\App#1\Main.java");
        let uri = path_to_file_uri(p);
        assert_eq!(uri, "file:///C:/Users/My%20User/App%231/Main.java");

        let back = file_uri_to_path(&uri).unwrap();
        assert_eq!(back, PathBuf::from(r"C:\Users\My User\App#1\Main.java"));

        let encoded_colon = file_uri_to_path("file:///c%3A/dev/Test%20App/A.java").unwrap();
        assert_eq!(encoded_colon, PathBuf::from(r"c:\dev\Test App\A.java"));

        assert!(file_uri_to_path("jdt://contents/java.base/java.lang/String.class").is_none());
    }
}
