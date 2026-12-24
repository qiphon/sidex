"""Package Linux-built Darwin slices using the same resource list as Tauri."""
import json
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile

TAURI = Path('src-tauri')
TARGETS = {'aarch64-apple-darwin': ('arm64', 'arm64'), 'x86_64-apple-darwin': ('x86_64', 'x64')}
UNIVERSAL = 'universal-apple-darwin'


def require_arch(path, *expected):
    archs = subprocess.check_output(['llvm-lipo', '-archs', path], text=True).split()
    if sorted(archs) != sorted(expected):
        raise ValueError(f'{path}: expected {expected}, got {archs}')
    path.chmod(0o755)


def copy_resources(config, resources, targets):
    for pattern in config['bundle']['resources']:
        files = [path for path in TAURI.glob(pattern) if path.is_file()]
        if not files:
            raise FileNotFoundError(pattern)
        for src in files:
            rel = src.relative_to(TAURI)
            if rel.parts[0] == 'ai-server' or src.name == 'BUILD_RESOURCE_NOTICE.txt':
                continue
            if rel.parts[:2] == ('extension-host', 'runtime'):
                if rel.parts[2] not in {f'darwin-{TARGETS[t][1]}' for t in targets}:
                    continue
            dest = resources / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dest)

    for target in targets:
        cpu, folder = TARGETS[target]
        server = resources / 'ai-server' / f'darwin-{folder}' / 'sidex-server'
        server.parent.mkdir(parents=True)
        shutil.copyfile(Path('slices') / target / 'sidex-server', server)
        runtime = resources / 'extension-host' / 'runtime' / f'darwin-{folder}'
        for binary in (server, runtime / 'bun/bin/bun', runtime / 'tsrs/tsrs'):
            require_arch(binary, cpu)


def bundle(config, app, targets):
    contents = app / 'Contents'
    executable = contents / 'MacOS/SideX'
    executable.parent.mkdir(parents=True)
    resources = contents / 'Resources'
    resources.mkdir()
    copy_resources(config, resources, targets)
    shutil.copyfile(TAURI / 'icons/icon.icns', resources / 'icon.icns')
    mac = config['bundle']['macOS']
    info = plistlib.loads((TAURI / mac['infoPlist']).read_bytes())
    schemes = config['plugins']['deep-link']['desktop']['schemes']
    info.update(CFBundleIdentifier=config['identifier'], CFBundleName=config['productName'],
                CFBundleDisplayName=config['productName'], CFBundleExecutable=executable.name,
                CFBundleVersion=config['version'], CFBundleShortVersionString=config['version'],
                CFBundleIconFile='icon.icns', CFBundlePackageType='APPL', CFBundleInfoDictionaryVersion='6.0',
                CFBundleURLTypes=[{'CFBundleURLSchemes': [s.removesuffix('://') for s in schemes]}],
                LSApplicationCategoryType='public.app-category.developer-tools',
                LSMinimumSystemVersion=mac['minimumSystemVersion'], NSHighResolutionCapable=True)
    (contents / 'Info.plist').write_bytes(plistlib.dumps(info))
    binaries = [Path('slices') / target / 'SideX' for target in targets]
    if len(binaries) == 1:
        shutil.copyfile(binaries[0], executable)
    else:
        subprocess.run(['llvm-lipo', '-create', *binaries, '-output', executable], check=True)
    executable.chmod(0o755)
    subprocess.run(['rcodesign', 'sign', '--entitlements-xml-file', TAURI / mac['entitlements'], app], check=True)
    require_arch(executable, *(TARGETS[t][0] for t in targets))
    if not (contents / '_CodeSignature/CodeResources').stat().st_size:
        raise ValueError('Missing resource signature')


def package(target):
    config = json.loads((TAURI / 'tauri.conf.json').read_text())
    targets = list(TARGETS) if target == UNIVERSAL else [target]
    label = 'universal' if target == UNIVERSAL else TARGETS[target][1]
    output = Path('target') / target / 'release/bundle'
    (output / 'dmg').mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as temp:
        volume = Path(temp) / 'volume'
        app = volume / 'SideX.app'
        bundle(config, app, targets)
        if target == UNIVERSAL:
            (output / 'macos').mkdir(exist_ok=True)
            subprocess.run(['tar', '-czf', output / 'macos/SideX.app.tar.gz', '-C', volume, app.name], check=True)
        (volume / 'Applications').symlink_to('/Applications')
        raw = Path(temp) / 'volume.iso'
        image = output / 'dmg' / f"SideX_{config['version']}_{label}.dmg"
        subprocess.run(['genisoimage', '-quiet', '-R', '-D', '-l', '-no-pad', '-V', 'SideX',
                        '-o', raw, volume], check=True)
        subprocess.run(['dmg', raw, image], check=True)
        with image.open('rb') as stream:
            stream.seek(-512, 2)
            if stream.read(4) != b'koly':
                raise ValueError('Invalid DMG footer')


if __name__ == '__main__':
    package(sys.argv[1])
