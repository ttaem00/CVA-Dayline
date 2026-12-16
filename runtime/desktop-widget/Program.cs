using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Net.Http;
using System.Reflection;
using System.Security.Cryptography;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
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
    public string NodeExe { get; set; } = "";
    public int Port { get; set; } = 18791;
    public double? OpacityOverride { get; set; }
    public bool? PinDesktopOverride { get; set; }
    public bool? ClickThroughOverride { get; set; }
    public bool SelfTest { get; set; }
    public bool ProbeDesktop { get; set; }
    public bool ReportReady { get; set; }
    public string CaptureScreenshot { get; set; } = "";
    public string ShortcutPath { get; set; } = "";
    public string DesktopComposite { get; set; } = "";
}

internal sealed class WidgetSettings
{
    public int X { get; set; } = -1;
    public int Y { get; set; } = -1;
    public int Width { get; set; } = 940;
    public int Height { get; set; } = 680;
    public double Opacity { get; set; } = 0.90;
    public bool PinToDesktop { get; set; } = false;
    public bool ClickThrough { get; set; }
    public int Port { get; set; } = 18791;
    public string Workspace { get; set; } = "";
}

internal sealed class WidgetInstanceRecord
{
    public int Pid { get; set; }
    public long Hwnd { get; set; }
    public int? ReadyPort { get; set; }
    public string Desktop { get; set; } = "";
    public int SessionId { get; set; }
    public DateTimeOffset StartedAt { get; set; }
}

internal static class Win32Native
{
    public const int UOI_NAME = 2;
    public const uint DWMWA_WINDOW_CORNER_PREFERENCE = 33;
    public const int DWMWCP_ROUND = 2;
    public const uint SHGFI_ICON = 0x000000100;
    public const uint SHGFI_LARGEICON = 0x000000000;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct SHFILEINFOW
    {
        public IntPtr hIcon;
        public int iIcon;
        public uint dwAttributes;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szDisplayName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 80)]
        public string szTypeName;
    }

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr GetThreadDesktop(uint dwThreadId);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr GetProcessWindowStation();

    [DllImport("kernel32.dll")]
    public static extern uint GetCurrentThreadId();

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, StringBuilder pvInfo, int nLength, out int lpnLengthNeeded);

    [DllImport("user32.dll")]
    public static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool DestroyIcon(IntPtr hIcon);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr SHGetFileInfoW(string pszPath, uint dwFileAttributes, ref SHFILEINFOW psfi, uint cbFileInfo, uint uFlags);

    [DllImport("dwmapi.dll")]
    public static extern int DwmSetWindowAttribute(IntPtr hwnd, uint dwAttribute, ref int pvAttribute, int cbAttribute);

    public static string GetCurrentDesktopName()
    {
        try
        {
            var desk = GetThreadDesktop(GetCurrentThreadId());
            if (desk == IntPtr.Zero) return "";
            var sb = new StringBuilder(256);
            if (GetUserObjectInformationW(desk, UOI_NAME, sb, sb.Capacity * 2, out _))
            {
                return sb.ToString();
            }
        }
        catch { }
        return "";
    }

    public static string GetCurrentWindowStationName()
    {
        try
        {
            var winsta = GetProcessWindowStation();
            if (winsta == IntPtr.Zero) return "";
            var sb = new StringBuilder(256);
            if (GetUserObjectInformationW(winsta, UOI_NAME, sb, sb.Capacity * 2, out _))
            {
                return sb.ToString();
            }
        }
        catch { }
        return "";
    }

    public static bool IsInteractiveDefaultDesktop()
    {
        var winsta = GetCurrentWindowStationName();
        var desk = GetCurrentDesktopName();
        return string.Equals(winsta, "WinSta0", StringComparison.OrdinalIgnoreCase)
            && string.Equals(desk, "Default", StringComparison.OrdinalIgnoreCase);
    }

    public static Icon? LoadShellOrEmbeddedIcon(string shortcutPath = "", int size = 48)
    {
        if (!string.IsNullOrWhiteSpace(shortcutPath) && File.Exists(shortcutPath))
        {
            try
            {
                var shinfo = new SHFILEINFOW();
                var res = SHGetFileInfoW(shortcutPath, 0, ref shinfo, (uint)Marshal.SizeOf<SHFILEINFOW>(), SHGFI_ICON | SHGFI_LARGEICON);
                if (res != IntPtr.Zero && shinfo.hIcon != IntPtr.Zero)
                {
                    try
                    {
                        using var tmp = Icon.FromHandle(shinfo.hIcon);
                        return (Icon)tmp.Clone();
                    }
                    finally
                    {
                        DestroyIcon(shinfo.hIcon);
                    }
                }
            }
            catch { }
        }

        try
        {
            var asm = Assembly.GetExecutingAssembly();
            using var s = asm.GetManifestResourceStream("dayline-widget.ico");
            if (s != null)
            {
                using var ico = new Icon(s, size, size);
                return (Icon)ico.Clone();
            }
        }
        catch { }

        try
        {
            var exePath = Environment.ProcessPath ?? Process.GetCurrentProcess().MainModule?.FileName ?? "";
            if (!string.IsNullOrWhiteSpace(exePath) && File.Exists(exePath))
            {
                return Icon.ExtractAssociatedIcon(exePath);
            }
        }
        catch { }

        return null;
    }
}

internal sealed class DesktopWidgetForm : Form
{
    private const int GWL_EXSTYLE = -20;
    private const int WS_EX_LAYERED = 0x00080000;
    private const int WS_EX_TRANSPARENT = 0x00000020;
    private const int WS_EX_TOOLWINDOW = 0x00000080;
    private const int WS_EX_APPWINDOW = 0x00040000;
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
    private const uint SWP_NOZORDER = 0x0004;
    private const uint SWP_NOACTIVATE = 0x0010;
    private const uint SWP_FRAMECHANGED = 0x0020;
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

    [DllImport("user32.dll")]
    private static extern bool ReleaseCapture();

