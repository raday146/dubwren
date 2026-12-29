//! The Hybrid Bus in the project's document (SPEC §4.8.13): the default bus, its key track and
//! members, what goes when a track does, and the list of what the user edited.

use std::path::Path;

use serde_json::{json, Map, Value};

use crate::drum_loop::{loop_track, read_document};
use crate::project;
use crate::separate::commands::project_dir;

/// The stem that is ducked: a track's id is its stem's name.
pub(crate) const NO_DRUMS: &str = "no_drums";
/// The default room send of the key track and the duck targets (§4.8.13).
const ROOM_SEND_DB: i32 = -18;

/// The Hybrid Bus with the §4.8.13 defaults, around the loop the project has: `no_drums` (the stem
/// that is ducked), the loop and the ambience beds are its members. The room and the glue wait for
/// Auto-Match.
pub(crate) fn create_bus(doc: &mut Value) -> Result<(), String> {
    let key = loop_track(doc)?["id"].clone();
    let ids = |keep: &dyn Fn(&Value) -> bool| -> Vec<Value> {
        let tracks = doc["tracks"].as_array().into_iter().flatten();
        tracks
            .filter(|t| keep(t))
            .map(|t| t["id"].clone())
            .collect()
    };
    // The track id is the stem's name, raw or prepped; a prep without one has nothing to duck.
    let ducked = ids(&|t| t["kind"] == "stem" && t["id"] == NO_DRUMS);
    let beds = ids(&|t| t["kind"] == "aux" && t["id"] != key);
    let sends: Map<String, Value> = ducked
        .iter()
        .filter_map(|id| Some((id.as_str()?.to_owned(), json!(ROOM_SEND_DB))))
        .collect();
    let mut members = ducked.clone();
    members.push(key.clone());
    members.extend(beds);
    let mut bus = json!({
        "enabled": true,
        "members": members,
        "keyTrackId": null,
        "duckTargetIds": ducked,
        "inserts": {},
        "duck": { "enabled": true, "depthDb": 1.5, "crossoverHz": 150, "releaseMs": 120,
                  "lookaheadMs": 5 },
        "room": { "enabled": false, "irId": "small-room-a", "sends": sends, "returnDb": 0 },
        "glue": { "enabled": false, "thresholdDb": -18, "ratio": 2, "kneeDb": 6, "attackMs": 20,
                  "releaseMs": 200, "makeupDb": 0, "mixPct": 100 },
        "touched": [],
        "autoMatch": null,
    });
    set_key(&mut bus, key.as_str().unwrap_or_default());
    doc["hybridBus"] = bus;
    Ok(())
}

/// Makes `id` the bus's key track: a member with the default inserts and room send.
pub(crate) fn set_key(bus: &mut Value, id: &str) {
    bus["keyTrackId"] = json!(id);
    add_member(bus, id);
    bus["inserts"][id] = json!({
        "bandwidth": { "enabled": true, "freqHz": null, "slope": 24 },
        "tone": { "enabled": true, "lowGainDb": 0, "highGainDb": 0 },
        "autoGainDb": 0,
        "balanceDb": 0,
        "sat": { "enabled": true, "driveDb": 1.5, "mixPct": 20 },
    });
}

/// Makes `id` a member, with the default room send.
fn add_member(bus: &mut Value, id: &str) {
    if let Some(members) = bus["members"].as_array_mut() {
        if !members.iter().any(|m| m == id) {
            members.push(json!(id));
        }
    }
    bus["room"]["sends"][id] = json!(ROOM_SEND_DB);
}

/// For a prep run that brings `no_drums` (back) into a project: a bus that ducks nothing gets it
/// as its duck target, as a new bus would.
pub(crate) fn duck_no_drums(doc: &mut Value) {
    let bus = &mut doc["hybridBus"];
    if bus["duckTargetIds"].as_array().is_some_and(Vec::is_empty) {
        bus["duckTargetIds"] = json!([NO_DRUMS]);
        add_member(bus, NO_DRUMS);
    }
}

