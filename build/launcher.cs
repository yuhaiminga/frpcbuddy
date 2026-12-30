using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

internal static class Launcher
{
    // 与 build/after-pack.cjs、main.js 保持一致的内层主程序文件名后缀约定。
    private const string CoreSuffix = "Core.exe";
    private const string FallbackCoreName = "FrpcBuddy" + CoreSuffix;

    // 按 Windows 命令行参数转义规则为包含空格、制表符或引号的参数加引号并转义反斜杠，确保透传参数不发生拆分错位。
    private static string QuoteArg(string arg)
    {
        if (string.IsNullOrEmpty(arg)) return "\"\"";
        if (arg.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0) return arg;
        return "\"" + arg.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
    }

    [STAThread]
    private static int Main(string[] args)
    {
        // 启动器把 --no-sandbox 兼容参数与原始命令行参数一并传给真正的 Electron 主程序。
        string directory = AppDomain.CurrentDomain.BaseDirectory;
        string selfPath = Process.GetCurrentProcess().MainModule.FileName;
        string baseName = Path.GetFileNameWithoutExtension(selfPath);
        string coreName = baseName + CoreSuffix;
        string target = Path.Combine(directory, coreName);
        if (!File.Exists(target))
        {
            target = Path.Combine(directory, FallbackCoreName);
        }
        if (!File.Exists(target))
        {
            MessageBox.Show("未找到主程序文件 " + coreName + "，请确认程序目录完整。", baseName);
            return 1;
        }

        var forwardArgs = new List<string> { "--no-sandbox" };
        if (args != null)
        {
            foreach (string arg in args)
            {
                if (!string.Equals(arg, "--no-sandbox", StringComparison.OrdinalIgnoreCase))
                {
                    forwardArgs.Add(QuoteArg(arg));
                }
            }
        }

        try
        {
            using (Process child = Process.Start(new ProcessStartInfo
            {
                FileName = target,
                Arguments = string.Join(" ", forwardArgs.ToArray()),
                WorkingDirectory = directory,
                UseShellExecute = false,
            }))
            {
                if (child == null) return 1;
                // 单文件便携版运行在 NSIS 自解压临时目录中：必须等待主程序退出后再返回，
                // 防止自解压外壳提前删除正在运行中的临时目录。
                bool isPortableShell = !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("PORTABLE_EXECUTABLE_DIR"))
                    || !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("PORTABLE_EXECUTABLE_FILE"));
                if (isPortableShell)
                {
                    child.WaitForExit();
                    return child.ExitCode;
                }
                return 0;
            }
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, baseName + " 启动失败");
            return 1;
        }
    }
}
