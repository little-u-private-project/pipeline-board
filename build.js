// Builds Pipeline Board as single-file apps for Windows and macOS. Run from this folder:  bun build.js
// Output goes to dist/: PipelineBoard-windows.zip and PipelineBoard-mac.zip (both Apple CPU builds plus a launcher),
// ready to hand out, next to the unzipped files.
// Bun downloads the runtime for each target on first use.
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const out = path.join(__dirname, 'dist');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'mac'), { recursive: true });

const targets = [
  // No console window on Windows: the app opens the browser itself, and Settings has a Quit button.
  ['bun-windows-x64', 'PipelineBoard.exe', ['--windows-hide-console']],
  ['bun-darwin-arm64', 'mac/PipelineBoard-arm64', []],
  ['bun-darwin-x64', 'mac/PipelineBoard-intel', []],
];
for (const [target, file, extra] of targets) {
  console.log(`Building ${file} (${target})…`);
  const r = spawnSync(process.execPath, ['build', 'app.js', '--compile', '--minify', `--target=${target}`, ...extra,
    '--outfile', path.join(out, file)], { cwd: __dirname, stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
const read = (f) => fs.readFileSync(path.join(__dirname, f));
const launcher = Buffer.from(read('mac/Open Pipeline Board.command').toString().replace(/\r\n/g, '\n')); // bash chokes on CRLF
const readme = read('README.md');
const built = (f) => fs.readFileSync(path.join(out, f));

// A real double-clickable .app (Dock/Spotlight/Launchpad), no Terminal window — same unsigned-binary dance as the
// .command launcher (de-quarantine + ad-hoc codesign), just run once per binary instead of on every launch.
if (process.platform === 'darwin') {
  const appDir = path.join(out, 'mac', 'Pipeline Board.app');
  const macOS = path.join(appDir, 'Contents', 'MacOS');
  const resources = path.join(appDir, 'Contents', 'Resources');
  fs.mkdirSync(macOS, { recursive: true });
  fs.mkdirSync(resources, { recursive: true });
  fs.writeFileSync(path.join(appDir, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Pipeline Board</string>
  <key>CFBundleIdentifier</key><string>com.littleusagi.pipelineboard</string>
  <key>CFBundleVersion</key><string>1.0</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>PipelineBoard</string>
  <key>LSUIElement</key><true/>
</dict></plist>
`);
  fs.copyFileSync(path.join(out, 'mac/PipelineBoard-arm64'), path.join(resources, 'PipelineBoard-arm64'));
  fs.copyFileSync(path.join(out, 'mac/PipelineBoard-intel'), path.join(resources, 'PipelineBoard-intel'));
  const launcherBin = path.join(macOS, 'PipelineBoard');
  fs.writeFileSync(launcherBin, `#!/bin/bash
DIR="$(cd "$(dirname "$0")/../Resources" && pwd)"
BIN="$DIR/PipelineBoard-$([ "$(uname -m)" = "arm64" ] && echo arm64 || echo intel)"
xattr -dr com.apple.quarantine "$DIR" 2>/dev/null
chmod +x "$BIN"
codesign --force --sign - "$BIN" 2>/dev/null
exec "$BIN"
`);
  fs.chmodSync(launcherBin, 0o755);
  fs.chmodSync(path.join(resources, 'PipelineBoard-arm64'), 0o755);
  fs.chmodSync(path.join(resources, 'PipelineBoard-intel'), 0o755);
  spawnSync('xattr', ['-dr', 'com.apple.quarantine', appDir]);
  spawnSync('codesign', ['--force', '--deep', '--sign', '-', appDir]);
  console.log(`Built ${appDir} — double-click to run, no Terminal window.`);
}

// Zips are written by hand because the usual Windows zip tools drop the Unix "executable" bit,
// and without it macOS refuses to run the launcher and the binaries after unzipping.
zip(path.join(out, 'PipelineBoard-windows.zip'), [
  ['PipelineBoard/PipelineBoard.exe', built('PipelineBoard.exe'), 0o644],
  ['PipelineBoard/README.md', readme, 0o644],
]);
zip(path.join(out, 'PipelineBoard-mac.zip'), [
  ['PipelineBoard/mac/Open Pipeline Board.command', launcher, 0o755],
  ['PipelineBoard/mac/PipelineBoard-arm64', built('mac/PipelineBoard-arm64'), 0o755],
  ['PipelineBoard/mac/PipelineBoard-intel', built('mac/PipelineBoard-intel'), 0o755],
  ['PipelineBoard/README.md', readme, 0o644],
]);
console.log(`Done: ${out}`);

function zip(file, entries) {
  const zlib = require('zlib');
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
    return n >>> 0;
  });
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, data, mode] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const packed = zlib.deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0800, 6); head.writeUInt16LE(8, 8);
    head.writeUInt16LE(0, 10); head.writeUInt16LE(0x21, 12); // 1980-01-01
    head.writeUInt32LE(crc, 14); head.writeUInt32LE(packed.length, 18); head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(nameBuf.length, 26); head.writeUInt16LE(0, 28);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE((3 << 8) | 20, 4); // made by Unix, so the mode below is honoured
    cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8); cen.writeUInt16LE(8, 10); cen.writeUInt16LE(0, 12); cen.writeUInt16LE(0x21, 14);
    cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(packed.length, 20); cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28); cen.writeUInt32LE(((0o100000 | mode) << 16) >>> 0, 38); cen.writeUInt32LE(offset, 42);
    locals.push(head, nameBuf, packed);
    centrals.push(cen, nameBuf);
    offset += head.length + nameBuf.length + packed.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  fs.writeFileSync(file, Buffer.concat([...locals, cd, end]));
}
