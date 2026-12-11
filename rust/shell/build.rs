fn main() {
    // The interface is a page from the local server, not part of this program,
    // so the one command it may call has to be named here and then allowed in
    // capabilities/main.json.
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(&["toggle_devtools"])),
    )
    .expect("tauri-build failed");
}
