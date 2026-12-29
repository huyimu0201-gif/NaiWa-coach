using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;

sealed partial class CoachWindow
{
    const int QuitCommand = 0x7110; // User-defined system menu IDs must be below 0xF000.
    const int ActivateMessage = 0x8001; // WM_APP + 1, paired with desktop._restore_window.
    NotifyIcon tray;
    ContextMenuStrip trayMenu;
    ActivationWindow activation;
    ToolStripMenuItem openItem, quitItem, stayInTray;
    Font trayFont;
    bool explained;
    string ClosePreference { get { return Path.Combine(profile, "close-behavior"); } }
    bool quitting;
    bool IsShuttingDown { get { return quitting || IsDisposed || Disposing; } }
    bool englishMenu = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName != "zh";
    string QuitLabel { get { return englishMenu ? "Quit NaiWa Coach" : "退出程序"; } }

    [DllImport("user32.dll")]
    static extern IntPtr GetSystemMenu(IntPtr window, bool revert);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool AppendMenu(IntPtr menu, int flags, IntPtr item, string label);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool ModifyMenu(IntPtr menu, int command, int flags, IntPtr item, string label);
    [DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")]
    static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool SetProp(IntPtr window, string name, IntPtr value);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr RemoveProp(IntPtr window, string name);

    // A message-only window stays addressable while the form is hidden. The
    // per-library key is the same opaque hash as the owner's named job. No
    // focus polling, global hotkey, network endpoint or web-to-quit bridge.
    sealed class ActivationWindow : NativeWindow
    {
        readonly CoachWindow owner;

        public ActivationWindow(CoachWindow owner)
        {
            this.owner = owner;
            CreateHandle(new CreateParams {
                Parent = (IntPtr)(-3), // HWND_MESSAGE
                Caption = "NaiWa.Activate." + Path.GetFileName(owner.profile)
            });
            Pulse();
            SetProp(Handle, "NaiWa.Origin", Origin);
        }

        IntPtr Origin { get { return (IntPtr)(owner.home.Port |
            (owner.home.Scheme == Uri.UriSchemeHttps ? 0x10000 : 0)); } }

        public void Pulse() { SetProp(Handle, "NaiWa.Pump", (IntPtr)(Environment.TickCount | 1)); }
        public override void DestroyHandle()
        {
            RemoveProp(Handle, "NaiWa.Origin");
            RemoveProp(Handle, "NaiWa.Pump");
            base.DestroyHandle();
        }

        protected override void WndProc(ref Message message)
        {
            if (message.Msg != ActivateMessage) {
                base.WndProc(ref message);
                return;
            }
            if (owner.IsShuttingDown) return;
            owner.RestoreWindow();
            // Return the existing loopback origin for a second "desktop --json".
            message.Result = Origin; // Compatibility with older launchers.
        }
    }

    sealed class PrismTrayRenderer : ToolStripProfessionalRenderer
    {
        public static readonly Color Surface = Color.FromArgb(0x16, 0x1f, 0x24);
        public static readonly Color Ink = Color.FromArgb(0xed, 0xf4, 0xf3);
        static readonly Color Hairline = Color.FromArgb(0x2b, 0x3c, 0x44);
        static readonly Color Hover = Color.FromArgb(0x23, 0x33, 0x3b);
        static readonly Color Mint = Color.FromArgb(0x64, 0xe2, 0xc4);

        public PrismTrayRenderer() { RoundedEdges = false; }

        protected override void OnRenderToolStripBackground(ToolStripRenderEventArgs e)
        {
            e.Graphics.Clear(Surface);
        }

        protected override void OnRenderToolStripBorder(ToolStripRenderEventArgs e)
        {
            using (var pen = new Pen(Hairline))
                e.Graphics.DrawRectangle(pen, 0, 0, e.ToolStrip.Width - 1, e.ToolStrip.Height - 1);
        }

        // Retain WinForms' DPI-aware check layout without its gradient gutter.
        protected override void OnRenderImageMargin(ToolStripRenderEventArgs e) { }

        protected override void OnRenderMenuItemBackground(ToolStripItemRenderEventArgs e)
        {
            if (!e.Item.Selected && !e.Item.Pressed) return;
            var bounds = new Rectangle(0, 0, e.Item.Width, e.Item.Height);
            int pad = Math.Max(1, (int)Math.Round(2 * e.Graphics.DpiX / 96));
            bounds.Inflate(-2 * pad, -pad);
            int d = Math.Min(bounds.Height, 8 * pad);
            if (d <= 0 || bounds.Width < d) return;
            var state = e.Graphics.Save();
            using (var path = new GraphicsPath())
            using (var brush = new SolidBrush(Hover)) {
                path.AddArc(bounds.Left, bounds.Top, d, d, 180, 90);
                path.AddArc(bounds.Right - d, bounds.Top, d, d, 270, 90);
                path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
                path.AddArc(bounds.Left, bounds.Bottom - d, d, d, 90, 90);
                path.CloseFigure();
                e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                e.Graphics.FillPath(brush, path);
            }
            e.Graphics.Restore(state);
        }

        protected override void OnRenderItemCheck(ToolStripItemImageRenderEventArgs e)
        {
            var box = e.ImageRectangle;
            float x = box.Left + box.Width / 2f, y = e.Item.Height / 2f;
            float scale = e.Graphics.DpiX / 96f;
            var state = e.Graphics.Save();
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            using (var pen = new Pen(Mint, 2f * scale)) {
                pen.StartCap = pen.EndCap = LineCap.Round;
                pen.LineJoin = LineJoin.Round;
                e.Graphics.DrawLines(pen, new[] {
                    new PointF(x - 5 * scale, y), new PointF(x - 1.5f * scale, y + 3.5f * scale),
                    new PointF(x + 5 * scale, y - 4 * scale)
                });
            }
            e.Graphics.Restore(state);
        }

        protected override void OnRenderSeparator(ToolStripSeparatorRenderEventArgs e)
        {
            int inset = (int)Math.Round(12 * e.Graphics.DpiX / 96);
            int y = e.Item.Height / 2;
            using (var pen = new Pen(Hairline))
                e.Graphics.DrawLine(pen, inset, y, e.Item.Width - inset, y);
        }
    }

    void InitializeTray()
    {
        trayFont = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Regular, GraphicsUnit.Point);
        trayMenu = new ContextMenuStrip {
            Font = trayFont, Renderer = new PrismTrayRenderer(),
            BackColor = PrismTrayRenderer.Surface, ForeColor = PrismTrayRenderer.Ink,
            ShowImageMargin = false, ShowCheckMargin = true,
            Padding = new Padding(1, ScaleDip(5), 1, ScaleDip(5))
        };
        trayMenu.HandleCreated += (sender, args) => {
            if (Environment.OSVersion.Version.Build < 22000) return;
            const int DWMWA_WINDOW_CORNER_PREFERENCE = 33, DWMWCP_ROUND = 2;
            int value = DWMWCP_ROUND;
            DwmSetWindowAttribute(trayMenu.Handle, DWMWA_WINDOW_CORNER_PREFERENCE, ref value, sizeof(int));
        };
        // Finish closing the popup before activating the form or disposing it.
        openItem = new ToolStripMenuItem("", null, (sender, args) => BeginInvoke((Action)RestoreWindow));
        quitItem = new ToolStripMenuItem("", null, (sender, args) => BeginInvoke((Action)Quit));
        stayInTray = new ToolStripMenuItem { Checked = true, CheckOnClick = true };
        foreach (var item in new[] { openItem, stayInTray, quitItem })
            item.Padding = new Padding(ScaleDip(4), ScaleDip(8), ScaleDip(14), ScaleDip(8));
        try {
            if (File.Exists(ClosePreference)) {
                string saved = File.ReadAllText(ClosePreference);
                explained = saved == "tray" || saved == "quit";
                stayInTray.Checked = saved != "quit";
            }
        } catch (IOException) { } catch (UnauthorizedAccessException) { }
        stayInTray.CheckedChanged += (sender, args) => SavePreference();
        trayMenu.Items.AddRange(new ToolStripItem[] { openItem, stayInTray, new ToolStripSeparator(), quitItem });
        SetMenuLanguage(englishMenu);
        tray = new NotifyIcon { Icon = Icon, Text = Title, ContextMenuStrip = trayMenu };
        tray.MouseClick += TrayClick;
        tray.MouseDoubleClick += TrayClick;
        tray.Visible = true;
        activation = new ActivationWindow(this);
    }

