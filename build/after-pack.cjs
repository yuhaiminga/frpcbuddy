'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// 与 build/launcher.cs、main.js 保持一致的内层主程序文件名后缀约定。
const LAUNCHER_CORE_SUFFIX = 'Core.exe';

// electron-builder 打包后置钩子：
// 将 Electron 主程序重命名为 <产品名>Core.exe，并编译带应用图标的轻量启动器 <产品名>.exe，
// 启动时自动附加 --no-sandbox，彻底解决 Electron 45 在 Windows 免安装版与安装版双击闪退的问题。
exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;

  const projectRoot = path.resolve(__dirname, '..');
  const appOutDir = context.appOutDir;
  const productFilename = (context.packager && context.packager.appInfo && context.packager.appInfo.productFilename) || 'FrpcBuddy';
  const exePath = path.join(appOutDir, `${productFilename}.exe`);
  const corePath = path.join(appOutDir, `${productFilename}${LAUNCHER_CORE_SUFFIX}`);
  const launcherSrc = path.join(__dirname, 'launcher.cs');
  const iconPath = path.join(__dirname, 'icon.ico');

  if (!fs.existsSync(exePath)) {
    throw new Error(`[afterPack] 未找到主程序文件: ${exePath}`);
  }
  if (!fs.existsSync(launcherSrc)) {
    throw new Error(`[afterPack] 未找到启动器源码: ${launcherSrc}`);
  }

  const cscCandidates = [
    path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  const cscPath = cscCandidates.find(candidate => fs.existsSync(candidate));
  if (!cscPath) {
    throw new Error('[afterPack] 未找到 .NET Framework csc.exe，无法编译 Windows 启动器');
  }

  if (fs.existsSync(corePath)) fs.unlinkSync(corePath);
  fs.renameSync(exePath, corePath);

  const args = [
    '/nologo',
    '/optimize+',
    '/target:winexe',
    '/r:System.Windows.Forms.dll',
    `/out:${exePath}`,
  ];
  if (fs.existsSync(iconPath)) {
    args.push(`/win32icon:${iconPath}`);
  }
  args.push(launcherSrc);

  console.log(`[afterPack] 包装兼容启动器: ${productFilename}.exe -> ${productFilename}Core.exe`);
  execFileSync(cscPath, args, { cwd: projectRoot, stdio: 'inherit' });
};
