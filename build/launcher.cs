using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

internal static class Launcher
{
    [STAThread]
    private static void Main()
    {
        // 启动器把兼容参数传给真正的 Electron 主程序，用户无需手动打开命令行。
        string directory = AppDomain.CurrentDomain.BaseDirectory;
        string target = Path.Combine(directory, "FrpcBuddyCore.exe");
        if (!File.Exists(target))
        {
            MessageBox.Show("未找到 FrpcBuddyCore.exe，请确认程序文件没有被移动。", "FrpcBuddy");
            return;
        }

        try
        {
            Process.Start(new ProcessStartInfo
            {
                FileName = target,
                Arguments = "--no-sandbox",
                WorkingDirectory = directory,
                UseShellExecute = false,
                CreateNoWindow = true,
            });
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, "FrpcBuddy 启动失败");
        }
    }
}