    [ComImport]
    [Guid("56FDF342-FD6D-11d0-958A-006097C9A090")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ITaskbarList
    {
        void HrInit();
        void AddTab(IntPtr hwnd);
        void DeleteTab(IntPtr hwnd);
        void ActivateTab(IntPtr hwnd);
        void SetActiveAlt(IntPtr hwnd);
    }

    [ComImport]
    [Guid("56FDF344-FD6D-11d0-958A-006097C9A090")]
    private class TaskbarListCom { }

    [DllImport("user32.dll")]
    private static extern IntPtr SendMessage(IntPtr hWnd, int msg, int wParam, int lParam);

    private ITaskbarList? _taskbarList;

    private readonly WidgetOptions _opts;
    private readonly WidgetSettings _settings;
    private readonly EventWaitHandle? _activateEvent;
    private readonly EventWaitHandle? _ackEvent;
    private RegisteredWaitHandle? _activateWaitHandle;
    private readonly Panel _dragBar;
    private readonly PictureBox _brandGlyph;
    private readonly Label _titleLabel;
    private readonly FlowLayoutPanel _barButtons;
    private readonly Button _btnOpacity;
    private readonly Button _btnPin;
    private readonly Button _btnLock;
    private readonly Button _btnEdit;
    private readonly Button _btnMin;
    private readonly Button _btnClose;
    private readonly WebView2 _webView;
    private readonly NotifyIcon? _tray;
    private readonly System.Windows.Forms.Timer _pinTimer;
    private ToolStripMenuItem? _pinMenuItem;
    private ToolStripMenuItem? _clickMenuItem;
    private ToolStripMenuItem? _startupMenuItem;
    private Process? _viewerProc;
    private Icon? _customIcon;
    private Bitmap? _barIconBitmap;
    private bool _hotkeyRegistered;
    private bool _closingApp;
    private string _userDataDir = "";
    private readonly List<string> _interceptedExternalUrls = new();
    private bool _receivedGripDrag;
    private int _readyPort;

    private bool IsEphemeralMode => _opts != null && (_opts.SelfTest || !string.IsNullOrWhiteSpace(_opts.CaptureScreenshot));

    public DesktopWidgetForm(
        WidgetOptions opts,
        WidgetSettings settings,
        EventWaitHandle? activateEvent = null,
        EventWaitHandle? ackEvent = null)
    {
        _opts = opts;
        _settings = settings;
        _activateEvent = activateEvent;
        _ackEvent = ackEvent;

        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.Manual;
        ShowInTaskbar = !_settings.PinToDesktop;
        Text = "Dayline 달력";
        BackColor = Color.FromArgb(16, 28, 37);
        MinimumSize = new Size(768, 520);
        Bounds = ClampToScreen(new Rectangle(settings.X, settings.Y, settings.Width, settings.Height));
        Opacity = Math.Clamp(settings.Opacity, 0.35, 1.0);
        Padding = new Padding(1);

        _customIcon = Win32Native.LoadShellOrEmbeddedIcon("", 48);
        if (_customIcon != null)
        {
            Icon = _customIcon;
        }
        using (var barIco = Win32Native.LoadShellOrEmbeddedIcon("", 32))
        {
            if (barIco != null)
            {
                _barIconBitmap = barIco.ToBitmap();
            }
        }

        _dragBar = new Panel
        {
            Dock = DockStyle.Top,
            Height = 0,
            Visible = false,
            BackColor = Color.FromArgb(20, 34, 46),
            Padding = new Padding(0),
        };

        _brandGlyph = new PictureBox
        {
            Size = new Size(22, 22),
            SizeMode = PictureBoxSizeMode.Zoom,
            Image = _barIconBitmap,
            Dock = DockStyle.Left,
            Margin = new Padding(0, 4, 8, 4),
            Cursor = Cursors.SizeAll,
        };

        _titleLabel = new Label
        {
            Text = " DAYLINE 달력",
            ForeColor = Color.FromArgb(241, 246, 252),
            Font = new Font("Malgun Gothic", 9.5f, FontStyle.Bold),
            AutoSize = false,
            Dock = DockStyle.Left,
            Width = 126,
            TextAlign = ContentAlignment.MiddleLeft,
            Cursor = Cursors.SizeAll,
        };
        MouseEventHandler startDrag = (_, e) =>
        {
            if (e.Button != MouseButtons.Left || _settings.ClickThrough) return;
            ReleaseCapture();
            SendMessage(Handle, 0x00A1, HTCAPTION, 0);
        };
        _dragBar.MouseDown += startDrag;
        _brandGlyph.MouseDown += startDrag;
        _titleLabel.MouseDown += startDrag;

        _barButtons = new FlowLayoutPanel
        {
            Dock = DockStyle.Right,
            AutoSize = true,
            WrapContents = false,
            FlowDirection = FlowDirection.LeftToRight,
            BackColor = Color.Transparent,
            Margin = new Padding(0),
            Padding = new Padding(0),
        };

        Button MakeBarBtn(string text)
        {
            var btn = new Button
            {
                Text = text,
                AutoSize = true,
                Height = 29,
                FlatStyle = FlatStyle.Flat,
                ForeColor = Color.FromArgb(226, 236, 248),
                BackColor = Color.FromArgb(30, 46, 64),
                Font = new Font("Malgun Gothic", 8.5f, FontStyle.Bold),
                Padding = new Padding(7, 0, 7, 0),
                Margin = new Padding(4, 1, 0, 1),
                Cursor = Cursors.Hand,
                TabStop = false,
            };
            btn.FlatAppearance.BorderSize = 1;
            btn.FlatAppearance.BorderColor = Color.FromArgb(62, 86, 114);
            return btn;
        }

        _btnOpacity = MakeBarBtn($"투명 {Math.Round(Opacity * 100)}%");
        _btnOpacity.Click += (_, _) => CycleOpacity();

        _btnPin = MakeBarBtn("📌 바탕화면 고정");
        _btnPin.Click += (_, _) => SetPinToDesktop(!_settings.PinToDesktop);

        _btnLock = MakeBarBtn("🔒 클릭 잠금");
        _btnLock.Click += (_, _) =>
        {
            var next = !_settings.ClickThrough;
            SetClickThrough(next);
            if (next && !IsEphemeralMode && _tray != null)
            {
                _tray.ShowBalloonTip(3500, "Dayline 달력 클릭 잠금", "창을 다시 움직이려면 Ctrl+Alt+D를 누르거나 트레이 아이콘을 누르세요.", ToolTipIcon.Info);
            }
        };

        _btnEdit = MakeBarBtn("✏️ 일정 편집");
        _btnEdit.Click += (_, _) => OpenExternalUrl(_opts.StudioUrl);

        _btnMin = MakeBarBtn("─");
        _btnMin.Click += (_, _) =>
        {
            if (_settings.PinToDesktop) SetPinToDesktop(false);
            WindowState = FormWindowState.Minimized;
        };

        _btnClose = MakeBarBtn("✕");
        _btnClose.ForeColor = Color.FromArgb(254, 202, 202);
        _btnClose.Click += (_, _) =>
        {
            _closingApp = true;
            Close();
        };

        _barButtons.Controls.Add(_btnOpacity);
        _barButtons.Controls.Add(_btnPin);
        _barButtons.Controls.Add(_btnLock);
        _barButtons.Controls.Add(_btnEdit);
        _barButtons.Controls.Add(_btnMin);
        _barButtons.Controls.Add(_btnClose);

        _dragBar.Controls.Add(_barButtons);
        _dragBar.Controls.Add(_titleLabel);
        _dragBar.Controls.Add(_brandGlyph);

        _webView = new WebView2
        {
            Dock = DockStyle.Fill,
            DefaultBackgroundColor = Color.FromArgb(16, 28, 37),
        };

        Controls.Add(_webView);
        Controls.Add(_dragBar);

        if (!IsEphemeralMode)
        {
            _tray = new NotifyIcon
            {
                Icon = _customIcon ?? SystemIcons.Application,
                Text = "Dayline 달력",
                Visible = true,
                ContextMenuStrip = BuildTrayMenu(),
            };
            _tray.DoubleClick += (_, _) => BringWidgetForward();
        }

        _pinTimer = new System.Windows.Forms.Timer { Interval = 2000 };
        _pinTimer.Tick += (_, _) => EnforceDesktopLayer();

        SyncToolbarLabels();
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
            cp.ExStyle |= WS_EX_LAYERED;
            if (_settings != null && _settings.PinToDesktop)
            {
                cp.ExStyle |= WS_EX_TOOLWINDOW;
                cp.ExStyle &= ~WS_EX_APPWINDOW;
            }
            else
            {
                cp.ExStyle &= ~WS_EX_TOOLWINDOW;
                cp.ExStyle |= WS_EX_APPWINDOW;
            }
            return cp;
        }
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        try
        {
            var pref = Win32Native.DWMWCP_ROUND;
            Win32Native.DwmSetWindowAttribute(Handle, Win32Native.DWMWA_WINDOW_CORNER_PREFERENCE, ref pref, sizeof(int));
        }
        catch { }

        if (!IsEphemeralMode)
        {
            _hotkeyRegistered = RegisterHotKey(Handle, HOTKEY_ID, MOD_CONTROL | MOD_ALT, VK_D);
            try
            {
                _taskbarList = (ITaskbarList)new TaskbarListCom();
                _taskbarList.HrInit();
            }
            catch
            {
                _taskbarList = null;
            }
            WriteInstanceRecord(Handle);
        }
    }