    void SavePreference()
    {
        string value = stayInTray.Checked ? "tray" : "quit";
        System.Threading.ThreadPool.QueueUserWorkItem(_ => {
            try {
                if (Directory.Exists(profile)) File.WriteAllText(ClosePreference, value);
            } catch (IOException) { } catch (UnauthorizedAccessException) { }
        });
    }

    void TrayClick(object sender, MouseEventArgs args)
    {
        if (args.Button == MouseButtons.Left) RestoreWindow();
    }

    void AddQuitCommand()
    {
        // Also expose Quit through Alt+Space, e.g. if Explorer is restarting.
        var menu = GetSystemMenu(Handle, false);
        AppendMenu(menu, 0x800, IntPtr.Zero, null); // MF_SEPARATOR
        AppendMenu(menu, 0, (IntPtr)QuitCommand, QuitLabel);
    }

    void SetMenuLanguage(bool english)
    {
        englishMenu = english;
        openItem.Text = english ? "Open NaiWa Coach" : "打开 NaiWa Coach";
        quitItem.Text = QuitLabel;
        stayInTray.Text = english ? "Keep running in tray on close" : "关闭窗口后继续在托盘运行";
        if (IsHandleCreated)
            ModifyMenu(GetSystemMenu(Handle, false), QuitCommand, 0, (IntPtr)QuitCommand, QuitLabel);
    }

