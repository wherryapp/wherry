//! Saving an attachment out of the Android app.
//!
//! Mechanism only, behind `client/src/ui/native-save.ts` (CLAUDE.md,
//! `src-tauri/`: decisions in TypeScript, mechanism native). There is no Rust
//! logic here: the commands are the Kotlin class `FilesPlugin`, and this file
//! only registers it.
//!
//! The crate sits in the app's one mobile table, so an iOS build compiles it
//! too. There it registers nothing, and its capability is Android's alone, so
//! the page's question is refused and iOS keeps the path it always had.

use tauri::{
  plugin::{Builder, TauriPlugin},
  Runtime,
};

#[cfg(target_os = "android")]
const ANDROID_PACKAGE: &str = "app.wherry.files";

pub fn init<R: Runtime>() -> TauriPlugin<R> {
  Builder::new("wherry-files")
    .setup(|_app, api| {
      #[cfg(target_os = "android")]
      api.register_android_plugin(ANDROID_PACKAGE, "FilesPlugin")?;
      #[cfg(not(target_os = "android"))]
      let _ = api;
      Ok(())
    })
    .build()
}