    protected override void OnHandleDestroyed(EventArgs e)
    {
        if (_hotkeyRegistered)
        {
            try { UnregisterHotKey(Handle, HOTKEY_ID); } catch { }
            _hotkeyRegistered = false;
        }
        base.OnHandleDestroyed(e);
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WM_WINDOWPOSCHANGING && _settings.PinToDesktop && !IsEphemeralMode)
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
        menu.Items.Add("위젯 앞으로 가져오기", null, (_, _) => BringWidgetForward());
        menu.Items.Add("일정 새로고침", null, (_, _) => _webView.CoreWebView2?.Reload());
        menu.Items.Add("편집 화면 열기 (Studio)", null, (_, _) => OpenExternalUrl(_opts.StudioUrl));
        menu.Items.Add("브라우저에서 전체 달력 열기", null, (_, _) => OpenExternalUrl(_opts.FullUrl));
        menu.Items.Add(new ToolStripSeparator());

        _pinMenuItem = new ToolStripMenuItem("바탕화면에 고정")
        {
            Checked = _settings.PinToDesktop,
            CheckOnClick = true,
        };
        _pinMenuItem.Click += (_, _) => SetPinToDesktop(_pinMenuItem.Checked);
        menu.Items.Add(_pinMenuItem);

        _clickMenuItem = new ToolStripMenuItem("마우스 클릭 통과 잠금 (Ctrl+Alt+D)")
        {
            Checked = _settings.ClickThrough,
            CheckOnClick = true,
        };
        _clickMenuItem.Click += (_, _) => SetClickThrough(_clickMenuItem.Checked);
        menu.Items.Add(_clickMenuItem);

        var opacityMenu = new ToolStripMenuItem("투명도 조절");
        foreach (var pct in new[] { 45, 65, 80, 90, 100 })
        {
            var val = pct / 100.0;
            var item = new ToolStripMenuItem($"{pct}%");
            item.Click += (_, _) => SetOpacityLevel(val);
            opacityMenu.DropDownItems.Add(item);
        }
        menu.Items.Add(opacityMenu);

