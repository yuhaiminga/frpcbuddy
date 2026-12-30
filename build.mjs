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
// Windows ALL APPLICATION PACKAGES 安全标识符（读取执行权限），防止 Electron 45 启动时因目录权限检查失败闪退。
const ALL_APP_PACKAGES_RX = '*S-1-15-2-1:(OI)(CI)(RX)';

// 若工作区目录携带低完整性标签，新生成的可执行文件会继承该标签，
// 导致 Windows 降权运行并触发 NSIS 写入中完整性 %TEMP% 失败；此处统一恢复为标准中完整性级别。
function restoreMediumIntegrity(targetPath, { recursive = false } = {}) {
  const flag = recursive ? ' /T' : '';
  try {
    execSync(`icacls "${targetPath}" /setintegritylevel M${flag}`, { stdio: 'ignore' });
  } catch {
    // 忽略受限沙箱环境下的 ACL 修改异常。
  }
}

// 为绿色免解压目录补充 ALL APPLICATION PACKAGES 读取执行权限，确保 Electron 沙箱预检正常放行。
function grantAppPackagesReadAccess(targetDir) {
  try {
    execSync(`icacls "${targetDir}" /grant "${ALL_APP_PACKAGES_RX}"`, { stdio: 'ignore' });
  } catch {
    // 忽略受限沙箱环境下的 ACL 修改异常。
  }
}

if (!['personal', 'blank'].includes(mode)) {
  console.error('用法: node build.mjs <personal|blank>');
  process.exit(1);
}

const isPersonal = mode === 'personal';
const suffix = isPersonal ? '' : '-Share';
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
const version = pkg.version || '1.0.0';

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

// 4) 两种目标各自独立输出目录，通过临时配置文件传给 electron-builder，避免就地改写污染 package.json
const targets = [
  {
    label: 'portable',
    target: 'portable',
    artifact: `FrpcBuddy${suffix}-${version}.exe`,
    outDir: `dist-portable${suffix.toLowerCase()}`,
  },
  {
    label: 'nsis',
    target: 'nsis',
    artifact: `FrpcBuddy${suffix}-Setup-${version}.exe`,
    outDir: `dist-setup${suffix.toLowerCase()}`,
  },
];

for (const t of targets) {
  const buildConfig = {
    appId: (pkg.build && pkg.build.appId) || 'com.frpcbuddy.app',
    productName: 'FrpcBuddy' + suffix,
    electronDist: (pkg.build && pkg.build.electronDist) || 'node_modules/electron/dist',
    afterPack: path.join(__dirname, 'build', 'after-pack.cjs'),
    directories: { output: t.outDir },
    files: [
      'main.js', 'preload.js', 'index.html', 'style.css', 'renderer.js',
      'bin/**/*', 'build/icon.png', 'default-config.json', 'build-flavor.json', 'package.json',
    ],
    win: {
      icon: iconPath,
      target: [{ target: t.target, arch: ['x64'] }],
      artifactName: t.artifact,
    },
    portable: { artifactName: t.artifact },
    nsis: {
      oneClick: false,
      perMachine: false,
      allowToChangeInstallationDirectory: true,
      createDesktopShortcut: true,
      createStartMenuShortcut: true,
      shortcutName: 'FrpcBuddy' + suffix,
      artifactName: t.artifact,
      deleteAppDataOnUninstall: false,
    },
  };

  console.log(`[build] ${t.label} (${mode}) -> ${t.outDir}/${t.artifact}`);
  // 在工作区内创建独立临时目录并覆写 TEMP/TMP，避免受限终端下 NSIS 提取卸载器写系统 %TEMP% 报权限错误。
  const buildTmp = path.join(__dirname, '.build-tmp');
  const configFile = path.join(buildTmp, `electron-builder-${t.label}.json`);
  fs.mkdirSync(buildTmp, { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify(buildConfig, null, 2) + '\n');
  try {
    execSync(`npx electron-builder --win --x64 --config "${configFile}"`, {
      stdio: 'inherit',
      cwd: __dirname,
      env: { ...process.env, TEMP: buildTmp, TMP: buildTmp },
    });
  } finally {
    fs.rmSync(buildTmp, { recursive: true, force: true });
  }
}

// 5) 汇总到 dist/（保留便携单文件、NSIS 安装版与纯绿色免解压目录）
const dist = path.join(__dirname, 'dist');
fs.mkdirSync(dist, { recursive: true });
for (const t of targets) {
  const from = path.join(__dirname, t.outDir, t.artifact);
  const to = path.join(dist, t.artifact);
  if (fs.existsSync(from)) {
    restoreMediumIntegrity(from);
    try {
      fs.copyFileSync(from, to);
      restoreMediumIntegrity(to);
      console.log(`[build] 汇总 -> dist/${t.artifact}`);
    } catch (err) {
      console.warn(`[build] 跳过覆盖 dist/${t.artifact}（可能正在运行占用），最新文件位于 ${t.outDir}/${t.artifact}: ${err.message}`);
    }
  }
}

// 同步输出纯绿色免解压便携目录（不走 NSIS 自解压，双击秒开）
const unpackedSrc = path.join(__dirname, `dist-portable${suffix.toLowerCase()}`, 'win-unpacked');
const greenDir = path.join(dist, `FrpcBuddy${suffix}-Portable`);
if (fs.existsSync(unpackedSrc)) {
  try {
    try {
      fs.rmSync(greenDir, { recursive: true, force: true });
    } catch {
      // 旧绿色目录被占用时改为直接覆盖写入。
    }
    fs.cpSync(unpackedSrc, greenDir, { recursive: true, force: true });
    restoreMediumIntegrity(greenDir, { recursive: true });
    grantAppPackagesReadAccess(greenDir);
    console.log(`[build] 绿色版 -> dist/FrpcBuddy${suffix}-Portable/`);
  } catch (err) {
    console.warn(`[build] 跳过绿色目录同步（可能正有旧版运行占用）: ${err.message}`);
  }
}
console.log('[build] 完成。dist/ 内含 portable、Setup 与绿色免解压目录。');
