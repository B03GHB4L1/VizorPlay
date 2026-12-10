fn main() {
    // Listing the app's own commands makes Tauri check them against the
    // capabilities; capabilities/engine-pages.json grants them to the pages
    // the engine serves. Without this the pages' calls are refused by the ACL.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "allow_foreground",
            "raise_folder_window",
            "window_fullscreen",
            "mpv_init",
            "mpv_set_bounds",
            "mpv_set_overlay_visible",
            "mpv_forward_key",
            "mpv_load",
            "mpv_seek",
            "mpv_step",
            "mpv_set_pause",
            "mpv_set_speed",
            "mpv_status",
            "mpv_pick_file",
            "mpv_grab_frame",
        ]),
    ))
    .expect("failed to run tauri-build");
}
