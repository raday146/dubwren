//! Custom Prep Presets through core and the real engine (SPEC.md §4.8.12): a saved preset shows
//! up beside the built-ins, plans like one, and is identical after the engine restarts. The
//! presets folder is a temp dir; the real app data folder is never touched.

use std::fs;
use std::path::PathBuf;

use dubwren_lib::engine::{Engine, EngineConfig};
use dubwren_lib::prep::custom;
use dubwren_lib::prep::job::{list_presets, plan_for, PrepRequest};
use dubwren_lib::sidecar::{self, Sidecar};
use serde_json::{json, Value};

struct Rig {
    root: PathBuf,
}

impl Rig {
    fn new(name: &str) -> Self {
        let root =
            std::env::temp_dir().join(format!("dubwren-custom-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("proj/source")).unwrap();
        fs::write(
            root.join("proj/source/source.json"),
            r#"{"sha256":"abc","durationSec":1.0}"#,
        )
        .unwrap();
        Self { root }
    }

    /// A fresh engine process, as after an app restart.
    fn engine(&self) -> Engine {
        let mut config = EngineConfig::dev();
        let folder = custom::presets_dir_in(Some(self.root.join("app").into()), &self.root);
        config.env.push((
            custom::PRESETS_DIR_ENV.to_owned(),
            folder.to_string_lossy().into_owned(),
        ));
        let ffmpeg = sidecar::path_of(Sidecar::Ffmpeg).expect("run `just fetch-sidecars`");
        config.env.push((
            "DUBWREN_FFMPEG".to_owned(),
            ffmpeg.to_string_lossy().into_owned(),
        ));
        Engine::new(config)
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn plan(rig: &Rig, engine: &Engine, id: &str) -> Value {
    let req = PrepRequest {
        preset_id: id.to_owned(),
        params: serde_json::Map::new(),
        quality: "standard".to_owned(),
        advanced: None,
    };
    plan_for(engine, &rig.root.join("proj"), &req)
        .expect("plans")
        .1
}

#[test]
fn a_saved_custom_preset_is_a_card_plans_like_a_built_in_and_survives_a_restart() {
    let rig = Rig::new("roundtrip");
    let engine = rig.engine();
    let values =
        json!({ "params": { "kickRoom": -4.0 }, "steps": { "/outputs/0/chain/0/freqHz": 40 } });
    let saved = custom::save(&engine, "drum-replace-prep", "Tighter", &values, false).unwrap();
    assert_eq!(saved["id"], "custom-tighter");

    let ids: Vec<Value> = list_presets(&engine)
        .unwrap()
        .iter()
        .map(|p| p["id"].clone())
        .collect();
    // Built-ins first (however many ship), the custom preset last.
    assert!(ids.contains(&json!("drum-replace-prep")));
    assert_eq!(ids.last(), Some(&json!("custom-tighter")));
    let hash = plan(&rig, &engine, "custom-tighter")["presetHash"].clone();
    engine.stop();

    let restarted = rig.engine();
    let reloaded = list_presets(&restarted).unwrap().pop().unwrap();
    assert_eq!(reloaded, saved);
    assert_eq!(plan(&rig, &restarted, "custom-tighter")["presetHash"], hash);
    restarted.stop();
}

#[test]
fn a_hand_edited_file_is_listed_as_a_failure_with_the_reason_and_not_as_a_card() {
    let rig = Rig::new("edited");
    let engine = rig.engine();
    let values = json!({ "params": {}, "steps": {} });
    custom::save(&engine, "drum-replace-prep", "Edited", &values, false).unwrap();
    let file = rig.root.join("app/presets/custom-edited.json");
    let mut doc: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
    doc["outputs"][0]["chain"].as_array_mut().unwrap().pop();
    fs::write(&file, serde_json::to_string_pretty(&doc).unwrap()).unwrap();

    let ids: Vec<Value> = list_presets(&engine)
        .unwrap()
        .iter()
        .map(|p| p["id"].clone())
        .collect();
    assert!(!ids.contains(&json!("custom-edited")));
    let failed = custom::failures(&engine).unwrap();
    assert_eq!(failed.len(), 1);
    assert_eq!(failed[0]["file"], "custom-edited.json");
    assert!(failed[0]["reason"]
        .as_str()
        .unwrap()
        .contains("cannot be added or removed"));
    engine.stop();
}
