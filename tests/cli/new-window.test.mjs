import { test, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync, existsSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

// Compile the real CLI entry and parser with a workbench that stays alive until released.
test('shell launches return the terminal while the desktop keeps the requested project open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sidex-new-window-'));
  const project = join(dir, 'project with spaces');
  const launcher = join(dir, process.platform === 'win32' ? 'sidex.exe' : 'sidex');
  const shellCommand = join(dir, 'bin', 'sidex');
  const source = join(project, 'source.ts');
  const state = join(dir, 'opened');
  const release = join(dir, 'close');
  const done = join(dir, 'done');
  const detached = join(dir, 'detached');
  const focus = join(dir, 'focus');
  mkdirSync(project);
  writeFileSync(source, '');
  if (process.platform !== 'win32') {
    mkdirSync(join(dir, 'bin'));
    symlinkSync(launcher, shellCommand);
  }
  try {
    const fixture = join(dir, 'desktop.rs');
    writeFileSync(fixture, `pub mod cli {
      #[path = ${JSON.stringify(resolve('src-tauri/src/cli/args.rs'))}] pub mod args;
      pub fn install_shell_command() -> Result<String,String> { unreachable!() }
      pub fn uninstall_shell_command() -> Result<bool,String> { unreachable!() }
      pub fn start_or_forward(action: args::Action, desktop_child: bool) -> Result<Option<()>,String> {
        assert!(desktop_child, "CLI should reuse the caller environment");
        let opened = match action {
          args::Action::NewWindow(target) => target.map(|t| t.path.display().to_string()).unwrap_or_default(),
          args::Action::Open(target) => format!("open:{}:{:?}:{:?}", target.path.display(), target.line, target.column),
          args::Action::Add(target) => format!("add:{}", target.path.display()),
          args::Action::Start => "start".to_string(),
          _ => panic!("unexpected action"),
        };
        let path = std::path::PathBuf::from(std::env::var_os("OPENED").unwrap());
        let tmp = path.with_extension("tmp");
        std::fs::write(&tmp, opened).unwrap();
        std::fs::rename(tmp, path).unwrap();
        Ok(Some(()))
      }
    }
    #[cfg(unix)] extern "C" { pub fn setsid() -> i32; fn getsid(pid: i32) -> i32; }
    pub fn run() { run_with_startup_focus(false); }
    pub fn run_with_startup_focus(focus: bool) {
      if focus { std::fs::write(std::env::var_os("FOCUS").unwrap(), "").unwrap(); }
      eprintln!("desktop startup");
      #[cfg(unix)]
      if unsafe { getsid(0) } == std::process::id() as i32 {
        std::fs::write(std::env::var_os("DETACHED").unwrap(), "").unwrap();
      }
      let close = std::path::PathBuf::from(std::env::var_os("CLOSE").unwrap());
      for _ in 0..500 {
        if close.exists() { std::fs::write(close.with_file_name("done"), "").unwrap(); return; }
        std::thread::sleep(std::time::Duration::from_millis(20));
      }
    }`);
    const lib = join(dir, 'libfixture.rlib');
    const env = { ...process.env, CARGO_PKG_VERSION: '0.0.0', OPENED: state, CLOSE: release, DETACHED: detached, FOCUS: focus };
    for (const args of [
      ['--crate-type=rlib', fixture, '-o', lib],
      ['src-tauri/src/main.rs', '--extern', 'sidex_lib=' + lib, '--extern', 'libc=' + lib, '-o', launcher],
    ]) {
      const build = Bun.spawnSync(['rustc', '--edition=2021', ...args], { env });
      if (build.exitCode !== 0) throw new Error(build.stderr.toString());
    }
    const cases = [
      [launcher, ['-n', '../project with spaces'], realpathSync(project)],
      [launcher, ['--new-window'], ''],
      [launcher, ['.'], `open:${realpathSync(project)}:None:None`],
      [launcher, ['-g', 'source.ts:12:3'], `open:${realpathSync(source)}:Some(12):Some(3)`],
      [launcher, ['--add', '.'], `add:${realpathSync(project)}`],
    ];
    if (process.platform !== 'win32') cases.push([shellCommand, [], 'start']);
    for (const [binary, args, expected] of cases) {
      rmSync(done, { force: true });
      rmSync(detached, { force: true });
      rmSync(focus, { force: true });
      rmSync(state, { force: true });
      rmSync(release, { force: true });
      const proc = Bun.spawn([binary, ...args], { cwd: project, env, stdout: 'pipe', stderr: 'pipe' });
      try {
        const completed = await Promise.race([
          Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]),
          Bun.sleep(2000).then(() => 'terminal still occupied'),
        ]);
        expect(completed).toEqual([0, '', '']);
        for (let i = 0; i < 100 && !existsSync(state); i++) await Bun.sleep(20);
        const opened = readFileSync(state, 'utf8');
        expect(opened).toBe(expected);
        if (process.platform !== 'win32') {
          for (let i = 0; i < 100 && !existsSync(detached); i++) await Bun.sleep(20);
          expect(existsSync(detached)).toBe(true);
        }
      } finally {
        writeFileSync(release, '');
        await proc.exited;
        for (let i = 0; i < 100 && !existsSync(done); i++) await Bun.sleep(20);
        expect(existsSync(done)).toBe(true);
      }
      expect(existsSync(focus)).toBe(true);
    }
    const invalid = Bun.spawnSync([launcher, '-n', 'missing'], { cwd: project, env });
    expect(invalid.exitCode).toBe(2);
    expect(invalid.stderr.toString()).toContain('[SideX-CLI]');
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}, 20000);

