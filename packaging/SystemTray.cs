using System;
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
            message.Result = (IntPtr)(owner.home.Port |
                (owner.home.Scheme == Uri.UriSchemeHttps ? 0x10000 : 0));
        }
    }

    void InitializeTray()
    {
        trayMenu = new ContextMenuStrip();
        // Finish closing the popup before activating the form or disposing it.
        trayMenu.Items.Add("", null, (sender, args) => BeginInvoke((Action)RestoreWindow));
        trayMenu.Items.Add("", null, (sender, args) => BeginInvoke((Action)Quit));
        SetMenuLanguage(englishMenu);
        tray = new NotifyIcon { Icon = Icon, Text = Title, ContextMenuStrip = trayMenu };
        tray.MouseClick += TrayClick;
        tray.MouseDoubleClick += TrayClick;
        tray.Visible = true;
        activation = new ActivationWindow(this);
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
        trayMenu.Items[0].Text = english ? "Open NaiWa Coach" : "打开 NaiWa Coach";
        trayMenu.Items[1].Text = QuitLabel;
        if (IsHandleCreated)
            ModifyMenu(GetSystemMenu(Handle, false), QuitCommand, 0, (IntPtr)QuitCommand, QuitLabel);
    }

    protected override void OnFormClosing(FormClosingEventArgs args)
    {
        // X, Alt+F4 and the taskbar Close command all arrive here. Never
        // cancel Windows shutdown, a fatal startup error or an explicit Quit.
        if (!quitting && args.CloseReason == CloseReason.UserClosing &&
            tray != null && tray.Visible) {
            args.Cancel = true;
            restoreView.Stop();
            view.Hide();
            Hide();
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
        if (activation != null) { activation.DestroyHandle(); activation = null; }
    }
}
