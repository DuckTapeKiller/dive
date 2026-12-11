//! Downloads (the composer's "save this conversation as Markdown" button) go
//! straight to the Downloads folder, with no Save As dialog in the way. A name
//! already in use gets " (2)", " (3)"… rather than being overwritten.

use std::path::{Path, PathBuf};

pub fn unique_download_path(directory: &Path, filename: &str) -> PathBuf {
    // Only the last part of a suggested name is used: a name must not choose
    // its own folder.
    let name = Path::new(filename)
        .file_name()
        .map(|part| part.to_string_lossy().into_owned())
        .filter(|part| !part.is_empty())
        .unwrap_or_else(|| "download".to_string());
    let as_path = Path::new(&name);
    let extension = as_path
        .extension()
        .map(|ext| format!(".{}", ext.to_string_lossy()))
        .unwrap_or_default();
    let stem = as_path
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_default();

    let mut candidate = directory.join(&name);
    let mut n = 2;
    while candidate.exists() && n < 1000 {
        candidate = directory.join(format!("{stem} ({n}){extension}"));
        n += 1;
    }
    candidate
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dive-shell-downloads-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_free_name_is_kept() {
        let dir = scratch("free");
        assert_eq!(unique_download_path(&dir, "chat.md"), dir.join("chat.md"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_taken_name_is_numbered_before_its_extension() {
        let dir = scratch("taken");
        std::fs::write(dir.join("chat.md"), "").unwrap();
        assert_eq!(
            unique_download_path(&dir, "chat.md"),
            dir.join("chat (2).md")
        );
        std::fs::write(dir.join("chat (2).md"), "").unwrap();
        assert_eq!(
            unique_download_path(&dir, "chat.md"),
            dir.join("chat (3).md")
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn only_the_last_extension_counts() {
        let dir = scratch("double");
        std::fs::write(dir.join("notes.tar.gz"), "").unwrap();
        assert_eq!(
            unique_download_path(&dir, "notes.tar.gz"),
            dir.join("notes.tar (2).gz")
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_name_cannot_choose_its_folder() {
        let dir = scratch("folder");
        assert_eq!(
            unique_download_path(&dir, "../../elsewhere/chat.md"),
            dir.join("chat.md")
        );
        assert_eq!(unique_download_path(&dir, ""), dir.join("download"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
