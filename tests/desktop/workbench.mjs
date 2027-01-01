// Only stub the native boundary. The workbench creates, serializes and restores its own editors.
export function installDesktop({ folder, files, launches, content = 'sample\n' }) {
  let bytes = new TextEncoder().encode(content);
  let settingsBytes;
  const invoke = async (command, args = {}, options = {}) => {
    if (command.startsWith('git_') && window.gitInvoke) return window.gitInvoke(command, args);
    const directory = args.path === folder || args.path === '/data';
    const file = files.includes(args.path);
    // Keep the profile document independent from the sample source buffer.
    const settingsPath = '/data/User/settings.json';
    const settings = file && args.path === settingsPath && ['stat', 'read_file_chunk', 'read_file_binary'].includes(command);
    if (settings && !settingsBytes) {
      const snapshot = await window.__TAURI_INTERNALS__.invoke('settings_get', { section: null, scope: 'user' });
      settingsBytes = new TextEncoder().encode(JSON.stringify(snapshot ?? {}));
    }
    const data = settings ? settingsBytes : bytes;
    switch (command) {
      case 'take_cli_launch': return launches.shift() ?? null;
      case 'storage_get': return localStorage.getItem(args.key);
      case 'storage_set': return localStorage.setItem(args.key, args.value);
      case 'storage_delete': return localStorage.removeItem(args.key);
      case 'get_user_data_dir': return '/data';
      case 'exists': return directory || file;
      case 'stat_many':
        return Promise.all(args.paths.map(async path => {
          try { return { Ok: await window.__TAURI_INTERNALS__.invoke('stat', { path }) }; }
          catch { return { Err: 'ENOENT' }; }
        }));
      case 'stat':
        if (!directory && !file) throw Error('ENOENT');
        return { is_dir: directory, is_file: file, size: data.length, modified: 1700000000, created: 1700000000 };
      case 'read_dir': case 'git_find_repos': return [];
      case 'write_file_binary':
        if (window.saveTestFile && files.includes(decodeURIComponent(options.headers?.['x-sidex-path'] ?? ''))) {
          const written = new Uint8Array(args);
          if (decodeURIComponent(options.headers['x-sidex-path']) === settingsPath) settingsBytes = written;
          else bytes = written;
          await window.saveTestFile([...written]);
        }
        return;
      case 'read_file_chunk': case 'read_file_binary':
        if (!file) throw Error('ENOENT');
        return data.slice(args.offset || 0).buffer;
      case 'plugin:event|listen': case 'watch_start': return 1;
      case 'extension_platform_bootstrap': return new Promise(() => {});
      default: return null;
    }
  };
  window.__TAURI_INTERNALS__ = {
    invoke, transformCallback: () => 1, unregisterCallback() {}, convertFileSrc: s => s,
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } }
  };
}
