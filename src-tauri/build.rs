/// The app's own commands, checked against the capabilities.
const COMMANDS: &[&str] = &[
    "allow_foreground",
    "raise_folder_window",
    "window_fullscreen",
    "player_open",
    "player_load",
    "player_set",
    "player_seek",
    "player_step",
    "player_bounds",
    "player_stop",
    "player_frame",
    "player_shown",
    "player_drawn",
];

fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/macos_player_view.m");
        cc::Build::new().file("src/macos_player_view.m").flag("-fobjc-arc").compile("vizor_player_view");
        for framework in ["Cocoa", "OpenGL", "QuartzCore"] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    }
    // Listing the app's own commands makes Tauri check them against the
    // capabilities; capabilities/engine-pages.json grants them to the pages
    // the engine serves. Without this the pages' calls are refused by the ACL.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(COMMANDS),
    ))
    .expect("failed to run tauri-build");
}