/// Takes the track `id` out of everything the Hybrid Bus says: a document whose bus names a track
/// it does not have is not valid.
///
/// `ui/src/prep/mixLoss.ts` tells the user beforehand what this takes away: change them together.
pub(crate) fn forget_in_bus(doc: &mut Value, id: &str) {
    if let Some(bus) = doc.get_mut("hybridBus").and_then(Value::as_object_mut) {
        if bus.get("keyTrackId").is_some_and(|k| k == id) {
            bus.insert("keyTrackId".into(), Value::Null);
            // The last match describes that track's audio, and nothing else's.
            bus.insert("autoMatch".into(), Value::Null);
        }
        for list in ["members", "duckTargetIds"] {
            if let Some(ids) = bus.get_mut(list).and_then(Value::as_array_mut) {
                ids.retain(|m| m != id);
            }
        }
        if let Some(inserts) = bus.get_mut("inserts").and_then(Value::as_object_mut) {
            inserts.remove(id);
        }
        let sends = bus.get_mut("room").and_then(|room| room.get_mut("sends"));
        if let Some(sends) = sends.and_then(Value::as_object_mut) {
            sends.remove(id);
        }
        let track = format!("/tracks/{id}/");
        let insert = format!("/hybridBus/inserts/{id}/");
        let send = format!("/hybridBus/room/sends/{id}");
        if let Some(touched) = bus.get_mut("touched").and_then(Value::as_array_mut) {
            touched.retain(|p| {
                !p.as_str()
                    .is_some_and(|p| p.starts_with(&track) || p.starts_with(&insert) || p == send)
            });
        }
    }
}

/// Lists `pointer` as edited by the user in a Hybrid Bus's `touched` (§4.8.13 H3), once.
pub(crate) fn touch(doc: &mut Value, pointer: &str) {
    let touched = doc
        .get_mut("hybridBus")
        .and_then(|bus| bus.get_mut("touched"));
    if let Some(touched) = touched.and_then(Value::as_array_mut) {
        if !touched.iter().any(|p| p == pointer) {
            touched.push(json!(pointer));
        }
    }
}

/// `hybrid_bus_create`: the bus for a project whose loop was loaded before there was one. Nothing
/// is written when there is a bus already.
///
/// # Errors
/// A user-facing message: no loop, or the project cannot be written.
pub fn ensure_bus(project: &Path) -> Result<(), String> {
    if read_document(project)?["hybridBus"].is_object() {
        return Ok(());
    }
    project::update(project, create_bus)
}

