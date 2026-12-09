using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Windows.Forms;

namespace DaylineWidgetFallback
{
    internal static class Program
    {
        [STAThread]
        private static void Main(string[] args)
        {
            var url = "http://127.0.0.1:18791/?widget=1";
            var studioUrl = "http://127.0.0.1:18791/studio/";
            var selfTest = false;
            for (var i = 0; i < args.Length; i++)
            {
                if (args[i] == "--url" && i + 1 < args.Length) url = args[++i];
                else if (args[i] == "--studio-url" && i + 1 < args.Length) studioUrl = args[++i];
                else if (args[i] == "--self-test") selfTest = true;
            }
            if (selfTest)
            {
                Console.WriteLine("{\"ok\":true,\"mode\":\"fallback-app\",\"url\":\"" + url.Replace("\"", "") + "\"}");
                return;
            }
            Application.EnableVisualStyles();
            var tray = new NotifyIcon
            {
                Icon = SystemIcons.Application,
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
                    Process.Start(new ProcessStartInfo(edge, "--app=\"" + url + "\" --window-size=640,580") { UseShellExecute = false });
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
