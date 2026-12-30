use sidex_settings::customizations::{HookDocument, Kind, Locations};
use std::fs;

#[test]
fn user_locations_persist_independently_and_reset_without_moving_files() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("app/customization-locations.json");
    let rules = dir.path().join("我的 规则");
    let skills = dir.path().join("skills");
    let hooks = dir.path().join("custom hooks.json");
    fs::create_dir(&rules).unwrap();
    fs::create_dir(&skills).unwrap();
    let content = r#"{"hooks":[{"name":"Check","events":["after_edit"],"builtin":"auto_format","enabled":false}]}"#;
    fs::write(&hooks, content).unwrap();
    assert_eq!(Locations::load(&file).unwrap(), Locations::default());
    for (kind, path) in [
        (Kind::Rules, &rules),
        (Kind::Skills, &skills),
        (Kind::Hooks, &hooks),
    ] {
        Locations::set(&file, kind, Some(path.clone())).unwrap();
    }
    let saved = Locations::load(&file).unwrap();
    assert_eq!(saved.rules.as_ref(), Some(&rules));
    assert_eq!(saved.skills.as_ref(), Some(&skills));
    assert_eq!(saved.hooks.as_ref(), Some(&hooks));
    assert_eq!(
        HookDocument::read(&hooks).unwrap().hooks[0]["name"],
        "Check"
    );
    Locations::set(&file, Kind::Hooks, None).unwrap();
    assert_eq!(
        Locations::load(&file).unwrap(),
        Locations {
            hooks: None,
            ..saved
        }
    );
    assert_eq!(fs::read_to_string(&hooks).unwrap(), content);
}

#[test]
fn bad_targets_and_invalid_data_never_replace_saved_locations() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("customization-locations.json");
    let invalid = dir.path().join("bad.json");
    fs::write(&invalid, "{}").unwrap();
    Locations::set(&file, Kind::Rules, Some(dir.path().into())).unwrap();
    let before = fs::read(&file).unwrap();
    for (kind, path) in [
        (Kind::Rules, invalid.clone()),
        (Kind::Skills, "relative".into()),
        (Kind::Hooks, dir.path().into()),
        (Kind::Hooks, invalid),
    ] {
        assert!(Locations::set(&file, kind, Some(path)).is_err());
    }
    assert_eq!(fs::read(&file).unwrap(), before);
    fs::write(&file, "{").unwrap();
    assert!(Locations::set(&file, Kind::Skills, None).is_err());
    assert_eq!(fs::read_to_string(&file).unwrap(), "{");
}

#[test]
fn mixed_hooks_round_trip_without_losing_agent_fields_and_bad_actions_are_rejected() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("custom.json");
    let data = serde_json::json!({
        "notes": "preserve",
        "hooks": [
            {"name":"desktop","event":"after_file_edit","action":{"type":"reject","reason":"Check"},"enabled":true},
            {"name":"agent","events":["after_edit"],"builtin":"auto_format","priority":9}
        ]
    });
    fs::write(&file, data.to_string()).unwrap();
    let mut doc = HookDocument::read(&file).unwrap();
    doc.hooks[0]["enabled"] = false.into();
    doc.save(&file).unwrap();
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    assert_eq!(saved["notes"], "preserve");
    assert_eq!(saved["hooks"][1], data["hooks"][1]);
    assert_eq!(saved["hooks"][0]["enabled"], false);

    let mut malformed = data;
    malformed["hooks"][0]["action"] = serde_json::json!({});
    fs::write(&file, malformed.to_string()).unwrap();
    assert!(HookDocument::read(&file).is_err());
}
