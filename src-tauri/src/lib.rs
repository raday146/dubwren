pub mod auto_match;
pub mod bpm;
pub mod diagnostics;
pub mod drum_loop;
pub mod engine;
pub mod export;
pub mod hybrid_bus;
pub mod import;
pub mod layers;
pub mod library;
pub mod loudness;
pub mod mix_check;
pub mod peaks;
pub mod prep;
pub mod profile;
pub mod project;
pub mod render_preview;
pub mod scratch;
pub mod separate;
pub mod sidecar;
pub mod splitter;
#[cfg(test)]
mod testutil;

use std::path::PathBuf;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use engine::{Engine, EngineConfig};
use serde_json::Value;
use tauri::{Manager, RunEvent};

/// The app's name on screen: `productName` in `tauri.conf.json` (SPEC §5.1). Folders, ids and the
/// crate have names of their own.
pub const APP_NAME: &str = env!("APP_NAME");

const HEALTH_CHECK_INTERVAL: Duration = Duration::from_secs(5);

/// `~/Library/Logs/Dubwren/engine.log` (SPEC §2.3); `Dubwren-dev/` in a dev build (§8.1).
#[must_use]
pub fn engine_log_path() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")?;
    let folder = profile::log_folder(cfg!(debug_assertions));
    Some(
        PathBuf::from(home)
            .join("Library/Logs")
            .join(folder)
            .join("engine.log"),
    )
}

/// The engine's `engine.hello` result, for the UI header.
#[tauri::command]
async fn engine_hello(engine: tauri::State<'_, Arc<Engine>>) -> Result<Value, String> {
    let engine = Arc::clone(&engine);
    tauri::async_runtime::spawn_blocking(move || engine.health_check())
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

/// Starts the engine and restarts it whenever a health check finds it dead.
fn spawn_health_loop(engine: Arc<Engine>) {
    thread::spawn(move || loop {
        if let Err(err) = engine.health_check() {
            eprintln!("engine health check failed: {err}");
        }
        thread::sleep(HEALTH_CHECK_INTERVAL);
    });
}

/// The app's Tauri context: `tauri.conf.json`, kept apart from the packaged app in a dev build.
#[must_use]
pub fn context<R: tauri::Runtime>() -> tauri::Context<R> {
    let mut context = tauri::generate_context!();
    profile::isolate(context.config_mut(), cfg!(debug_assertions));
    for window in &mut context.config_mut().app.windows {
        APP_NAME.clone_into(&mut window.title);
    }
    context
}

/// Builds and runs the Tauri application.
///
/// # Panics
/// Panics if the Tauri runtime fails to start.
pub fn run() {
    let context = context();
    let exe = std::env::current_exe().expect("the app knows its own path");
    let resources =
        tauri::utils::platform::resource_dir(context.package_info(), &tauri::Env::default())
            .expect("the app has a resource folder");
    let mut config = EngineConfig::for_build(
        cfg!(debug_assertions),
        exe.parent().expect("an executable is in a folder"),
        &resources,
    );
    config.log_file = engine_log_path();
    let presets_dir = prep::custom::presets_dir();
    if let Some(dir) = &presets_dir {
        // The engine lists, saves and validates Custom Prep Presets in this folder (§4.8.12).
        config.env.push((
            prep::custom::PRESETS_DIR_ENV.to_owned(),
            dir.to_string_lossy().into_owned(),
        ));
    }
    let engine = Arc::new(Engine::new(config));

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Arc::clone(&engine))
        .manage(prep::custom::PresetsDir(presets_dir))
        .manage(Arc::new(separate::queue::Queues::default()))
        .manage(Arc::new(separate::service::Registry::default()))
        .manage(Arc::new(export::projects::Exported::default()))
        .invoke_handler(tauri::generate_handler![
            engine_hello,
            diagnostics::diagnostics_bundle,
            import::import_dropped_file,
            separate::commands::separate,
            separate::commands::job_cancel,
            prep::commands::prep_list_presets,
            prep::commands::prep_plan,
            prep::commands::prep_run,
            prep::commands::prep_set_variant,
            prep::commands::prep_tracks,
            prep::commands::prep_applied,
            prep::custom::prep_custom_failures,
            prep::custom::prep_save_custom,
            prep::custom::prep_rename_custom,
            prep::custom::prep_delete_custom,
            prep::custom::prep_reveal_custom,
            export::commands::export_stems,
            export::commands::export_show_in_finder,
            export::names::export_name,
            export::projects::export_songs,
            export::projects::export_reveal,
            bpm::estimate_project_bpm,
            bpm::save_project_bpm,
            library::project_list,
            library::project_trash,
            library::source_waveform,
            layers::layer_import,
            layers::layer_file,
            layers::layer_build_loop,
            layers::hybrid_build_control,
            drum_loop::drum_loop_load,
            drum_loop::drum_loop_align,
            drum_loop::drum_loop_set_nudge,
            drum_loop::drum_loop_clear,
            hybrid_bus::hybrid_bus_create,
            auto_match::hybrid_auto_match,
            auto_match::hybrid_inputs_hash,
            mix_check::mix_check,
            mix_check::mix_check_id,
            render_preview::render_preview,
            loudness::loudness_curve,
            project::project_open,
            project::project_save,
        ])
        .setup(|app| {
            let records = scratch::Records(app.path().app_data_dir()?.join("scratch"));
            app.manage(records.clone());
            // What a crash left behind; never the folder of an export that runs.
            thread::spawn(move || scratch::sweep(&records));
            spawn_health_loop(Arc::clone(&app.state::<Arc<Engine>>()));
            Ok(())
        })
        .build(context)
        .expect("error while building the app");

    app.run(move |_handle, event| {
        if let RunEvent::Exit = event {
            engine.stop();
        }
    });
}