// Use a fresh single-threaded process for each environment. The fixture shell never
// reads the developer's login profile, including when the test runs on macOS.
test.skipIf(process.platform === 'win32')('only desktop launches with a usable CLI environment skip login shell discovery', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sidex-shell-path-'));
  try {
    const source = join(dir, 'fixture.rs');
    const fixture = join(dir, 'fixture');
    const shell = join(dir, 'shell');
    const marker = join(dir, 'shell-ran');
    writeFileSync(source, `
      mod startup {
        pub fn managed<T>(name: &str, f: impl FnOnce() -> T) -> T {
          assert_eq!(name, "macos-shell-path");
          f()
        }
      }
      #[path = ${JSON.stringify(resolve('src-tauri/src/cli/macos_path.rs'))}] mod macos_path;
      fn main() {
        macos_path::prepare(std::env::args().nth(1).unwrap() == "cli");
        println!("{}", std::env::var("PATH").unwrap_or_default());
      }
    `);
    writeFileSync(shell, `#!/bin/sh
      test "$1" = "-ilc" || exit 2
      : > "$MARKER"
      echo "startup banner"
      export PATH="/opt/custom tools:/opt/homebrew/bin:/usr/bin:/bin"
      eval "$2"
      exit "$STATUS"
    `, { mode: 0o700 });
    const build = Bun.spawnSync(['rustc', '--edition=2021', source, '-o', fixture]);
    expect(build.exitCode, build.stderr.toString()).toBe(0);
    const run = (origin, path, status = '0') => {
      rmSync(marker, { force: true });
      const proc = Bun.spawnSync([fixture, origin], {
        env: { PATH: path, SHELL: shell, MARKER: marker, STATUS: status },
      });
      expect(proc.exitCode, proc.stderr.toString()).toBe(0);
      return [proc.stdout.toString().trim(), existsSync(marker)];
    };
    const custom = '/Users/example/.nvm/current/bin:/usr/bin:/bin';
    const login = '/opt/custom tools:/opt/homebrew/bin:/usr/bin:/bin';
    expect(run('cli', custom)).toEqual([custom, false]);
    expect(run('gui', '/usr/bin:/bin')).toEqual([login, true]);
    expect(run('cli', '/usr/bin:/bin')).toEqual([login, true]);
    expect(run('gui', custom)).toEqual([login + ':/Users/example/.nvm/current/bin', true]);
    expect(run('cli', '')).toEqual([login, true]);
    expect(run('cli', './bin')).toEqual([login, true]);
    expect(run('gui', '/usr/bin:/bin', '1')).toEqual(['/usr/bin:/bin', true]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
