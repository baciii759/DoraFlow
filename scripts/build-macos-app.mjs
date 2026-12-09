import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const distDir = path.join(rootDir, 'dist');
const appBundle = path.join(distDir, 'DoraFlow.app');
const contentsDir = path.join(appBundle, 'Contents');
const macosDir = path.join(contentsDir, 'MacOS');
const resourcesDir = path.join(contentsDir, 'Resources');
const bundledAppDir = path.join(resourcesDir, 'app');
const installToApps = process.argv.includes('--install');

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === '.DS_Store') continue;
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

console.log('1/5 Preparing DoraFlow.app bundle structure...');
fs.rmSync(appBundle, { recursive: true, force: true });
fs.mkdirSync(macosDir, { recursive: true });
fs.mkdirSync(bundledAppDir, { recursive: true });

console.log('2/5 Generating Retina DoraFlow.icns icon...');
const tmpIconDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doraflow-icon-'));
const iconsetDir = path.join(tmpIconDir, 'DoraFlow.iconset');
try {
  const iconGenBin = path.join(tmpIconDir, 'make-icon');
  execFileSync('swiftc', [
    '-O',
    '-framework', 'Cocoa',
    path.join(rootDir, 'desktop', 'macos', 'make-icon.swift'),
    '-o', iconGenBin,
  ], { stdio: 'inherit' });
  execFileSync(iconGenBin, [iconsetDir], { stdio: 'inherit' });
  execFileSync('iconutil', ['-c', 'icns', iconsetDir, '-o', path.join(resourcesDir, 'DoraFlow.icns')], { stdio: 'inherit' });
} finally {
  fs.rmSync(tmpIconDir, { recursive: true, force: true });
}

console.log('3/5 Compiling native Swift desktop shell...');
execFileSync('swiftc', [
  '-O',
  '-framework', 'Cocoa',
  '-framework', 'WebKit',
  path.join(rootDir, 'desktop', 'macos', 'DoraFlow.swift'),
  '-o', path.join(macosDir, 'DoraFlow'),
], { stdio: 'inherit' });

console.log('4/5 Bundling DoraFlow server, UI assets, and Info.plist...');
copyDir(path.join(rootDir, 'server'), path.join(bundledAppDir, 'server'));
copyDir(path.join(rootDir, 'public'), path.join(bundledAppDir, 'public'));
fs.copyFileSync(path.join(rootDir, 'package.json'), path.join(bundledAppDir, 'package.json'));

const escapeXml = value => String(value ?? '').replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>DoraFlow</string>
  <key>CFBundleExecutable</key>
  <string>DoraFlow</string>
  <key>CFBundleIconFile</key>
  <string>DoraFlow</string>
  <key>CFBundleIdentifier</key>
  <string>com.doraflow.desktop</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>DoraFlow</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${escapeXml(pkg.version || '0.1.0')}</string>
  <key>CFBundleVersion</key>
  <string>${escapeXml(pkg.version || '0.1.0')}</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NodeBinaryPath</key>
  <string>${escapeXml(process.execPath)}</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
`;
fs.writeFileSync(path.join(contentsDir, 'Info.plist'), infoPlist, 'utf8');

console.log('5/5 Ad-hoc signing DoraFlow.app...');
try {
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appBundle], { stdio: 'inherit' });
} catch {
  console.warn('Warning: ad-hoc codesign skipped or unavailable.');
}

console.log(`Built native macOS app: ${appBundle}`);

if (installToApps) {
  const userAppsDir = path.join(os.homedir(), 'Applications');
  fs.mkdirSync(userAppsDir, { recursive: true });
  const installedPath = path.join(userAppsDir, 'DoraFlow.app');
  fs.rmSync(installedPath, { recursive: true, force: true });
  execFileSync('cp', ['-R', appBundle, installedPath], { stdio: 'inherit' });
  console.log(`Installed to: ${installedPath}`);
}
