//! What an exported file is called (SPEC §4.7.5): "Title - Artist.wav", without what Finder or
//! another system refuses in a name.

use serde_json::Value;

/// Refused by macOS, Windows or a file server. Control characters go too.
const REFUSED: [char; 9] = ['/', '\\', ':', '*', '?', '"', '<', '>', '|'];
/// Names Windows keeps for devices, with any extension.
const DEVICES: [&str; 4] = ["con", "prn", "aux", "nul"];
/// In bytes of UTF-8. A file system takes 255; the rest is for " (Stems)", a number and what
/// follows it.
const LONGEST: usize = 180;

/// `text` as a name, or `None` when nothing is left of it.
#[must_use]
pub fn clean(text: &str) -> Option<String> {
    let mut name: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .map(|c| if REFUSED.contains(&c) { '_' } else { c })
        .collect();
    let mut end = name.len().min(LONGEST);
    while !name.is_char_boundary(end) {
        end -= 1;
    }
    name.truncate(end);
    // A dot in front hides the file; Windows drops a dot or a space at the end.
    let name = name
        .trim_start_matches(|c: char| c == '.' || c.is_whitespace())
        .trim_end_matches(|c: char| c == '.' || c.is_whitespace());
    let first = name.split('.').next().unwrap_or_default().to_lowercase();
    let port = ["com", "lpt"].iter().any(|p| {
        first
            .strip_prefix(p)
            .is_some_and(|n| n.len() == 1 && n.chars().all(|c| c.is_ascii_digit()))
    });
    if name.chars().all(|c| c == '_') {
        None
    } else if port || DEVICES.contains(&first.as_str()) {
        Some(format!("_{name}"))
    } else {
        Some(name.to_owned())
    }
}

/// "Title - Artist". Without a title, the song's name stands for it; without an artist there is
/// only the title.
#[must_use]
pub fn of(doc: &Value) -> String {
    let filled = |v: &Value| v.as_str().map(str::trim).unwrap_or_default().to_owned();
    let title = Some(filled(&doc["export"]["title"]))
        .filter(|t| clean(t).is_some())
        .unwrap_or_else(|| filled(&doc["name"]));
    let artist = filled(&doc["export"]["artist"]);
    let whole = if clean(&artist).is_none() {
        title
    } else {
        format!("{title} - {artist}")
    };
    clean(&whole).unwrap_or_else(|| "Song".to_owned())
}

/// What the files of `doc` will be called, without their endings, for the Export screen; `doc` need
/// not be saved.
#[tauri::command]
#[must_use]
#[allow(clippy::needless_pass_by_value)]
pub fn export_name(doc: Value) -> String {
    of(&doc)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn named(name: &str, title: &str, artist: &str) -> String {
        of(&json!({ "name": name, "export": { "title": title, "artist": artist } }))
    }

    #[test]
    fn a_song_is_called_by_its_title_and_artist() {
        assert_eq!(named("demo", "9 AM", "Demo Artist"), "9 AM - Demo Artist");
        assert_eq!(named("demo", " 9 AM ", " "), "9 AM");
        assert_eq!(named("demo", "", "Demo Artist"), "demo - Demo Artist");
        assert_eq!(named("demo", "", ""), "demo");
        assert_eq!(named("demo", "///", ""), "demo");
        assert_eq!(named("..", "", ""), "Song");
        assert_eq!(named("demo", "ארבע", "Zoë"), "ארבע - Zoë");
    }

    #[test]
    fn a_name_has_nothing_that_a_system_refuses() {
        for (text, name) in [
            ("AC/DC: Live?", "AC_DC_ Live_"),
            ("../../etc/passwd", "_.._etc_passwd"),
            (".hidden", "hidden"),
            ("The End...", "The End"),
            ("a\nb\0c", "a b c"),
            ("CON", "_CON"),
            ("com1.take", "_com1.take"),
            ("Contact", "Contact"),
        ] {
            assert_eq!(clean(text).as_deref(), Some(name), "{text:?}");
        }
        assert_eq!(clean(" .. "), None);
        assert_eq!(clean(""), None);
    }

    #[test]
    fn a_long_name_is_cut_between_letters() {
        let name = clean(&"é€".repeat(200)).unwrap();
        assert!(name.len() <= LONGEST && name.len() > LONGEST - 5);
    }
}
