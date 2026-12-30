/**
 * 构建脚本：生成「个人版」或「分享版」，同时产出 portable 和 NSIS 安装版两种格式。
 *   node build.mjs personal   -> 带你自己的服务器配置，数据目录 frpcbuddy
 *   node build.mjs blank      -> 朋友版，全空白，数据目录 frpcbuddy-share
 *
 * 产物（dist/ 下，两版共存）：
 *   FrpcBuddy{-Share}-<ver>.exe            portable 便携版
 *   FrpcBuddy{-Share}-Setup-<ver>.exe      NSIS 安装版（桌面快捷方式/开始菜单/卸载）
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mode = process.argv[2];

if (!['personal', 'blank'].includes(mode)) {
  console.error('用法: node build.mjs <personal|blank>');
  process.exit(1);
}

const isPersonal = mode === 'personal';
const suffix = isPersonal ? '' : '-Share';

// 1) 默认配置
const src = path.join(__dirname, 'build-configs', `${mode}.json`);
const dst = path.join(__dirname, 'default-config.json');
fs.copyFileSync(src, dst);

// 2) 版本标识（决定 userData 目录，实现两版数据隔离）
fs.writeFileSync(
  path.join(__dirname, 'build-flavor.json'),
  JSON.stringify({ mode, userDataDir: isPersonal ? 'frpcbuddy' : 'frpcbuddy-share' }, null, 2) + '\n',
);

// 3) 图标
const iconPath = fs.existsSync(path.join(__dirname, 'build', 'icon.ico')) ? 'build/icon.ico' : null;

// 4) 两种目标各自独立输出目录，避免互相覆盖
const targets = [
  {
    label: 'portable',
    target: 'portable',
    artifact: `FrpcBuddy${suffix}-${'1.0.0'}.exe`,
    outDir: `dist-portable${suffix.toLowerCase()}`,
  },
  {
    label: 'nsis',
    target: 'nsis',
    artifact: `FrpcBuddy${suffix}-Setup-${'1.0.0'}.exe`,
    outDir: `dist-setup${suffix.toLowerCase()}`,
  },
];

for (const t of targets) {
  const pkgPath = path.join(__dirname, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

  pkg.build.productName = 'FrpcBuddy' + suffix;
  pkg.build.directories.output = t.outDir;
  pkg.build.win = {
    icon: iconPath,
    target: [{ target: t.target, arch: ['x64'] }],
    artifactName: t.artifact,
  };
  pkg.build.portable = { artifactName: t.artifact };
  pkg.build.nsis = {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: 'FrpcBuddy' + suffix,
    artifactName: t.artifact,
    deleteAppDataOnUninstall: false,
  };
  pkg.build.files = [
    'main.js', 'preload.js', 'index.html', 'style.css', 'renderer.js',
    'bin/**/*', 'build/icon.png', 'default-config.json', 'build-flavor.json', 'package.json',
  ];
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');

  console.log(`[build] ${t.label} (${mode}) -> ${t.outDir}/${t.artifact}`);
  execSync('npx electron-builder --win --x64', { stdio: 'inherit', cwd: __dirname });
}

// 5) 汇总到 dist/（保留两种格式）
const dist = path.join(__dirname, 'dist');
fs.mkdirSync(dist, { recursive: true });
for (const t of targets) {
  const from = path.join(__dirname, t.outDir, t.artifact);
  const to = path.join(dist, t.artifact);
  if (fs.existsSync(from)) {
    fs.copyFileSync(from, to);
    console.log(`[build] 汇总 -> dist/${t.artifact}`);
  }
}
console.log('[build] 完成。dist/ 内含 portable 与 Setup 两版。');
