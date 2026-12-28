// Only stub the native boundary. The workbench creates, serializes and restores its own editors.
export function installDesktop({ folder, files, launches, content = 'sample\n' }) {
  let bytes = new TextEncoder().encode(content);
  const invoke = async (command, args = {}, options = {}) => {
    if (command.startsWith('git_') && window.gitInvoke) return window.gitInvoke(command, args);
    const directory = args.path === folder || args.path === '/data';
    const file = files.includes(args.path);
    switch (command) {
      case 'take_cli_launch': return launches.shift() ?? null;
      case 'storage_get': return localStorage.getItem(args.key);
      case 'storage_set': return localStorage.setItem(args.key, args.value);
      case 'storage_delete': return localStorage.removeItem(args.key);
      case 'get_user_data_dir': return '/data';
      case 'exists': return directory || file;
      case 'stat':
        if (!directory && !file) throw Error('ENOENT');
        return { is_dir: directory, is_file: file, size: bytes.length, modified: 1700000000, created: 1700000000 };
      case 'read_dir': case 'git_find_repos': return [];
      case 'write_file_binary':
        if (window.saveTestFile && files.includes(decodeURIComponent(options.headers?.['x-sidex-path'] ?? ''))) {
          bytes = new Uint8Array(args);
          await window.saveTestFile([...bytes]);
        }
        return;
      case 'read_file_chunk': case 'read_file_binary':
        if (!file) throw Error('ENOENT');
        return bytes.slice(args.offset || 0).buffer;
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
