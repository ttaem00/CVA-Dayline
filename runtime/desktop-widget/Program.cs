using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace DaylineWidget;

internal sealed class WidgetOptions
{
    public string Url { get; set; } = "http://127.0.0.1:18791/?widget=1";
    public string StudioUrl { get; set; } = "http://127.0.0.1:18791/studio/";
    public string FullUrl { get; set; } = "http://127.0.0.1:18791/";
    public string Workspace { get; set; } = "";
    public string CliEntry { get; set; } = "";
    public int Port { get; set; } = 18791;
    public double? OpacityOverride { get; set; }
    public bool? PinDesktopOverride { get; set; }
    public bool? ClickThroughOverride { get; set; }
    public bool SelfTest { get; set; }
}

internal sealed class WidgetSettings
{
    public int X { get; set; } = 80;
    public int Y { get; set; } = 60;
    public int Width { get; set; } = 640;
    public int Height { get; set; } = 580;
    public double Opacity { get; set; } = 0.88;
    public bool PinToDesktop { get; set; } = true;
    public bool ClickThrough { get; set; }
    public int Port { get; set; } = 18791;
    public string Workspace { get; set; } = "";
}

internal sealed class DesktopWidgetForm : Form
{
    private const int GWL_EXSTYLE = -20;
    private const int WS_EX_LAYERED = 0x00080000;
    private const int WS_EX_TRANSPARENT = 0x00000020;
    private const int WS_EX_TOOLWINDOW = 0x00000080;
    private const int WM_WINDOWPOSCHANGING = 0x0046;
    private const int WM_NCHITTEST = 0x0084;
    private const int WM_HOTKEY = 0x0312;
    private const int HTCLIENT = 1;
    private const int HTCAPTION = 2;
    private const int HTLEFT = 10;
    private const int HTRIGHT = 11;
    private const int HTTOP = 12;
    private const int HTTOPLEFT = 13;
    private const int HTTOPRIGHT = 14;
    private const int HTBOTTOM = 15;
    private const int HTBOTTOMLEFT = 16;
    private const int HTBOTTOMRIGHT = 17;
    private const uint SWP_NOSIZE = 0x0001;
    private const uint SWP_NOMOVE = 0x0002;
    private const uint SWP_NOACTIVATE = 0x0010;
    private const uint MOD_ALT = 0x0001;
    private const uint MOD_CONTROL = 0x0002;
    private const int HOTKEY_ID = 0x4401;
    private const uint VK_D = 0x44;
    private static readonly IntPtr HWND_BOTTOM = new IntPtr(1);
    private const string RunRegistryPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string RunValueName = "CVADaylineWidget";

    [StructLayout(LayoutKind.Sequential)]
    private struct WINDOWPOS
    {
        public IntPtr hwnd;
        public IntPtr hwndInsertAfter;
        public int x;
        public int y;
        public int cx;
        public int cy;
        public uint flags;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int nIndex, IntPtr dwNewLong);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool UnregisterHotKey(IntPtr hWnd, int id);

    private readonly WidgetOptions _opts;
    private readonly WidgetSettings _settings;
    private readonly Panel _dragBar;
    private readonly Label _titleLabel;
    private readonly Label _hintLabel;
    private readonly WebView2 _webView;
    private readonly NotifyIcon _tray;
    private readonly System.Windows.Forms.Timer _pinTimer;
    private ToolStripMenuItem? _pinMenuItem;
    private ToolStripMenuItem? _clickMenuItem;
    private ToolStripMenuItem? _startupMenuItem;
    private Process? _daemonProc;
    private bool _hotkeyRegistered;
    private bool _closingApp;
    private string _userDataDir = "";

