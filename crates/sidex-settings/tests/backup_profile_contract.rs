use serde_json::json;
use sidex_settings::backup::runtime::{BackupRuntime,Vault};

struct NoVault;
impl Vault for NoVault {
    fn get(&self,_:&str)->Result<Option<String>,String>{Err("not authorized".into())}
    fn set(&self,_:&str,_:&str)->Result<(),String>{Err("not authorized".into())}
    fn delete(&self,_:&str)->Result<(),String>{Ok(())}
}
#[test]
fn explicit_display_name_and_portable_preferences_are_collected_from_user_layer() {
    let root=std::env::temp_dir().join(format!("sidex-profile-backup-{}",rand::random::<u128>()));
    std::fs::create_dir_all(root.join("UserData/User")).unwrap();
    std::fs::write(root.join("UserData/User/settings.json"),r#"{"editor.tabSize": 4, "editor.wordWrap": "on", "editor.formatOnSave": true, "sidex.ai.apiKey":"private","terminal.integrated.cwd":"/private"}"#).unwrap();
    std::fs::write(root.join("UserData/User/keybindings.json"),r#"[{"key":"ctrl+s","command":"workbench.action.files.save"},{"key":"ctrl+t","command":"workbench.action.terminal.sendSequence","args":{"text":"private"}},{"key":"ctrl+k","command":"editor.action.formatDocument","when":"editorTextFocus"}]"#).unwrap();
    let mut runtime=BackupRuntime::new(root.clone(),Box::new(NoVault));
    runtime.set_profile_name("Alice").unwrap();
    let snap=runtime.portable_snapshot().unwrap();
    assert_eq!(snap["profile"]["name"],"Alice");
    assert_eq!(snap["settings"],json!({"editor.tabSize":4,"editor.wordWrap":"on","editor.formatOnSave":true}));
    assert_eq!(snap["keybindings"],json!([{"key":"ctrl+s","command":"workbench.action.files.save"},{"key":"ctrl+k","command":"editor.action.formatDocument","when":"editorTextFocus"}]));
    let saved=std::fs::read_to_string(root.join("UserData/User/settings.json")).unwrap();
    assert!(saved.contains("private"));
    assert!(runtime.set_profile_name(&"x".repeat(257)).is_err());
    std::fs::remove_dir_all(root).unwrap();
}