        _startupMenuItem = new ToolStripMenuItem("Windows 로그인 시 이 달력 위젯 열기")
        {
            Checked = IsStartupEnabled(_opts),
            CheckOnClick = true,
        };
        menu.Opening += (_, _) => _startupMenuItem.Checked = IsStartupEnabled(_opts);
        _startupMenuItem.Click += (_, _) =>
        {
            try { SetStartupEnabled(_startupMenuItem.Checked, _opts); }
            catch (Exception ex)
            {
                MessageBox.Show(this, ex.Message, "자동 시작 설정 실패", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
            _startupMenuItem.Checked = IsStartupEnabled(_opts);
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

    private void SyncToolbarLabels()
    {
        _btnOpacity.Text = $"투명 {Math.Round(Opacity * 100)}%";
        if (_settings.PinToDesktop)
        {
            _btnPin.Text = "📌 바탕화면 고정됨";
            _btnPin.ForeColor = Color.FromArgb(239, 165, 150);
            _btnPin.FlatAppearance.BorderColor = Color.FromArgb(239, 150, 56);
        }
        else
        {
            _btnPin.Text = "📌 바탕화면 고정";
            _btnPin.ForeColor = Color.FromArgb(226, 236, 248);
            _btnPin.FlatAppearance.BorderColor = Color.FromArgb(62, 86, 114);
        }
        if (_settings.ClickThrough)
        {
            _btnLock.Text = "🔓 잠금 중(Ctrl+Alt+D)";
            _btnLock.ForeColor = Color.FromArgb(251, 191, 36);
        }
        else
        {
            _btnLock.Text = "🔒 클릭 잠금";
            _btnLock.ForeColor = Color.FromArgb(226, 236, 248);
        }
        SyncWebWidgetState();
    }

    private void SetOpacityLevel(double val)
    {
        _settings.Opacity = Math.Clamp(val, 0.35, 1.0);
        Opacity = _settings.Opacity;
        SaveSettings(_settings);
        SyncToolbarLabels();
    }

    private void CycleOpacity()
    {
        double[] steps = { 0.90, 0.78, 0.62, 0.48, 1.00 };
        var cur = Opacity;
        var next = steps[0];
        for (var i = 0; i < steps.Length; i++)
        {
            if (Math.Abs(cur - steps[i]) < 0.05)
            {
                next = steps[(i + 1) % steps.Length];
                break;
            }
        }
        SetOpacityLevel(next);
    }

    private void SetPinToDesktop(bool pinned)
    {
        _settings.PinToDesktop = pinned;
        if (_pinMenuItem != null) _pinMenuItem.Checked = pinned;
        ApplyWindowFlags();
        SaveSettings(_settings);
        SyncToolbarLabels();
        if (pinned)
        {
            EnforceDesktopLayer();
        }
        else
        {
            BringWidgetForward(keepPinState: true);
        }
    }

    private void BringWidgetForward(bool keepPinState = false)
    {
        if (!keepPinState && _settings.PinToDesktop)
        {
            _settings.PinToDesktop = false;
            if (_pinMenuItem != null) _pinMenuItem.Checked = false;
        }
        if (_settings.ClickThrough)
        {
            SetClickThrough(false);
        }
        ApplyWindowFlags();
        SyncToolbarLabels();
        if (WindowState == FormWindowState.Minimized)
        {
            WindowState = FormWindowState.Normal;
        }
        Show();
        TopMost = true;
        TopMost = false;
        Activate();
        try { Win32Native.SetForegroundWindow(Handle); } catch { }
        WriteInstanceRecord(Handle);
        SaveSettings(_settings);
    }

    private async Task<Bitmap> RenderWidgetWindowBitmapAsync()
    {
        var w = Math.Max(768, Width);
        var h = Math.Max(520, Height);
        var canvas = new Bitmap(w, h, PixelFormat.Format32bppArgb);
        using var g = Graphics.FromImage(canvas);
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.Clear(Color.FromArgb(15, 23, 32));

        var webTop = 1;
        if (_dragBar.Visible && _dragBar.Height > 0)
        {
            using var barBmp = new Bitmap(Math.Max(1, _dragBar.Width), Math.Max(1, _dragBar.Height));
            _dragBar.DrawToBitmap(barBmp, new Rectangle(0, 0, barBmp.Width, barBmp.Height));
            g.DrawImage(barBmp, 1, 1);
            webTop = _dragBar.Height + 1;
        }

        if (_webView.CoreWebView2 != null)
        {
            using var ms = new MemoryStream();
            await _webView.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, ms);
            ms.Position = 0;
            using var webBmp = new Bitmap(ms);
            g.DrawImage(webBmp, new Rectangle(1, webTop, Math.Max(1, w - 2), Math.Max(1, h - webTop - 1)));
        }

        using (var borderPen = new Pen(Color.FromArgb(72, 99, 128), 1.5f))
        {
            g.DrawRectangle(borderPen, 1, 1, w - 3, h - 3);
        }
        return canvas;
    }

    private static Bitmap RenderDesktopComposite(Bitmap widgetBmp, double opacity, string shortcutPath)
    {
        const int width = 1600;
        const int height = 940;
        const int taskbarHeight = 52;
        var desktop = new Bitmap(width, height, PixelFormat.Format32bppArgb);
        using var g = Graphics.FromImage(desktop);
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
        g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;

        using (var bgBrush = new LinearGradientBrush(
            new Rectangle(0, 0, width, height),
            Color.FromArgb(14, 24, 38),
            Color.FromArgb(24, 42, 64),
            35f))
        {
            g.FillRectangle(bgBrush, 0, 0, width, height);
        }

        using (var glowBrush = new SolidBrush(Color.FromArgb(32, 239, 150, 56)))
        {
            g.FillEllipse(glowBrush, width - 720, -140, 680, 680);
        }
        using (var glowCoral = new SolidBrush(Color.FromArgb(26, 239, 165, 150)))
        {
            g.FillEllipse(glowCoral, -120, height - 520, 640, 640);
        }

        // Desktop shortcut tile on top-left desktop grid
        var tileX = 48;
        var tileY = 48;
        using (var tileBg = new SolidBrush(Color.FromArgb(88, 16, 28, 37)))
        using (var tileBorder = new Pen(Color.FromArgb(95, 113, 129, 142), 1.2f))
        {
            g.FillRectangle(tileBg, tileX - 10, tileY - 10, 120, 134);
            g.DrawRectangle(tileBorder, tileX - 10, tileY - 10, 120, 134);
        }
        using (var deskIco = Win32Native.LoadShellOrEmbeddedIcon(shortcutPath, 64))
        {
            if (deskIco != null)
            {
                using var icoBmp = deskIco.ToBitmap();
                g.DrawImage(icoBmp, tileX + 18, tileY + 4, 64, 64);
            }
        }
        using (var lblFont = new Font("Malgun Gothic", 10.5f, FontStyle.Bold))
        using (var lblBrush = new SolidBrush(Color.FromArgb(245, 248, 252)))
        using (var sf = new StringFormat { Alignment = StringAlignment.Center })
        {
            g.DrawString("Dayline 달력", lblFont, lblBrush, new RectangleF(tileX - 12, tileY + 76, 124, 40), sf);
        }

        // Real DaylineWidget window positioned cleanly on right desktop
        var wx = width - widgetBmp.Width - 64;
        var wy = 56;
        using (var shadow = new SolidBrush(Color.FromArgb(115, 0, 0, 0)))
        {
            g.FillRectangle(shadow, wx + 12, wy + 16, widgetBmp.Width, widgetBmp.Height);
        }
        using (var attrs = new ImageAttributes())
        {
            var cm = new ColorMatrix { Matrix33 = (float)Math.Clamp(opacity, 0.5, 1.0) };
            attrs.SetColorMatrix(cm, ColorMatrixFlag.Default, ColorAdjustType.Bitmap);
            g.DrawImage(
                widgetBmp,
                new Rectangle(wx, wy, widgetBmp.Width, widgetBmp.Height),
                0,
                0,
                widgetBmp.Width,
                widgetBmp.Height,
                GraphicsUnit.Pixel,
                attrs
            );
        }

        // Windows taskbar bar at bottom
        var barTop = height - taskbarHeight;
        using (var barBrush = new SolidBrush(Color.FromArgb(230, 15, 22, 32)))
        using (var barLine = new Pen(Color.FromArgb(70, 120, 145, 175), 1f))
        {
            g.FillRectangle(barBrush, 0, barTop, width, taskbarHeight);
            g.DrawLine(barLine, 0, barTop, width, barTop);
        }
        using (var tbIco = Win32Native.LoadShellOrEmbeddedIcon(shortcutPath, 32))
        {
            if (tbIco != null)
            {
                using var tbBmp = tbIco.ToBitmap();
                g.DrawImage(tbBmp, width / 2 - 14, barTop + 10, 28, 28);
            }
        }
        using (var pillBrush = new SolidBrush(Color.FromArgb(239, 150, 56)))
        {
            g.FillRectangle(pillBrush, width / 2 - 6, height - 5, 12, 3);
        }
        return desktop;
    }

    private async Task InitializeWidgetAsync()
    {
        try
        {
            ApplyWindowFlags();
            if (!IsEphemeralMode)
            {
                if (_activateEvent != null)
                {
                    _activateWaitHandle = ThreadPool.RegisterWaitForSingleObject(
                        _activateEvent,
                        (_, _) =>
                        {
                            try
                            {
                                if (!IsDisposed && IsHandleCreated)
                                {
                                    BeginInvoke(new Action(() =>
                                    {
                                        BringWidgetForward();
                                        try { _ackEvent?.Set(); } catch { }
                                    }));
                                }
                            }
                            catch { }
                        },
                        null,
                        Timeout.Infinite,
                        false
                    );
                }
                _pinTimer.Start();
                await ConnectWorkspaceAsync();
                if (IsDisposed || _closingApp) return;
            }

            var rootLocal = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "CVA-Dayline"
            );
            _userDataDir = IsEphemeralMode
                ? Path.Combine(Path.GetTempPath(), $"cva-dayline-wv2-ephemeral-{Guid.NewGuid():N}")
                : Path.Combine(rootLocal, "webview2-profile");
            Directory.CreateDirectory(_userDataDir);

            var env = await CoreWebView2Environment.CreateAsync(null, _userDataDir);
            await _webView.EnsureCoreWebView2Async(env);

            var core = _webView.CoreWebView2;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.WebMessageReceived += (_, e) => HandleWebWidgetMessage(e.WebMessageAsJson);
            core.NavigationCompleted += (_, e) =>
            {
                if (e.IsSuccess) SyncWebWidgetState();
                if (!IsEphemeralMode && !IsDisposed && !_closingApp)
                {
                    _readyPort = e.IsSuccess && Uri.TryCreate(core.Source, UriKind.Absolute, out var page)
                        && page.GetLeftPart(UriPartial.Path) == _opts.FullUrl
                        && Array.IndexOf(page.Query.TrimStart('?').Split('&'), "widget=1") >= 0 ? page.Port : -1;
                    WriteInstanceRecord(Handle);
                    Program.ReportReady(_opts, Environment.ProcessId, _readyPort);
                }
            };
            core.NewWindowRequested += (_, e) =>
            {
                e.Handled = true;
                if (!string.IsNullOrWhiteSpace(e.Uri))
                {
                    DispatchExternalUrl(e.Uri);
                }
            };

            if (!string.IsNullOrWhiteSpace(_opts.CaptureScreenshot))
            {
                var navDone = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                void CapHandler(object? s, CoreWebView2NavigationCompletedEventArgs e)
                {
                    core.NavigationCompleted -= CapHandler;
                    navDone.TrySetResult(e.IsSuccess);
                }
                core.NavigationCompleted += CapHandler;
                core.Navigate(_opts.Url);
                await Task.WhenAny(navDone.Task, Task.Delay(12000));
                try
                {
                    await core.ExecuteScriptAsync("document.fonts?.ready.then(() => true).catch(() => true)");
                }
                catch { }
                await Task.Delay(900);

                var shotPath = Path.GetFullPath(_opts.CaptureScreenshot);
                Directory.CreateDirectory(Path.GetDirectoryName(shotPath)!);
                using var widgetBmp = await RenderWidgetWindowBitmapAsync();
                widgetBmp.Save(shotPath, ImageFormat.Png);

                if (!string.IsNullOrWhiteSpace(_opts.DesktopComposite))
                {
                    var compPath = Path.GetFullPath(_opts.DesktopComposite);
                    Directory.CreateDirectory(Path.GetDirectoryName(compPath)!);
                    using var compBmp = RenderDesktopComposite(widgetBmp, Opacity, _opts.ShortcutPath);
                    compBmp.Save(compPath, ImageFormat.Png);
                }

                Console.WriteLine(JsonSerializer.Serialize(new
                {
                    ok = true,
                    screenshotPath = shotPath,
                    desktopComposite = _opts.DesktopComposite,
                    width = widgetBmp.Width,
                    height = widgetBmp.Height,
                    desktop = Win32Native.GetCurrentDesktopName(),
                    hasCustomIcon = _customIcon != null,
                }));
                _closingApp = true;
                Close();
                return;
            }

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
                            for (var attempt = 0; attempt < 15; attempt++)
                            {
                                var hasCal = await core.ExecuteScriptAsync("document.querySelectorAll('#calendar .calendar-day').length > 0");
                                if (hasCal.Contains("true", StringComparison.OrdinalIgnoreCase)) break;
                                await Task.Delay(120);
                            }
                            await core.ExecuteScriptAsync(@"(() => {
                                const grip = document.querySelector('.dw-drag-grip');
                                if (grip?.getBoundingClientRect().width) {
                                    grip.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, isPrimary: true, button: 0 }));
                                }
                                document.querySelector('#dw-btn-meet')?.click();
                                document.querySelector('#dw-btn-edit')?.click();
                                document.querySelector('#dw-btn-web')?.click();
                                const btn = [...document.querySelectorAll('#calendar .calendar-day .mobile-date')].find((b) => {
                                    const cell = b.closest('.calendar-day');
                                    return cell && cell.querySelector('.calendar-event');
                                }) || document.querySelector('#calendar .calendar-day .mobile-date');
                                btn?.click();
                                return true;
                            })()");
                            await Task.Delay(350);
                            await core.ExecuteScriptAsync(@"(() => {
                                document.querySelector('.event-edit-jump')?.click();
                                document.querySelector('.widget-day-edit-link')?.click();
                                return true;
                            })()");
                            await Task.Delay(300);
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
                    desktop = Win32Native.GetCurrentDesktopName(),
                    isInteractiveDefault = Win32Native.IsInteractiveDefaultDesktop(),
                    exStyleToolWindow = (exStyle & WS_EX_TOOLWINDOW) != 0,
                    pinnedBottom = _settings.PinToDesktop,
                    showInTaskbar = ShowInTaskbar,
                    hasCustomIcon = _customIcon != null,
                    toolbarButtonCount = _barButtons.Controls.Count,
                    opacity = Opacity,
                    widgetDomReady,
                    navCompleted,
                    navSuccess,
                    webErrorStatus,
                    navHref,
                    rawWidget,
                    receivedGripDrag = _receivedGripDrag,
                    interceptedExternalUrls = _interceptedExternalUrls.ToArray(),
                    url = _opts.Url,
                };
                Console.WriteLine(JsonSerializer.Serialize(receipt));
                _closingApp = true;
                Close();
                return;
            }

            core.Navigate(_opts.Url);
            if (_settings.PinToDesktop)
            {
                EnforceDesktopLayer();
            }
            else
            {
                Show();
                Activate();
                try { Win32Native.SetForegroundWindow(Handle); } catch { }
            }
            WriteInstanceRecord(Handle);
        }
        catch (Exception ex)
        {
            if (IsEphemeralMode)
            {
                Console.WriteLine(JsonSerializer.Serialize(new { ok = false, error = ex.Message }));
                Environment.ExitCode = 1;
                _closingApp = true;
                Close();
            }
            else
            {
                _readyPort = -1;
                if (IsHandleCreated) WriteInstanceRecord(Handle);
                Program.ReportReady(_opts, Environment.ProcessId, _readyPort);
                _tray?.ShowBalloonTip(4000, "DAYLINE 위젯", $"초기화 중 오류: {ex.Message}", ToolTipIcon.Warning);
            }
        }
    }

    private void ApplyWindowFlags()
    {
        if (!IsHandleCreated) return;
        var cur = GetWindowLongPtr(Handle, GWL_EXSTYLE).ToInt64();
        var next = cur | WS_EX_LAYERED;
        if (_settings.PinToDesktop)
        {
            next |= WS_EX_TOOLWINDOW;
            next &= ~((long)WS_EX_APPWINDOW);
        }
        else
        {
            next &= ~((long)WS_EX_TOOLWINDOW);
            next |= WS_EX_APPWINDOW;
        }
        if (_settings.ClickThrough) next |= WS_EX_TRANSPARENT;
        else next &= ~((long)WS_EX_TRANSPARENT);
        SetWindowLongPtr(Handle, GWL_EXSTYLE, new IntPtr(next));
        SetWindowPos(Handle, IntPtr.Zero, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
        if (!IsEphemeralMode && _taskbarList != null)
        {
            try
            {
                if (_settings.PinToDesktop) _taskbarList.DeleteTab(Handle);
                else _taskbarList.AddTab(Handle);
            }
            catch { }
        }
    }

    private void SetClickThrough(bool enabled)
    {
        _settings.ClickThrough = enabled;
        if (_clickMenuItem != null) _clickMenuItem.Checked = enabled;
        ApplyWindowFlags();
        SaveSettings(_settings);
        SyncToolbarLabels();
    }

    private void SyncWebWidgetState()
    {
        try
        {
            if (_webView?.CoreWebView2 == null) return;
            var payload = JsonSerializer.Serialize(new
            {
                type = "widgetState",
                opacity = Math.Round(Opacity, 2),
                pinToDesktop = _settings.PinToDesktop,
                clickThrough = _settings.ClickThrough,
                studioUrl = _opts.StudioUrl,
                fullUrl = _opts.FullUrl,
            });
            _webView.CoreWebView2.PostWebMessageAsJson(payload);
        }
        catch { }
    }

    private void HandleWebWidgetMessage(string rawJson)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(rawJson)) return;
            using var doc = JsonDocument.Parse(rawJson);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return;
            var msgType = doc.RootElement.TryGetProperty("type", out var tProp) ? tProp.GetString() ?? "" : "";
            switch (msgType)
            {
                case "ready":
                    SyncWebWidgetState();
                    break;
                case "startDrag":
                    if (_opts.SelfTest)
                    {
                        _receivedGripDrag = true;
                        break;
                    }
                    if (!_settings.ClickThrough && IsHandleCreated)
                    {
                        ReleaseCapture();
                        SendMessage(Handle, 0x00A1, HTCAPTION, 0);
                    }
                    break;
                case "startResize":
                    if (!_settings.ClickThrough && IsHandleCreated)
                    {
                        ReleaseCapture();
                        SendMessage(Handle, 0x00A1, HTBOTTOMRIGHT, 0);
                    }
                    break;
                case "setOpacity":
                    if (doc.RootElement.TryGetProperty("opacity", out var opProp) && opProp.TryGetDouble(out var rawVal))
                    {
                        var pctVal = rawVal > 1.0 ? rawVal / 100.0 : rawVal;
                        SetOpacityLevel(pctVal);
                    }
                    break;
                case "cycleOpacity":
                    CycleOpacity();
                    break;
                case "togglePin":
                    SetPinToDesktop(!_settings.PinToDesktop);
                    break;
                case "toggleLock":
                {
                    var next = !_settings.ClickThrough;
                    SetClickThrough(next);
                    if (next && !IsEphemeralMode && _tray != null)
                    {
                        _tray.ShowBalloonTip(3500, "Dayline 달력 클릭 잠금", "창을 다시 움직이려면 Ctrl+Alt+D를 누르거나 트레이 아이콘을 누르세요.", ToolTipIcon.Info);
                    }
                    break;
                }
                case "openExternal":
                {
                    var candidate = doc.RootElement.TryGetProperty("url", out var urlProp) ? urlProp.GetString() ?? "" : "";
                    if (!string.IsNullOrWhiteSpace(candidate))
                    {
                        DispatchExternalUrl(candidate);
                    }
                    else
                    {
                        var target = doc.RootElement.TryGetProperty("target", out var tgtProp) ? tgtProp.GetString() ?? "" : "";
                        if (string.Equals(target, "studio", StringComparison.OrdinalIgnoreCase))
                        {
                            DispatchExternalUrl(_opts.StudioUrl);
                        }
                        else if (string.Equals(target, "full", StringComparison.OrdinalIgnoreCase))
                        {
                            DispatchExternalUrl(_opts.FullUrl);
                        }
                    }
                    break;
                }
                case "minimize":
                    if (_settings.PinToDesktop) SetPinToDesktop(false);
                    WindowState = FormWindowState.Minimized;
                    break;
                case "close":
                    _closingApp = true;
                    Close();
                    break;
            }
        }
        catch { }
    }

    private string ResolveExternalUri(string candidate)
    {
        if (string.IsNullOrWhiteSpace(candidate)) return "";
        if (Uri.TryCreate(candidate, UriKind.Absolute, out var abs)
            && (abs.Scheme == "http" || abs.Scheme == "https"))
        {
            return abs.AbsoluteUri;
        }
        if (Uri.TryCreate(_opts.FullUrl, UriKind.Absolute, out var baseUri)
            && Uri.TryCreate(baseUri, candidate, out var rel)
            && (rel.Scheme == "http" || rel.Scheme == "https"))
        {
            return rel.AbsoluteUri;
        }
        return "";
    }

    private void DispatchExternalUrl(string rawUrl)
    {
        var resolved = ResolveExternalUri(rawUrl);
        if (string.IsNullOrWhiteSpace(resolved)) return;
        if (_opts.SelfTest)
        {
            _interceptedExternalUrls.Add(resolved);
            return;
        }
        OpenExternalUrl(resolved);
    }

    private void EnforceDesktopLayer()
    {
        if (!_settings.PinToDesktop || IsEphemeralMode || !IsHandleCreated) return;
        if (WindowState == FormWindowState.Minimized)
        {
            WindowState = FormWindowState.Normal;
        }
        SetWindowPos(Handle, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }

    private async Task ConnectWorkspaceAsync()
    {
        // A direct URL launch has no local workspace to open.
        if (string.IsNullOrWhiteSpace(_opts.Workspace)) return;
        var origin = $"http://127.0.0.1:{_opts.Port}";
        var widgetQuery = Uri.TryCreate(_opts.Url, UriKind.Absolute, out var initial) && initial.Query.Length > 1
            ? initial.Query : "?widget=1";
        _opts.Url = _opts.FullUrl = _opts.StudioUrl = "";
        if (!await IsWorkspaceServerAsync(origin))
        {
            if (IsDisposed || _closingApp) return;
            if (!File.Exists(_opts.CliEntry))
                throw new InvalidOperationException("달력을 실행할 파일이 없습니다. DAYLINE 설치 폴더를 확인해 주세요.");

            // The widget owns a viewer only. Scheduled collection is managed separately.
            // Older shortcuts only supplied the CLI and relied on a system installation.
            var nodeExe = _opts.NodeExe;
            if (string.IsNullOrWhiteSpace(nodeExe)) nodeExe = "node";
            else if (!Path.IsPathFullyQualified(nodeExe) || !File.Exists(nodeExe))
                throw new InvalidOperationException("달력을 실행할 Node.js 파일을 찾을 수 없습니다. DAYLINE에서 위젯을 다시 설치해 주세요.");
            var psi = new ProcessStartInfo(nodeExe)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
            };
            psi.ArgumentList.Add(_opts.CliEntry);
            psi.ArgumentList.Add("serve");
            psi.ArgumentList.Add("--workspace");
            psi.ArgumentList.Add(_opts.Workspace);
            psi.ArgumentList.Add("--port");
            psi.ArgumentList.Add("0");
            _viewerProc = Process.Start(psi) ?? throw new InvalidOperationException("달력을 시작할 수 없습니다.");
            var line = await _viewerProc.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(20));
            if (line == null) throw new InvalidOperationException("달력 서버가 종료되었습니다. 작업 폴더를 확인해 주세요.");
            using var ready = JsonDocument.Parse(line);
            var reported = ready.RootElement.GetProperty("origin").GetString();
            if (!Uri.TryCreate(reported, UriKind.Absolute, out var uri) ||
                uri.Scheme != "http" || uri.Host != "127.0.0.1" || uri.Port <= 0)
                throw new InvalidOperationException("로컬 달력 주소를 확인할 수 없습니다.");
            origin = $"http://127.0.0.1:{uri.Port}";
        }
        _opts.Url = origin + "/" + widgetQuery;
        _opts.FullUrl = origin + "/";
        _opts.StudioUrl = origin + "/studio/";
    }

    private static async Task<bool> IsWorkspaceServerAsync(string origin)
    {
        using var http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseProxy = false })
        {
            Timeout = TimeSpan.FromMilliseconds(900),
            MaxResponseContentBufferSize = 65536,
        };
        try
        {
            using var probe = await http.GetAsync(origin + "/api/health");
            if (!probe.IsSuccessStatusCode) return false;
            using var status = JsonDocument.Parse(await probe.Content.ReadAsStringAsync());
            return status.RootElement.ValueKind == JsonValueKind.Object &&
                status.RootElement.TryGetProperty("workspaceId", out var id) &&
                id.ValueKind == JsonValueKind.String && id.GetString() == Program.WorkspaceId;
        }
        catch (Exception e) when (e is HttpRequestException or OperationCanceledException or JsonException)
        {
            return false;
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
        if (IsEphemeralMode || WindowState != FormWindowState.Normal) return;
        _settings.X = Location.X;
        _settings.Y = Location.Y;
        _settings.Width = Width;
        _settings.Height = Height;
        SaveSettings(_settings);
    }

    private void OnFormClosing(object? sender, FormClosingEventArgs e)
    {
        if (!_closingApp && !IsEphemeralMode && e.CloseReason == CloseReason.UserClosing)
        {
            e.Cancel = true;
            return;
        }
        _pinTimer.Stop();
        try { _activateWaitHandle?.Unregister(null); } catch { }
        _activateWaitHandle = null;
        if (_hotkeyRegistered && IsHandleCreated)
        {
            try { UnregisterHotKey(Handle, HOTKEY_ID); } catch { }
            _hotkeyRegistered = false;
        }
        if (_tray != null)
        {
            _tray.Visible = false;
            _tray.Dispose();
        }
        if (!IsEphemeralMode)
        {
            ClearInstanceRecordIfOwned();
        }
        try
        {
            if (_viewerProc is { HasExited: false })
            {
                _viewerProc.Kill(entireProcessTree: true);
            }
        }
        catch { }
        finally { _viewerProc?.Dispose(); }
        if (IsEphemeralMode && !string.IsNullOrWhiteSpace(_userDataDir))
        {
            try { _webView.Dispose(); } catch { }
            try { Directory.Delete(_userDataDir, recursive: true); } catch { }
        }
    }

    private static Rectangle ClampToScreen(Rectangle desired)
    {
        var area = Screen.PrimaryScreen?.WorkingArea ?? Screen.FromRectangle(desired).WorkingArea;
        var w = Math.Clamp(desired.Width, 768, Math.Max(780, area.Width));
        var h = Math.Clamp(desired.Height, 520, Math.Max(540, area.Height));
        var xRaw = desired.X < 0 ? area.Left + Math.Max(20, (area.Width - w) / 2) : desired.X;
        var yRaw = desired.Y < 0 ? area.Top + Math.Max(20, (area.Height - h) / 2) : desired.Y;
        var x = Math.Clamp(xRaw, area.Left, Math.Max(area.Left, area.Right - w));
        var y = Math.Clamp(yRaw, area.Top, Math.Max(area.Top, area.Bottom - h));
        return new Rectangle(x, y, w, h);
    }

    private static string AppRootLocal() => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "CVA-Dayline"
    );

    private static string SettingsPath() => Path.Combine(AppRootLocal(), "widget-settings.json");

    public static string InstanceRecordPath() => Path.Combine(AppRootLocal(),
        Program.WorkspaceId.Length == 0 ? "widget-instance.json" : $"widget-instance-{Program.WorkspaceId}.json");

    private void WriteInstanceRecord(IntPtr hwnd)
    {
        try
        {
            var path = InstanceRecordPath();
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            using var me = Process.GetCurrentProcess();
            var rec = new WidgetInstanceRecord
            {
                Pid = me.Id,
                Hwnd = hwnd.ToInt64(),
                ReadyPort = _readyPort,
                Desktop = Win32Native.GetCurrentDesktopName(),
                SessionId = me.SessionId,
                StartedAt = me.StartTime.ToUniversalTime(),
            };
            File.WriteAllText(path, JsonSerializer.Serialize(rec));
        }
        catch { }
    }

    private static void ClearInstanceRecordIfOwned()
    {
        try
        {
            var path = InstanceRecordPath();
            if (!File.Exists(path)) return;
            var rec = JsonSerializer.Deserialize<WidgetInstanceRecord>(File.ReadAllText(path));
            if (rec?.Pid == Environment.ProcessId)
            {
                File.Delete(path);
            }
        }
        catch { }
    }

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

    private static bool OwnsStartup(object? command, WidgetOptions opts)
    {
        if (command is not string value || string.IsNullOrWhiteSpace(opts.Workspace)) return false;
        var match = Regex.Match(value, """^"([^"]+)" --port [0-9]+ --workspace "([^"]+)"(?: --cli-entry "[^"]+")?(?: --node-exe "[^"]+")?$""");
        return match.Success
            && string.Equals(match.Groups[1].Value, Environment.ProcessPath, StringComparison.OrdinalIgnoreCase)
            && string.Equals(match.Groups[2].Value, opts.Workspace, StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsStartupEnabled(WidgetOptions opts)
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(RunRegistryPath, false);
            return OwnsStartup(key?.GetValue(RunValueName), opts);
        }
        catch { return false; }
    }

    private static void SetStartupEnabled(bool enable, WidgetOptions opts)
    {
        if (string.IsNullOrWhiteSpace(opts.Workspace))
            throw new InvalidOperationException("자동으로 열 달력을 먼저 선택해 주세요.");
        using var key = Registry.CurrentUser.CreateSubKey(RunRegistryPath, true)
            ?? throw new InvalidOperationException("Windows 자동 시작 설정을 열 수 없습니다.");
        var current = key.GetValue(RunValueName);
        if (current != null && !OwnsStartup(current, opts))
            throw new InvalidOperationException("다른 달력이나 설치본에 자동 시작이 설정되어 있습니다. 해당 달력에서 먼저 해제해 주세요.");
        if (!enable)
        {
            if (current != null) key.DeleteValue(RunValueName);
            return;
        }
        var exe = Environment.ProcessPath;
        if (!File.Exists(exe) || !File.Exists(opts.CliEntry) ||
            (!string.IsNullOrEmpty(opts.NodeExe) && !File.Exists(opts.NodeExe)))
            throw new InvalidOperationException("실행 파일이 없습니다. DAYLINE 위젯 설치 경로를 확인해 주세요.");
        var args = new List<string> { $"--port {opts.Port}", $"--workspace \"{opts.Workspace}\"", $"--cli-entry \"{opts.CliEntry}\"" };
        if (!string.IsNullOrWhiteSpace(opts.NodeExe)) args.Add($"--node-exe \"{opts.NodeExe}\"");
        key.SetValue(RunValueName, $"\"{exe}\" {string.Join(" ", args)}");
    }
}