    public DesktopWidgetForm(WidgetOptions opts, WidgetSettings settings)
    {
        _opts = opts;
        _settings = settings;

        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.Manual;
        ShowInTaskbar = false;
        Text = "CVA Dayline Widget";
        BackColor = Color.FromArgb(15, 22, 34);
        MinimumSize = new Size(380, 360);
        Bounds = ClampToScreen(new Rectangle(settings.X, settings.Y, settings.Width, settings.Height));
        Opacity = Math.Clamp(settings.Opacity, 0.35, 1.0);

        _dragBar = new Panel
        {
            Dock = DockStyle.Top,
            Height = 28,
            BackColor = Color.FromArgb(20, 29, 44),
            Padding = new Padding(10, 0, 10, 0),
        };
        _titleLabel = new Label
        {
            Text = "DAYLINE 바탕화면 달력",
            ForeColor = Color.FromArgb(240, 237, 231),
            Font = new Font("Segoe UI", 9f, FontStyle.Bold),
            AutoSize = false,
            Dock = DockStyle.Left,
            Width = 210,
            TextAlign = ContentAlignment.MiddleLeft,
        };
        _hintLabel = new Label
        {
            Text = "드래그 이동 · Ctrl+Alt+D 잠금",
            ForeColor = Color.FromArgb(165, 176, 194),
            Font = new Font("Segoe UI", 8f),
            AutoSize = false,
            Dock = DockStyle.Right,
            Width = 200,
            TextAlign = ContentAlignment.MiddleRight,
        };
        _dragBar.Controls.Add(_hintLabel);
        _dragBar.Controls.Add(_titleLabel);

        _webView = new WebView2
        {
            Dock = DockStyle.Fill,
            DefaultBackgroundColor = Color.Transparent,
        };

        Controls.Add(_webView);
        Controls.Add(_dragBar);

        _tray = new NotifyIcon
        {
            Icon = SystemIcons.Application,
            Text = "CVA Dayline 바탕화면 달력",
            Visible = !opts.SelfTest,
            ContextMenuStrip = BuildTrayMenu(),
        };
        _tray.DoubleClick += (_, _) => OpenExternalUrl(_opts.FullUrl);

        _pinTimer = new System.Windows.Forms.Timer { Interval = 2000 };
        _pinTimer.Tick += (_, _) => EnforceDesktopLayer();

        Move += (_, _) => SaveCurrentBounds();
        Resize += (_, _) => SaveCurrentBounds();
        FormClosing += OnFormClosing;
        Load += async (_, _) => await InitializeWidgetAsync();
    }

    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            cp.ExStyle |= WS_EX_TOOLWINDOW | WS_EX_LAYERED;
            return cp;
        }
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WM_WINDOWPOSCHANGING && _settings.PinToDesktop && !_opts.SelfTest)
        {
            var wp = Marshal.PtrToStructure<WINDOWPOS>(m.LParam);
            wp.hwndInsertAfter = HWND_BOTTOM;
            Marshal.StructureToPtr(wp, m.LParam, false);
        }
        else if (m.Msg == WM_HOTKEY && m.WParam.ToInt32() == HOTKEY_ID)
        {
            SetClickThrough(!_settings.ClickThrough);
            EnforceDesktopLayer();
        }
        else if (m.Msg == WM_NCHITTEST && !_settings.ClickThrough)
        {
            base.WndProc(ref m);
            if ((int)m.Result == HTCLIENT)
            {
                var lp = m.LParam.ToInt64();
                var sx = (short)(lp & 0xffff);
                var sy = (short)((lp >> 16) & 0xffff);
                var pt = PointToClient(new Point(sx, sy));
                const int grip = 8;
                if (pt.X <= grip && pt.Y <= grip) { m.Result = (IntPtr)HTTOPLEFT; return; }
                if (pt.X >= Width - grip && pt.Y <= grip) { m.Result = (IntPtr)HTTOPRIGHT; return; }
                if (pt.X <= grip && pt.Y >= Height - grip) { m.Result = (IntPtr)HTBOTTOMLEFT; return; }
                if (pt.X >= Width - grip && pt.Y >= Height - grip) { m.Result = (IntPtr)HTBOTTOMRIGHT; return; }
                if (pt.X <= grip) { m.Result = (IntPtr)HTLEFT; return; }
                if (pt.X >= Width - grip) { m.Result = (IntPtr)HTRIGHT; return; }
                if (pt.Y <= grip) { m.Result = (IntPtr)HTTOP; return; }
                if (pt.Y >= Height - grip) { m.Result = (IntPtr)HTBOTTOM; return; }
                if (pt.Y <= _dragBar.Height) { m.Result = (IntPtr)HTCAPTION; return; }
            }
            return;
        }
        base.WndProc(ref m);
    }

    private ContextMenuStrip BuildTrayMenu()
    {
        var menu = new ContextMenuStrip();
        menu.Items.Add("일정 새로고침", null, (_, _) => _webView.CoreWebView2?.Reload());
        menu.Items.Add("Dayline Studio 편집 열기", null, (_, _) => OpenExternalUrl(_opts.StudioUrl));
        menu.Items.Add("브라우저에서 전체 달력 열기", null, (_, _) => OpenExternalUrl(_opts.FullUrl));
        menu.Items.Add(new ToolStripSeparator());

        _pinMenuItem = new ToolStripMenuItem("바탕화면 레이어 고정")
        {
            Checked = _settings.PinToDesktop,
            CheckOnClick = true,
        };
        _pinMenuItem.Click += (_, _) =>
        {
            _settings.PinToDesktop = _pinMenuItem.Checked;
            SaveSettings(_settings);
            EnforceDesktopLayer();
        };
        menu.Items.Add(_pinMenuItem);

        _clickMenuItem = new ToolStripMenuItem("마우스 클릭 통과 잠금 (Ctrl+Alt+D)")
        {
            Checked = _settings.ClickThrough,
            CheckOnClick = true,
        };
        _clickMenuItem.Click += (_, _) => SetClickThrough(_clickMenuItem.Checked);
        menu.Items.Add(_clickMenuItem);

        var opacityMenu = new ToolStripMenuItem("투명도 조절");
        foreach (var pct in new[] { 45, 65, 80, 92, 100 })
        {
            var val = pct / 100.0;
            var item = new ToolStripMenuItem($"{pct}%");
            item.Click += (_, _) =>
            {
                _settings.Opacity = val;
                Opacity = val;
                SaveSettings(_settings);
            };
            opacityMenu.DropDownItems.Add(item);
        }
        menu.Items.Add(opacityMenu);

        _startupMenuItem = new ToolStripMenuItem("윈도우 시작 시 자동 실행")
        {
            Checked = IsStartupEnabled(),
            CheckOnClick = true,
        };
        _startupMenuItem.Click += (_, _) =>
        {
            SetStartupEnabled(_startupMenuItem.Checked, _opts);
            _startupMenuItem.Checked = IsStartupEnabled();
        };
        menu.Items.Add(_startupMenuItem);

        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("종료", null, (_, _) =>
        {
            _closingApp = true;
            Close();
        });
        return menu;
    }

    private async Task InitializeWidgetAsync()
    {
        try
        {
            ApplyWindowFlags();
            if (!_opts.SelfTest)
            {
                _hotkeyRegistered = RegisterHotKey(Handle, HOTKEY_ID, MOD_CONTROL | MOD_ALT, VK_D);
                _pinTimer.Start();
                await EnsureLocalDaemonAsync();
            }

            var rootLocal = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "CVA-Dayline"
            );
            _userDataDir = _opts.SelfTest
                ? Path.Combine(Path.GetTempPath(), $"cva-dayline-wv2-selftest-{Guid.NewGuid():N}")
                : Path.Combine(rootLocal, "webview2-profile");
            Directory.CreateDirectory(_userDataDir);

            var env = await CoreWebView2Environment.CreateAsync(null, _userDataDir);
            await _webView.EnsureCoreWebView2Async(env);

            var core = _webView.CoreWebView2;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.NewWindowRequested += (_, e) =>
            {
                e.Handled = true;
                if (!string.IsNullOrWhiteSpace(e.Uri))
                {
                    OpenExternalUrl(e.Uri);
                }
            };

            if (_opts.SelfTest)
            {
                var widgetDomReady = false;
                var navCompleted = false;
                var navSuccess = false;
                var webErrorStatus = "";
                var navHref = "";
                var rawWidget = "";
                if (!string.IsNullOrWhiteSpace(_opts.Url))
                {
                    var navDone = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                    void Handler(object? s, CoreWebView2NavigationCompletedEventArgs e)
                    {
                        navCompleted = true;
                        navSuccess = e.IsSuccess;
                        webErrorStatus = e.WebErrorStatus.ToString();
                        core.NavigationCompleted -= Handler;
                        navDone.TrySetResult(e.IsSuccess);
                    }
                    core.NavigationCompleted += Handler;
                    core.Navigate(_opts.Url);
                    var completed = await Task.WhenAny(navDone.Task, Task.Delay(12000));
                    if (completed == navDone.Task && await navDone.Task)
                    {
                        await Task.Delay(350);
                        try
                        {
                            var evalTask = core.ExecuteScriptAsync("document.documentElement.dataset.widget || ''");
                            if (await Task.WhenAny(evalTask, Task.Delay(4000)) == evalTask)
                            {
                                rawWidget = await evalTask;
                                widgetDomReady = rawWidget.Contains("1");
                            }
                            navHref = _opts.Url;
                        }
                        catch (Exception evalEx)
                        {
                            rawWidget = $"ERR:{evalEx.Message}";
                        }
                    }
                }

                var exStyle = GetWindowLongPtr(Handle, GWL_EXSTYLE).ToInt64();
                var receipt = new
                {
                    ok = true,
                    webview2Version = core.Environment.BrowserVersionString,
                    exStyleToolWindow = (exStyle & WS_EX_TOOLWINDOW) != 0,
                    pinnedBottom = _settings.PinToDesktop,
                    opacity = Opacity,
                    widgetDomReady,
                    navCompleted,
                    navSuccess,
                    webErrorStatus,
                    navHref,
                    rawWidget,
                    url = _opts.Url,
                };
                Console.WriteLine(JsonSerializer.Serialize(receipt));
                _closingApp = true;
                Close();
                return;
            }

            core.Navigate(_opts.Url);
            EnforceDesktopLayer();
        }
        catch (Exception ex)
        {
            if (_opts.SelfTest)
            {
                Console.WriteLine(JsonSerializer.Serialize(new { ok = false, error = ex.Message }));
                Environment.ExitCode = 1;
                _closingApp = true;
                Close();
            }
            else
            {
                _tray.ShowBalloonTip(4000, "DAYLINE 위젯", $"초기화 중 오류: {ex.Message}", ToolTipIcon.Warning);
            }
        }
    }

    private void ApplyWindowFlags()
    {
        var cur = GetWindowLongPtr(Handle, GWL_EXSTYLE).ToInt64();
        var next = cur | WS_EX_TOOLWINDOW | WS_EX_LAYERED;
        if (_settings.ClickThrough) next |= WS_EX_TRANSPARENT;
        else next &= ~((long)WS_EX_TRANSPARENT);
        SetWindowLongPtr(Handle, GWL_EXSTYLE, new IntPtr(next));
    }

    private void SetClickThrough(bool enabled)
    {
        _settings.ClickThrough = enabled;
        if (_clickMenuItem != null) _clickMenuItem.Checked = enabled;
        ApplyWindowFlags();
        SaveSettings(_settings);
    }

    private void EnforceDesktopLayer()
    {
        if (!_settings.PinToDesktop || _opts.SelfTest || !IsHandleCreated) return;
        if (WindowState == FormWindowState.Minimized)
        {
            WindowState = FormWindowState.Normal;
        }
        SetWindowPos(Handle, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }

    private async Task EnsureLocalDaemonAsync()
    {
        using var http = new HttpClient { Timeout = TimeSpan.FromMilliseconds(900) };
        try
        {
            var probe = await http.GetAsync($"http://127.0.0.1:{_opts.Port}/api/health");
            if (probe.IsSuccessStatusCode) return;
        }
        catch { }

        if (string.IsNullOrWhiteSpace(_opts.Workspace) || string.IsNullOrWhiteSpace(_opts.CliEntry) || !File.Exists(_opts.CliEntry))
        {
            return;
        }
        var psi = new ProcessStartInfo
        {
            FileName = "node",
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        psi.ArgumentList.Add(_opts.CliEntry);
        psi.ArgumentList.Add("daemon");
        psi.ArgumentList.Add("--workspace");
        psi.ArgumentList.Add(_opts.Workspace.TrimEnd('\\', '/'));
        psi.ArgumentList.Add("--port");
        psi.ArgumentList.Add(_opts.Port.ToString());
        _daemonProc = Process.Start(psi);
        for (var i = 0; i < 20; i++)
        {
            await Task.Delay(400);
            try
            {
                var probe = await http.GetAsync($"http://127.0.0.1:{_opts.Port}/api/health");
                if (probe.IsSuccessStatusCode) return;
            }
            catch { }
        }
    }

    private static void OpenExternalUrl(string url)
    {
        try
        {
            if (Uri.TryCreate(url, UriKind.Absolute, out var uri) && (uri.Scheme == "http" || uri.Scheme == "https"))
            {
                Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
            }
        }
        catch { }
    }

    private void SaveCurrentBounds()
    {
        if (_opts.SelfTest || WindowState != FormWindowState.Normal) return;
        _settings.X = Location.X;
        _settings.Y = Location.Y;
        _settings.Width = Width;
        _settings.Height = Height;
        SaveSettings(_settings);
    }

    private void OnFormClosing(object? sender, FormClosingEventArgs e)
    {
        if (!_closingApp && !_opts.SelfTest && e.CloseReason == CloseReason.UserClosing)
        {
            e.Cancel = true;
            return;
        }
        _pinTimer.Stop();
        if (_hotkeyRegistered && IsHandleCreated)
        {
            try { UnregisterHotKey(Handle, HOTKEY_ID); } catch { }
            _hotkeyRegistered = false;
        }
        _tray.Visible = false;
        _tray.Dispose();
        try
        {
            if (_daemonProc is { HasExited: false })
            {
                _daemonProc.Kill(entireProcessTree: true);
            }
        }
        catch { }
        if (_opts.SelfTest && !string.IsNullOrWhiteSpace(_userDataDir))
        {
            try { _webView.Dispose(); } catch { }
            try { Directory.Delete(_userDataDir, recursive: true); } catch { }
        }
    }

    private static Rectangle ClampToScreen(Rectangle desired)
    {
        var area = Screen.FromRectangle(desired).WorkingArea;
        var w = Math.Clamp(desired.Width, 380, Math.Max(420, area.Width));
        var h = Math.Clamp(desired.Height, 360, Math.Max(400, area.Height));
        var x = Math.Clamp(desired.X, area.Left, Math.Max(area.Left, area.Right - w));
        var y = Math.Clamp(desired.Y, area.Top, Math.Max(area.Top, area.Bottom - h));
        return new Rectangle(x, y, w, h);
    }

    private static string SettingsPath() => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "CVA-Dayline",
        "widget-settings.json"
    );

    public static WidgetSettings LoadSettings(WidgetOptions opts)
    {
        var settings = new WidgetSettings();
        try
        {
            var path = SettingsPath();
            if (File.Exists(path))
            {
                var loaded = JsonSerializer.Deserialize<WidgetSettings>(File.ReadAllText(path));
                if (loaded != null) settings = loaded;
            }
        }
        catch { }
        if (opts.OpacityOverride.HasValue) settings.Opacity = opts.OpacityOverride.Value;
        if (opts.PinDesktopOverride.HasValue) settings.PinToDesktop = opts.PinDesktopOverride.Value;
        if (opts.ClickThroughOverride.HasValue) settings.ClickThrough = opts.ClickThroughOverride.Value;
        settings.Port = opts.Port;
        if (!string.IsNullOrWhiteSpace(opts.Workspace)) settings.Workspace = opts.Workspace;
        return settings;
    }

    public static void SaveSettings(WidgetSettings settings)
    {
        try
        {
            var path = SettingsPath();
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.WriteAllText(path, JsonSerializer.Serialize(settings, new JsonSerializerOptions { WriteIndented = true }));
        }
        catch { }
    }

    public static bool IsStartupEnabled()
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(RunRegistryPath, false);
            return !string.IsNullOrWhiteSpace(key?.GetValue(RunValueName) as string);
        }
        catch { return false; }
    }

    public static void SetStartupEnabled(bool enable, WidgetOptions opts)
    {
        using var key = Registry.CurrentUser.CreateSubKey(RunRegistryPath, true);
        if (key == null) return;
        if (!enable)
        {
            key.DeleteValue(RunValueName, false);
            return;
        }
        var exe = (Environment.ProcessPath ?? Process.GetCurrentProcess().MainModule?.FileName ?? "").TrimEnd('\\');
        var args = new List<string> { $"--port {opts.Port}" };
        if (!string.IsNullOrWhiteSpace(opts.Workspace)) args.Add($"--workspace \"{opts.Workspace.TrimEnd('\\')}\"");
        if (!string.IsNullOrWhiteSpace(opts.CliEntry)) args.Add($"--cli-entry \"{opts.CliEntry.TrimEnd('\\')}\"");
        key.SetValue(RunValueName, $"\"{exe}\" {string.Join(" ", args)}");
    }
}

