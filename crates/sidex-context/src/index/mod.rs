pub mod incremental;
pub mod merkle;
pub mod watcher;

// Keep initial parsing, incremental hashing and watcher events in sync.
pub(crate) const SKIP_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    "target",
    "dist",
    "build",
    "out",
    "__pycache__",
    ".venv",
    "vendor",
    ".next",
];