internal static class Program
{
    internal static string WorkspaceId { get; private set; } = "";
    private const string MutexName = @"Local\CVADaylineWidget_Mutex_Default_v2";
    private const string ActivateEventName = @"Local\CVADaylineWidget_Activate_Default_v2";
    private const string AckEventName = @"Local\CVADaylineWidget_Ack_Default_v2";

    private static bool IsVerifiedDaylineWidgetProcess(Process proc, WidgetInstanceRecord? rec = null)
    {
        try
        {
            if (proc.HasExited) return false;
            if (!string.Equals(proc.ProcessName, "DaylineWidget", StringComparison.OrdinalIgnoreCase)) return false;
            if (rec != null && rec.StartedAt != default)
            {
                var diffSec = Math.Abs((proc.StartTime.ToUniversalTime() - rec.StartedAt.UtcDateTime).TotalSeconds);
                if (diffSec > 180.0) return false;
            }
            return true;
        }
        catch
        {
            return false;
        }
    }

    public static void ReportReady(WidgetOptions opts, int pid, int port)
    {
        if (!opts.ReportReady) return;
        opts.ReportReady = false;
        try
        {
            Console.WriteLine(JsonSerializer.Serialize(new
            {
                ok = port > 0, pid, port, workspaceId = WorkspaceId,
            }));
            Console.Out.Flush();
        }
        catch (IOException) { } // The launcher can exit before WebView2 starts.
    }

