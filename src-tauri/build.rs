fn main() {
    // The app's name on screen has one home: `productName` (SPEC.md §5.1).
    println!("cargo:rerun-if-changed=tauri.conf.json");
    let conf = std::fs::read_to_string("tauri.conf.json").expect("tauri.conf.json is readable");
    let conf: serde_json::Value = serde_json::from_str(&conf).expect("tauri.conf.json is JSON");
    let name = conf["productName"].as_str().expect("a productName");
    println!("cargo:rustc-env=APP_NAME={name}");

    tauri_build::build()
}
