fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/macos_mpv_view.m");
        cc::Build::new()
            .file("src/macos_mpv_view.m")
            .flag("-fobjc-arc")
            .flag("-Wno-deprecated-declarations")
            .compile("vizor_macos_mpv_view");
        println!("cargo:rustc-link-lib=framework=Cocoa");
        println!("cargo:rustc-link-lib=framework=OpenGL");
        println!("cargo:rustc-link-lib=framework=QuartzCore");
    }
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
            "mpv_open_report",
            "mpv_step_timed",
            "mpv_set_software_decoding",
            "mpv_save_report",
        ]),
    ))
    .expect("failed to run tauri-build");
}