    private static void ReportActivatedWidget(WidgetOptions opts)
    {
        if (!opts.ReportReady) return;
        // The owning form updates its existing instance record before acknowledging.
        // A second launch can arrive while the first is still starting its viewer.
        var wait = Stopwatch.StartNew();
        while (wait.Elapsed < TimeSpan.FromSeconds(25))
        {
            try
            {
                var rec = JsonSerializer.Deserialize<WidgetInstanceRecord>(
                    File.ReadAllText(DesktopWidgetForm.InstanceRecordPath()));
                if (rec == null || rec.ReadyPort is not int port || rec.Pid <= 0 || port < 0) break;
                if (port > 0)
                {
                    using var holder = Process.GetProcessById(rec.Pid);
                    if (!IsVerifiedDaylineWidgetProcess(holder, rec) || rec.SessionId != holder.SessionId ||
                        !Win32Native.IsWindow(new IntPtr(rec.Hwnd))) break;
                    ReportReady(opts, rec.Pid, port);
                    return;
                }
            }
            catch (IOException) { }
            catch (JsonException) { }
            catch (Exception) { break; }
            Thread.Sleep(100);
        }
        ReportReady(opts, 0, 0);
    }

    private static void ReclaimStaleGhosts()
    {
        var me = Process.GetCurrentProcess();
        var myPid = me.Id;
        var mySession = me.SessionId;
        var recPath = DesktopWidgetForm.InstanceRecordPath();
        WidgetInstanceRecord? rec = null;
        try
        {
            if (File.Exists(recPath))
            {
                rec = JsonSerializer.Deserialize<WidgetInstanceRecord>(File.ReadAllText(recPath));
            }
        }
        catch { }

        if (rec != null && rec.SessionId == mySession && rec.Pid > 0 && rec.Pid != myPid)
        {
            try
            {
                using var holder = Process.GetProcessById(rec.Pid);
                var ageSec = (DateTimeOffset.UtcNow - rec.StartedAt).TotalSeconds;
                var badDesktop = !string.Equals(rec.Desktop, "Default", StringComparison.OrdinalIgnoreCase);
                var deadHwnd = rec.Hwnd <= 0 || !Win32Native.IsWindow(new IntPtr(rec.Hwnd));
                if (IsVerifiedDaylineWidgetProcess(holder, rec) && (badDesktop || (ageSec > 5.0 && deadHwnd)))
                {
                    holder.Kill(entireProcessTree: true);
                    holder.WaitForExit(1500);
                }
            }
            catch { }
        }
    }

