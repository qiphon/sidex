use serde_json::json;
use sidex_settings::{modify_jsonc, parse_jsonc};

const DOCUMENT: &str = r#"{
  // 团队工作区
  "[typescript]": {
    "editor.formatOnSave": true,
    "oxc.fmt.configPath": "/项目/配置.json",
  },
  "editor.formatOnSave": /* user */ true, // local
  "sidex.models.enabled": ["foo", /* ] */ "bar"],
}
"#;

#[test]
fn changing_a_top_level_setting_keeps_overrides_comments_and_formatting() {
    let updated = modify_jsonc(DOCUMENT, &["editor.formatOnSave"], &json!(false)).unwrap();
    assert_eq!(
        updated,
        DOCUMENT.replace("/* user */ true", "/* user */ false")
    );
    let models = modify_jsonc(DOCUMENT, &["sidex.models.enabled"], &json!(["baz"])).unwrap();
    assert_eq!(
        models,
        DOCUMENT.replace(r#"["foo", /* ] */ "bar"]"#, r#"["baz"]"#)
    );
}

#[test]
fn adding_a_setting_does_not_rewrite_existing_jsonc() {
    for original in [
        DOCUMENT,
        "{\r\n\t\"value\": 1 // keep me\r\n}\r\n",
        "{/* keep me */}",
        r#"{"label":"oxc.fmt.configPath"}"#,
    ] {
        let mut expected = parse_jsonc(original).unwrap();
        expected["oxc.fmt.configPath"] = json!("/项目/a.json");
        let updated =
            modify_jsonc(original, &["oxc.fmt.configPath"], &json!("/项目/a.json")).unwrap();
        assert_eq!(parse_jsonc(&updated).unwrap(), expected);
        if original.contains("keep me") {
            assert!(updated.contains("keep me"));
        }
        if original == DOCUMENT {
            assert!(updated.contains("// 团队工作区"));
            assert!(updated.contains("/* user */ true, // local"));
        }
        if original.contains("\r\n") {
            assert!(!updated.replace("\r\n", "").contains('\n'));
        }
    }
}

#[test]
fn escaped_and_duplicate_keys_target_only_the_effective_value() {
    let input = r#"{"key":"key", "k\u0065y": /* last */ 3 /* note */}"#;
    let updated = modify_jsonc(input, &["key"], &json!(4)).unwrap();
    assert_eq!(updated, input.replace('3', "4"));
    let nested = r#"{"order":1, "obj":{/* inside */ "order":2}}"#;
    assert_eq!(
        modify_jsonc(nested, &["obj", "order"], &json!(9)).unwrap(),
        nested.replace('2', "9")
    );
}

#[test]
fn refresh_and_native_update_use_latest_user_file_not_cached_values() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("settings.json");
    let mut settings = sidex_settings::Settings::new();
    std::fs::write(&file, r#"{"deleted":1,"editor.formatOnSave":true}"#).unwrap();
    settings.load_user(&file).unwrap();
    let updated = DOCUMENT.replace("/* user */ true", "/* user */ false");
    std::fs::write(&file, &updated).unwrap();
    settings.refresh_user(&file).unwrap();
    assert_eq!(settings.user_layer()["editor.formatOnSave"], false);
    assert_eq!(
        settings.user_layer()["[typescript]"]["editor.formatOnSave"],
        true
    );
    assert!(settings.user_layer().get("deleted").is_none());
    assert_eq!(std::fs::read_to_string(&file).unwrap(), updated);

    // Another window writes the document before a native settings control is used.
    let latest = updated.replace("配置.json", "新配置.json");
    std::fs::write(&file, &latest).unwrap();
    settings
        .update_user_file(&file, "sidex.models.enabled", &json!(["new"]))
        .unwrap();
    let saved = std::fs::read_to_string(&file).unwrap();
    assert_eq!(
        saved,
        latest.replace(r#"["foo", /* ] */ "bar"]"#, r#"["new"]"#)
    );
    assert_eq!(*settings.user_layer(), parse_jsonc(&saved).unwrap());
}

#[test]
fn malformed_settings_are_not_overwritten_and_missing_files_do_not_resurrect_old_entries() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("User/settings.json");
    let mut settings = sidex_settings::Settings::new();
    settings.update_user_file(&file, "old", &json!(1)).unwrap();
    for malformed in ["{ \"unfinished\": ", "[]"] {
        std::fs::write(&file, malformed).unwrap();
        assert!(settings.refresh_user(&file).is_err());
        assert!(settings.update_user_file(&file, "x", &json!(true)).is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), malformed);
        assert_eq!(settings.user_layer()["old"], 1);
    }
    std::fs::remove_file(&file).unwrap();
    settings.refresh_user(&file).unwrap();
    assert!(!file.exists());
    assert_eq!(*settings.user_layer(), json!({}));
    std::fs::write(&file, "\u{feff}// no keys yet").unwrap();
    settings
        .update_user_file(&file, "editor.formatOnSave", &json!(false))
        .unwrap();
    assert!(std::fs::read_to_string(&file)
        .unwrap()
        .starts_with("\u{feff}// no keys yet"));
    assert_eq!(settings.user_layer()["editor.formatOnSave"], false);
}

#[test]
fn unchanged_values_keep_inline_comments_and_invalid_settings_are_not_repaired_silently() {
    let models = json!(["foo", "bar"]);
    assert_eq!(
        modify_jsonc(DOCUMENT, &["sidex.models.enabled"], &models).unwrap(),
        DOCUMENT
    );
    assert!(modify_jsonc(r#"{"flag":"\q"}"#, &["flag"], &json!(true)).is_err());
}