internal static class Program
{
    [STAThread]
    private static void Main(string[] args)
    {
        var opts = ParseArgs(args);
        ApplicationConfiguration.Initialize();
        var settings = DesktopWidgetForm.LoadSettings(opts);
        using var form = new DesktopWidgetForm(opts, settings);
        Application.Run(form);
    }

    private static WidgetOptions ParseArgs(string[] args)
    {
        var opts = new WidgetOptions();
        for (var i = 0; i < args.Length; i++)
        {
            var a = args[i];
            string Next() => i + 1 < args.Length ? args[++i] : "";
            if (a == "--url") opts.Url = Next();
            else if (a == "--studio-url") opts.StudioUrl = Next();
            else if (a == "--full-url") opts.FullUrl = Next();
            else if (a == "--workspace") opts.Workspace = Next();
            else if (a == "--cli-entry") opts.CliEntry = Next();
            else if (a == "--port" && int.TryParse(Next(), out var p)) opts.Port = p;
            else if (a == "--opacity" && double.TryParse(Next(), out var op)) opts.OpacityOverride = op;
            else if (a == "--pin-desktop" && bool.TryParse(Next(), out var pin)) opts.PinDesktopOverride = pin;
            else if (a == "--click-through" && bool.TryParse(Next(), out var ct)) opts.ClickThroughOverride = ct;
            else if (a == "--self-test") opts.SelfTest = true;
        }
        if (opts.Url.Contains(":18791") && opts.Port != 18791)
        {
            opts.Url = $"http://127.0.0.1:{opts.Port}/?widget=1";
            opts.StudioUrl = $"http://127.0.0.1:{opts.Port}/studio/";
            opts.FullUrl = $"http://127.0.0.1:{opts.Port}/";
        }
        return opts;
    }
}