/// Creates the Hybrid Bus for a project that has a drum loop and no bus.
///
/// # Errors
/// A user-facing message (see [`ensure_bus`]).
#[tauri::command]
pub fn hybrid_bus_create(project_id: String) -> Result<(), String> {
    ensure_bus(&project_dir(&project_id)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drum_loop::tests::{self, new_loop, stem, with_loop};
    use crate::drum_loop::{add_loop, NO_LOOP};

    /// The §4.8.13 defaults: only Auto-Match (or the user) turns the room and the glue on.
    fn default_bus() -> Value {
        json!({
            "enabled": true,
            "members": ["no_drums", "aux-1"],
            "keyTrackId": "aux-1",
            "duckTargetIds": ["no_drums"],
            "inserts": { "aux-1": default_insert() },
            "duck": { "enabled": true, "depthDb": 1.5, "crossoverHz": 150, "releaseMs": 120,
                      "lookaheadMs": 5 },
            "room": { "enabled": false, "irId": "small-room-a",
                      "sends": { "no_drums": -18, "aux-1": -18 }, "returnDb": 0 },
            "glue": { "enabled": false, "thresholdDb": -18, "ratio": 2, "kneeDb": 6,
                      "attackMs": 20, "releaseMs": 200, "makeupDb": 0, "mixPct": 100 },
            "touched": [],
            "autoMatch": null,
        })
    }

    fn default_insert() -> Value {
        json!({
            "bandwidth": { "enabled": true, "freqHz": null, "slope": 24 },
            "tone": { "enabled": true, "lowGainDb": 0, "highGainDb": 0 },
            "autoGainDb": 0,
            "balanceDb": 0,
            "sat": { "enabled": true, "driveDb": 1.5, "mixPct": 20 },
        })
    }

    #[test]
    fn the_first_loop_creates_the_hybrid_bus_with_its_defaults() {
        assert_eq!(with_loop()["hybridBus"], default_bus());
    }

    #[test]
    fn a_new_bus_takes_the_ambience_beds_as_members_and_nothing_else_of_them() {
        let mut doc = tests::doc();
        doc["tracks"].as_array_mut().unwrap().extend([
            json!({ "id": "aux-rain", "kind": "aux" }),
            stem("vocals", false),
        ]);
        add_loop(&mut doc, &new_loop("aux-1", None)).unwrap();
        let bus = &doc["hybridBus"];
        assert_eq!(bus["members"], json!(["no_drums", "aux-1", "aux-rain"]));
        assert!(bus["inserts"].get("aux-rain").is_none());
        assert!(bus["room"]["sends"].get("aux-rain").is_none());
    }

    #[test]
    fn without_a_no_drums_track_nothing_is_ducked() {
        let mut doc = json!({ "tracks": [stem("drums.guide", true)], "hybridBus": null });
        add_loop(&mut doc, &new_loop("aux-1", None)).unwrap();
        let bus = &doc["hybridBus"];
        assert_eq!(bus["members"], json!(["aux-1"]));
        assert_eq!(bus["duckTargetIds"], json!([]));
        assert_eq!(bus["room"]["sends"], json!({ "aux-1": -18 }));
    }

    #[test]
    fn a_loop_loaded_over_a_bus_gets_the_default_insert_and_send_and_the_rest_stays() {
        let mut doc = with_loop();
        doc["hybridBus"]["glue"]["ratio"] = json!(3);
        doc["hybridBus"]["inserts"]["aux-1"]["balanceDb"] = json!(4);
        add_loop(&mut doc, &new_loop("aux-2", None)).unwrap();
        let bus = &doc["hybridBus"];
        assert_eq!(bus["keyTrackId"], "aux-2");
        assert_eq!(bus["members"], json!(["no_drums", "aux-2"]));
        assert_eq!(bus["inserts"], json!({ "aux-2": default_insert() }));
        assert_eq!(
            bus["room"]["sends"],
            json!({ "no_drums": -18, "aux-2": -18 })
        );
        assert_eq!(bus["glue"]["ratio"], 3);
    }

    #[test]
    fn a_bus_is_created_for_a_loop_that_was_loaded_before_there_was_one() {
        let mut doc = with_loop();
        doc["hybridBus"] = Value::Null;
        create_bus(&mut doc).unwrap();
        assert_eq!(doc["hybridBus"], default_bus());
        assert_eq!(create_bus(&mut tests::doc()).unwrap_err(), NO_LOOP);
    }

    #[test]
    fn replacing_or_clearing_the_loop_drops_the_match_that_describes_it() {
        let mut matched = with_loop();
        matched["hybridBus"]["autoMatch"] = json!({ "version": 1 });

        let mut replaced = matched.clone();
        add_loop(&mut replaced, &new_loop("aux-2", None)).unwrap();
        assert!(replaced["hybridBus"]["autoMatch"].is_null());

        let mut cleared = matched.clone();
        forget_in_bus(&mut cleared, "aux-1");
        assert!(cleared["hybridBus"]["autoMatch"].is_null());

        // A dropped stem is not what the match describes.
        forget_in_bus(&mut matched, NO_DRUMS);
        assert!(matched["hybridBus"]["autoMatch"].is_object());
    }
}