    protected override void OnFormClosing(FormClosingEventArgs args)
    {
        // X, Alt+F4 and the taskbar Close command all arrive here. Never
        // cancel Windows shutdown, a fatal startup error or an explicit Quit.
        if (!quitting && args.CloseReason == CloseReason.UserClosing &&
            tray != null && tray.Visible && stayInTray.Checked) {
            args.Cancel = true;
            restoreView.Stop();
            view.Hide();
            Hide();
            if (!explained) {
                explained = true;
                SavePreference();
                tray.ShowBalloonTip(6000, Title, englishMenu
                    ? "Still running. Right-click the tray icon to quit or change close behavior."
                    : "已隐藏到托盘，任务继续运行。右键托盘图标可退出程序或更改关闭偏好。",
                    ToolTipIcon.Info);
            }
        }
        base.OnFormClosing(args);
        if (!args.Cancel) quitting = true;
    }

    void RestoreWindow()
    {
        if (IsShuttingDown) return;
        if (!Visible) Show();
        if (WindowState == FormWindowState.Minimized) ShowWindow(Handle, 9); // SW_RESTORE
        BringToFront();
        Activate();
        SetForegroundWindow(Handle);
        // Reuse the live controller and DOM. Let DWM finish the transition
        // as on taskbar restore, even when hiding didn't trigger a resize.
        if (!view.Visible && !restoreView.Enabled) restoreView.Start();
    }

    void Quit()
    {
        if (IsShuttingDown) return;
        quitting = true;
        Close();
    }

    void DisposeTray()
    {
        if (tray != null) {
            tray.Visible = false;
            tray.Dispose();
            tray = null;
        }
        if (trayMenu != null) { trayMenu.Dispose(); trayMenu = null; }
        if (trayFont != null) { trayFont.Dispose(); trayFont = null; }
        if (activation != null) { activation.DestroyHandle(); activation = null; }
    }
}