    [STAThread]
    private static void Main(string[] args)
    {
        var opts = ParseArgs(args);
        if (!string.IsNullOrWhiteSpace(opts.Workspace))
        {
            opts.Workspace = Path.TrimEndingDirectorySeparator(Path.GetFullPath(opts.Workspace));
            WorkspaceId = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(opts.Workspace.ToUpperInvariant())));
        }

        if (opts.ProbeDesktop)
        {
            var desk = Win32Native.GetCurrentDesktopName();
            Console.WriteLine(JsonSerializer.Serialize(new
            {
                ok = true,
                desktop = desk,
                reportsReady = true,
                isInteractiveDefault = Win32Native.IsInteractiveDefaultDesktop(),
                sessionId = Process.GetCurrentProcess().SessionId,
            }));
            return;
        }

        var ephemeral = opts.SelfTest || !string.IsNullOrWhiteSpace(opts.CaptureScreenshot);
        if (!ephemeral && !Win32Native.IsInteractiveDefaultDesktop())
        {
            Console.WriteLine(JsonSerializer.Serialize(new
            {
                ok = false,
                code = "NON_DEFAULT_DESKTOP_BLOCKED",
                desktop = Win32Native.GetCurrentDesktopName(),
            }));
            Environment.ExitCode = 2;
            return;
        }

        Mutex? instanceMutex = null;
        EventWaitHandle? activateEvent = null;
        EventWaitHandle? ackEvent = null;
        if (!ephemeral)
        {
            ReclaimStaleGhosts();
            instanceMutex = new Mutex(false, MutexName + WorkspaceId);
            activateEvent = new EventWaitHandle(false, EventResetMode.AutoReset, ActivateEventName + WorkspaceId);
            ackEvent = new EventWaitHandle(false, EventResetMode.AutoReset, AckEventName + WorkspaceId);

            bool hasLock;
            try
            {
                hasLock = instanceMutex.WaitOne(150);
            }
            catch (AbandonedMutexException)
            {
                hasLock = true;
            }

            if (!hasLock)
            {
                try
                {
                    ackEvent.Reset();
                    activateEvent.Set();
                    if (ackEvent.WaitOne(1800))
                    {
                        ReportActivatedWidget(opts);
                        activateEvent.Dispose();
                        ackEvent.Dispose();
                        instanceMutex.Dispose();
                        return;
                    }
                }
                catch { }

                // Existing holder did not acknowledge within 1.8s: evict zombie process & reclaim lock.
                try
                {
                    if (File.Exists(DesktopWidgetForm.InstanceRecordPath()))
                    {
                        var rec = JsonSerializer.Deserialize<WidgetInstanceRecord>(File.ReadAllText(DesktopWidgetForm.InstanceRecordPath()));
                        if (rec != null && rec.SessionId == Process.GetCurrentProcess().SessionId && rec.Pid > 0 && rec.Pid != Environment.ProcessId)
                        {
                            try
                            {
                                using var z = Process.GetProcessById(rec.Pid);
                                if (IsVerifiedDaylineWidgetProcess(z, rec))
                                {
                                    z.Kill(entireProcessTree: true);
                                    z.WaitForExit(1500);
                                }
                            }
                            catch { }
                        }
                    }
                }
                catch { }

                try
                {
                    hasLock = instanceMutex.WaitOne(1200);
                }
                catch (AbandonedMutexException)
                {
                    hasLock = true;
                }
                if (!hasLock)
                {
                    activateEvent.Dispose();
                    ackEvent.Dispose();
                    instanceMutex.Dispose();
                    return;
                }
            }
        }

        ApplicationConfiguration.Initialize();
        var settings = DesktopWidgetForm.LoadSettings(opts);
        using var form = new DesktopWidgetForm(opts, settings, activateEvent, ackEvent);
        Application.Run(form);

        activateEvent?.Dispose();
        ackEvent?.Dispose();
        if (instanceMutex != null)
        {
            try { instanceMutex.ReleaseMutex(); } catch { }
            instanceMutex.Dispose();
        }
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
            else if (a == "--node-exe") opts.NodeExe = Next();
            else if (a == "--port" && int.TryParse(Next(), out var p)) opts.Port = p;
            else if (a == "--opacity" && double.TryParse(Next(), out var op)) opts.OpacityOverride = op;
            else if (a == "--pin-desktop" && bool.TryParse(Next(), out var pin)) opts.PinDesktopOverride = pin;
            else if (a == "--click-through" && bool.TryParse(Next(), out var ct)) opts.ClickThroughOverride = ct;
            else if (a == "--self-test") opts.SelfTest = true;
            else if (a == "--probe-desktop") opts.ProbeDesktop = true;
            else if (a == "--report-ready") opts.ReportReady = true;
            else if (a == "--capture-screenshot") opts.CaptureScreenshot = Next();
            else if (a == "--shortcut-path") opts.ShortcutPath = Next();
            else if (a == "--desktop-composite") opts.DesktopComposite = Next();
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
