import { test, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

// Compile the real CLI entry and parser with a workbench that stays alive until released.
test('new-window returns the terminal while the desktop process keeps the requested project open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sidex-new-window-'));
  const project = join(dir, 'project with spaces');
  const launcher = join(dir, process.platform === 'win32' ? 'sidex.exe' : 'sidex');
  const state = join(dir, 'opened');
  const release = join(dir, 'close');
  const done = join(dir, 'done');
  mkdirSync(project);
  try {
    const fixture = join(dir, 'desktop.rs');
    writeFileSync(fixture, `pub mod cli {
      #[path = ${JSON.stringify(resolve('src-tauri/src/cli/args.rs'))}] pub mod args;
      pub fn install_shell_command() -> Result<String,String> { unreachable!() }
      pub fn uninstall_shell_command() -> Result<bool,String> { unreachable!() }
      pub fn start_or_forward(action: args::Action) -> Result<Option<()>,String> {
        let args::Action::NewWindow(target) = action else { panic!("unexpected action") };
        let path = target.map(|t| t.path.display().to_string()).unwrap_or_default();
        std::fs::write(std::env::var_os("OPENED").unwrap(), path).unwrap();
        Ok(Some(()))
      }
    }
    #[cfg(unix)] extern "C" { pub fn setsid() -> i32; }
    pub fn run() {
      eprintln!("desktop startup");
      let close = std::path::PathBuf::from(std::env::var_os("CLOSE").unwrap());
      for _ in 0..500 {
        if close.exists() { std::fs::write(close.with_file_name("done"), "").unwrap(); return; }
        std::thread::sleep(std::time::Duration::from_millis(20));
      }
    }`);
    const lib = join(dir, 'libfixture.rlib');
    const env = { ...process.env, CARGO_PKG_VERSION: '0.0.0', OPENED: state, CLOSE: release };
    for (const args of [
      ['--crate-type=rlib', fixture, '-o', lib],
      ['src-tauri/src/main.rs', '--extern', 'sidex_lib=' + lib, '--extern', 'libc=' + lib, '-o', launcher],
    ]) {
      const build = Bun.spawnSync(['rustc', '--edition=2021', ...args], { env });
      if (build.exitCode !== 0) throw new Error(build.stderr.toString());
    }
    for (const args of [['-n', '../project with spaces'], ['--new-window']]) {
      rmSync(done, { force: true });
      rmSync(state, { force: true });
      rmSync(release, { force: true });
      const proc = Bun.spawn([launcher, ...args], { cwd: project, env, stdout: 'pipe', stderr: 'pipe' });
      try {
        const completed = await Promise.race([
          Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]),
          Bun.sleep(2000).then(() => 'terminal still occupied'),
        ]);
        expect(completed).toEqual([0, '', '']);
        for (let i = 0; i < 100 && !existsSync(state); i++) await Bun.sleep(20);
        const opened = readFileSync(state, 'utf8');
        if (args.length === 2) expect(realpathSync(opened)).toBe(realpathSync(project));
        else expect(opened).toBe('');
      } finally {
        writeFileSync(release, '');
        await proc.exited;
        for (let i = 0; i < 100 && !existsSync(done); i++) await Bun.sleep(20);
        expect(existsSync(done)).toBe(true);
      }
    }
    const invalid = Bun.spawnSync([launcher, '-n', 'missing'], { cwd: project, env });
    expect(invalid.exitCode).toBe(2);
    expect(invalid.stderr.toString()).toContain('[SideX-CLI]');
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}, 20000);
