using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

namespace DaylineWidgetFallback
{
    internal static class Program
    {
        [DllImport("user32.dll")] private static extern IntPtr GetThreadDesktop(uint dwThreadId);
        [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, StringBuilder pvInfo, int nLength, out int lpnLengthNeeded);

        private static string GetDesktopName()
        {
            var sb = new StringBuilder(256);
            var h = GetThreadDesktop(GetCurrentThreadId());
            if (h != IntPtr.Zero && GetUserObjectInformationW(h, 2, sb, sb.Capacity * 2, out _)) return sb.ToString();
            return "";
        }

        [STAThread]
        private static void Main(string[] args)
        {
            var url = "http://127.0.0.1:18791/?widget=1";
            var studioUrl = "http://127.0.0.1:18791/studio/";
            var selfTest = false;
            var probeDesktop = false;
            for (var i = 0; i < args.Length; i++)
            {
                if (args[i] == "--url" && i + 1 < args.Length) url = args[++i];
                else if (args[i] == "--studio-url" && i + 1 < args.Length) studioUrl = args[++i];
                else if (args[i] == "--self-test") selfTest = true;
                else if (args[i] == "--probe-desktop") probeDesktop = true;
            }
            if (probeDesktop)
            {
                var desk = GetDesktopName();
                var isDef = string.Equals(desk, "Default", StringComparison.OrdinalIgnoreCase);
                Console.WriteLine("{\"ok\":true,\"desktop\":\"" + desk.Replace("\"", "") + "\",\"isInteractiveDefault\":" + (isDef ? "true" : "false") + "}");
                return;
            }
            if (selfTest)
            {
                Console.WriteLine("{\"ok\":true,\"mode\":\"fallback-app\",\"url\":\"" + url.Replace("\"", "") + "\"}");
                return;
            }
            if (!string.Equals(GetDesktopName(), "Default", StringComparison.OrdinalIgnoreCase))
            {
                Console.WriteLine("{\"ok\":false,\"code\":\"NON_DEFAULT_DESKTOP_BLOCKED\"}");
                return;
            }
            Application.EnableVisualStyles();
            Icon exeIcon = SystemIcons.Application;
            try
            {
                var exe = Process.GetCurrentProcess().MainModule != null ? Process.GetCurrentProcess().MainModule.FileName : "";
                if (!string.IsNullOrEmpty(exe) && File.Exists(exe))
                {
                    var assoc = Icon.ExtractAssociatedIcon(exe);
                    if (assoc != null) exeIcon = assoc;
                }
            }
            catch { }
            var tray = new NotifyIcon
            {
                Icon = exeIcon,
                Text = "CVA Dayline 달력 위젯 (보조)",
                Visible = true
            };
            Action openApp = () =>
            {
                var pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
                var pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
                var edge = Path.Combine(pf86, "Microsoft", "Edge", "Application", "msedge.exe");
                if (!File.Exists(edge)) edge = Path.Combine(pf, "Microsoft", "Edge", "Application", "msedge.exe");
                if (File.Exists(edge))
                {
                    Process.Start(new ProcessStartInfo(edge, "--app=\"" + url + "\" --window-size=780,640") { UseShellExecute = false });
                }
                else
                {
                    Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
                }
            };
            var menu = new ContextMenuStrip();
            menu.Items.Add("바탕화면 달력 창 열기", null, delegate { openApp(); });
            menu.Items.Add("Dayline Studio 열기", null, delegate { Process.Start(new ProcessStartInfo(studioUrl) { UseShellExecute = true }); });
            menu.Items.Add("종료", null, delegate { tray.Visible = false; Application.Exit(); });
            tray.ContextMenuStrip = menu;
            openApp();
            Application.Run();
        }
    }
}
