//! The Rust port of `slash_commands.js`.
//!
//! Replace each `unimplemented!` with the port of the source function. Return `Err` where
//! the source throws or raises: the caller gets an error there too. After changing a
//! signature, run `rust-anything refresh` to regenerate the bindings. `rust-anything diff` checks
//! behavior against what the source recorded.

#![forbid(unsafe_code)]

/// Port of `buildForcedSkillToolCall` (`slash_commands.js:199`).
pub fn build_forced_skill_tool_call(
    command: serde_json::Value,
    plugin_skills: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let _ = (&command, &plugin_skills);
    unimplemented!("port `buildForcedSkillToolCall` from slash_commands.js")
}

/// Port of `isDatabaseSlashCommand` (`slash_commands.js:311`).
pub fn is_database_slash_command(command: serde_json::Value) -> Result<serde_json::Value, String> {
    let _ = &command;
    unimplemented!("port `isDatabaseSlashCommand` from slash_commands.js")
}

/// Port of `isSkillSlashCommand` (`slash_commands.js:315`).
pub fn is_skill_slash_command(command: serde_json::Value) -> Result<serde_json::Value, String> {
    let _ = &command;
    unimplemented!("port `isSkillSlashCommand` from slash_commands.js")
}

/// Port of `parseSlashCommand` (`slash_commands.js:109`).
pub fn parse_slash_command(
    message: serde_json::Value,
    plugin_commands: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let _ = (&message, &plugin_commands);
    unimplemented!("port `parseSlashCommand` from slash_commands.js")
}
