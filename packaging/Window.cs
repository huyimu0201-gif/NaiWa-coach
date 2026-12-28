// Build with the .NET Framework compiler shipped with Windows (C# 5).
using System;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.8")]

sealed partial class CoachWindow : Form
{
    const string Title = "NaiWa Coach";
    const int DwmImmersiveDarkMode = 20;
    const int DwmCaptionColor = 35;
    const int DwmTextColor = 36;
    const int DwmColorDefault = -1;
    const string AppearanceMessage = "\"naiwa.appearance:";
    static readonly Color StartupSurface = Color.FromArgb(24, 31, 32);
    readonly WebView2 view = new WebView2 {
        Dock = DockStyle.Fill, DefaultBackgroundColor = StartupSurface
    };
    readonly Uri home;
    readonly string profile;
    readonly Timer restoreView = new Timer { Interval = 180 };
    readonly Timer dismissExport = new Timer { Interval = 2000 };
    Process browser;
    bool viewMinimized;
    bool choosing;
    bool loaded;
    bool darkCaption = true;
    Color captionSurface = StartupSurface;
    Color captionText = Color.FromArgb(235, 239, 238);

    [DllImport("dwmapi.dll")]
    static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);

    // The bridge is deliberately tiny. Only the top-level local app gets it.
    const string Bridge = @"
        if (window === window.top && location.origin === '__ORIGIN__') {
            let pending;
            const channel = window.chrome.webview;
            let frame = '__FRAME__', applied;
            function applyFrame() {
                const root = document.documentElement;
                const key = frame + '/' + devicePixelRatio;
                if (!root || applied === key) return;
                applied = key;
                const [width, height] = frame.split(',').map(Number);
                root.toggleAttribute('data-native-frame', width > 0);
                root.style.setProperty('--native-controls-width', Math.ceil(width / devicePixelRatio) + 'px');
                root.style.setProperty('--native-controls-height', Math.ceil(height / devicePixelRatio) + 'px');
            }
            applyFrame();
            document.addEventListener('DOMContentLoaded', applyFrame, { once: true });
            document.addEventListener('DOMContentLoaded', () => {
                const root = document.documentElement;
                const update = () => channel.postMessage(
                    root.lang.startsWith('en') ? 'naiwa.menu.en' : 'naiwa.menu.zh');
                new MutationObserver(update).observe(root, {attributeFilter: ['lang']});
                update();
            }, { once: true });
            window.addEventListener('resize', applyFrame);
            channel.addEventListener('message', event => {
                if (typeof event.data === 'string' && event.data.startsWith('naiwa.frame:')) {
                    frame = event.data.slice('naiwa.frame:'.length);
                    applyFrame();
                    return;
                }
                if (pending && typeof event.data === 'string'
                        && event.data.startsWith('naiwa.folder:')) {
                    pending(event.data.slice('naiwa.folder:'.length) || null);
                    pending = undefined;
                }
            });
            Object.defineProperty(window, 'naiwaDesktop', {
                value: Object.freeze({
                    setAppearance(dark, surface, text) {
                        const rgb = /^#[\da-f]{6}$/i;
                        if (typeof dark === 'boolean' && rgb.test(surface) && rgb.test(text))
                            channel.postMessage('naiwa.appearance:' + (dark ? '1' : '0') + surface + text);
                    },
                    pickFolder() {
                        if (pending) return Promise.resolve(null);
                        return new Promise(resolve => {
                            pending = resolve;
                            const english = document.documentElement.lang.startsWith('en');
                            channel.postMessage(english ? 'naiwa.pickFolder.en' : 'naiwa.pickFolder');
                        });
                    }
                })
            });
        }";

    CoachWindow(Uri home, string profile)
    {
        this.home = home;
        this.profile = profile;
        Text = Title + " · 正在启动";
        BackColor = StartupSurface;
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        StartPosition = FormStartPosition.CenterScreen;
        AutoScaleMode = AutoScaleMode.Dpi;
        var work = Screen.FromPoint(Cursor.Position).WorkingArea;
        Size = new Size(Math.Min(1600, work.Width * 9 / 10),
                        Math.Min(1050, work.Height * 9 / 10));
        MinimumSize = new Size(Math.Min(720, work.Width), Math.Min(480, work.Height));
        Controls.Add(view);
        InitializeFrame();
        restoreView.Tick += (sender, args) => {
            restoreView.Stop();
            if (IsShuttingDown || !Visible || WindowState == FormWindowState.Minimized) return;
            LayoutFrame();
            view.Show();
            if (!choosing && ContainsFocus) view.Focus();
        };
        Shown += Open;
        InitializeTray();
    }

    protected override void OnHandleCreated(EventArgs args)
    {
        base.OnHandleCreated(args);
        AddQuitCommand();
        ApplyCaption();
        UpdateFrame();
    }

    protected override void OnResize(EventArgs args)
    {
        base.OnResize(args);
        if (IsShuttingDown || view == null || restoreView == null) return;
        LayoutFrame();
        bool minimized = WindowState == FormWindowState.Minimized;
        if (minimized == viewMinimized) return;
        viewMinimized = minimized;
        restoreView.Stop();
        if (minimized) view.Hide();
        else if (Visible) restoreView.Start(); // Wait for DWM before showing the child surface.
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) DisposeTray();
        if (disposing && restoreView != null) restoreView.Dispose();
        if (disposing && dismissExport != null) dismissExport.Dispose();
        base.Dispose(disposing);
    }

    void ApplyCaption()
    {
        bool highContrast = SystemInformation.HighContrast;
        int dark = darkCaption && !highContrast ? 1 : 0;
        if (DwmSetWindowAttribute(Handle, DwmImmersiveDarkMode, ref dark, sizeof(int)) != 0)
            DwmSetWindowAttribute(Handle, 19, ref dark, sizeof(int));
        int surface = highContrast ? DwmColorDefault : ColorTranslator.ToWin32(captionSurface);
        int text = highContrast ? DwmColorDefault : ColorTranslator.ToWin32(captionText);
        DwmSetWindowAttribute(Handle, DwmCaptionColor, ref surface, sizeof(int));
        DwmSetWindowAttribute(Handle, DwmTextColor, ref text, sizeof(int));
    }

    protected override void WndProc(ref Message message)
    {
        if (message.Msg == 0x112 && (message.WParam.ToInt64() & 0xFFF0) == QuitCommand) {
            Quit(); // WM_SYSCOMMAND from the window's system menu.
            return;
        }
        if (integrated && HandleFrameMessage(ref message)) return;
        base.WndProc(ref message);
        if ((message.Msg == 0x001A || message.Msg == 0x031A) && IsHandleCreated) {
            ApplyCaption(); // WM_SETTINGCHANGE / WM_THEMECHANGED, including High Contrast.
            UpdateFrame();
        }
    }

    void ReadAppearance(string message)
    {
        int mode = AppearanceMessage.Length;
        int surface, text;
        if (message.Length != mode + 16 || message[mode + 1] != '#' || message[mode + 8] != '#'
            || message[mode + 15] != '"' || (message[mode] != '0' && message[mode] != '1')
            || !int.TryParse(message.Substring(mode + 2, 6), NumberStyles.AllowHexSpecifier,
                             CultureInfo.InvariantCulture, out surface)
            || !int.TryParse(message.Substring(mode + 9, 6), NumberStyles.AllowHexSpecifier,
                             CultureInfo.InvariantCulture, out text)) return;
        darkCaption = message[mode] == '1';
        captionSurface = Color.FromArgb(unchecked((int)0xff000000) | surface);
        captionText = Color.FromArgb(unchecked((int)0xff000000) | text);
        BackColor = captionSurface;
        view.DefaultBackgroundColor = captionSurface;
        ApplyCaption();
        RefreshFrameButtons();
    }

    bool Local(string url)
    {
        Uri target;
        return Uri.TryCreate(url, UriKind.Absolute, out target)
            && target.GetLeftPart(UriPartial.Authority) == home.GetLeftPart(UriPartial.Authority);
    }

    async void Open(object sender, EventArgs args)
    {
        Shown -= Open;
        try {
            var env = await CoreWebView2Environment.CreateAsync(null, profile);
            if (IsShuttingDown) return;
            await view.EnsureCoreWebView2Async(env);
            if (IsShuttingDown) return;
            var core = view.CoreWebView2;
            browser = Process.GetProcessById((int)core.BrowserProcessId);
            core.Settings.AreHostObjectsAllowed = false;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            EnableDragRegions(core.Settings);
            try { WatchPackageDownloads(core); }
            catch (NotImplementedException) { /* Older runtimes keep their default download UI. */ }
            core.NavigationStarting += (s, e) => { e.Cancel = !Local(e.Uri); };
            core.FrameNavigationStarting += (s, e) => { e.Cancel = !Local(e.Uri); };
            core.NewWindowRequested += (s, e) => {
                e.Handled = true;
                Uri link;
                if (e.IsUserInitiated && Uri.TryCreate(e.Uri, UriKind.Absolute, out link)
                    && link.Scheme == Uri.UriSchemeHttps && !Local(e.Uri)) {
                    try { Process.Start(new ProcessStartInfo(link.AbsoluteUri) { UseShellExecute = true }); }
                    catch (System.ComponentModel.Win32Exception) { }
                }
            };
            core.WebMessageReceived += (s, e) => {
                if (IsShuttingDown || !Local(e.Source) || !Local(core.Source)) return;
                string message = e.WebMessageAsJson;
                if (message == "\"naiwa.menu.en\"" || message == "\"naiwa.menu.zh\"") {
                    SetMenuLanguage(message == "\"naiwa.menu.en\"");
                    return;
                }
                if (message.StartsWith(AppearanceMessage, StringComparison.Ordinal)) {
                    ReadAppearance(message);
                    return;
                }
                bool english = message == "\"naiwa.pickFolder.en\"";
                if (choosing || (!english && message != "\"naiwa.pickFolder\"")) return;
                choosing = true;
                // A modal dialog must not nest a message loop in a WebView2 callback.
                BeginInvoke((Action)(() => PickFolder(english)));
            };
            core.NavigationCompleted += (s, e) => {
                if (IsShuttingDown) return;
                if (e.IsSuccess && Local(core.Source)) SendFrameSize();
                if (loaded) return;
                if (e.IsSuccess && Local(core.Source)) {
                    loaded = true;
                    Text = Title;
                }
                else if (!IsDisposed) {
                    BeginInvoke((Action)(() => {
                        if (IsShuttingDown || loaded) return;
                        Environment.ExitCode = 2;
                        MessageBox.Show(this, "无法加载本地学习页面，请检查服务端口和证书。",
                                        Title, MessageBoxButtons.OK, MessageBoxIcon.Error);
                        Quit();
                    }));
                }
            };
            await core.AddScriptToExecuteOnDocumentCreatedAsync(
                Bridge.Replace("__ORIGIN__", home.GetLeftPart(UriPartial.Authority))
                      .Replace("__FRAME__", FrameSize()));
            if (!IsShuttingDown) core.Navigate(home.AbsoluteUri);
        }
        catch (Exception) {
            if (IsShuttingDown) return;
            Environment.ExitCode = 2;
            MessageBox.Show(this, "无法启动 Microsoft Edge WebView2。请检查运行时或使用 --web 打开浏览器版。",
                            Title, MessageBoxButtons.OK, MessageBoxIcon.Error);
            Quit();
        }
    }

    // Let WebView2 choose the destination and handle collisions. Only collapse
    // the automatic flyout for a successful local package export. An explicit
    // close/reopen or a different download gives control back to the user.
    void WatchPackageDownloads(CoreWebView2 core)
    {
        int generation = 0;
        bool automatic = false;
        dismissExport.Tick += (s, e) => {
            dismissExport.Stop();
            if (automatic && !IsShuttingDown && core.IsDefaultDownloadDialogOpen)
                core.CloseDefaultDownloadDialog();
        };
        core.IsDefaultDownloadDialogOpenChanged += (s, e) => {
            if (core.IsDefaultDownloadDialogOpen) return;
            dismissExport.Stop();
            automatic = false;
            ++generation;
        };
        core.DownloadStarting += (s, e) => {
            dismissExport.Stop();
            int current = ++generation;
            var download = e.DownloadOperation;
            string source = download.Uri ?? "";
            if (source.StartsWith("blob:", StringComparison.Ordinal)) source = source.Substring(5);
            automatic = (automatic || !core.IsDefaultDownloadDialogOpen) &&
                        Local(core.Source) && Local(source) &&
                        (e.ResultFilePath ?? "").EndsWith(".naiwa", StringComparison.OrdinalIgnoreCase);
            if (!automatic) return;
            EventHandler<object> finished = null;
            finished = (sender, args) => {
                if (download.State == CoreWebView2DownloadState.InProgress) return;
                download.StateChanged -= finished;
                if (current != generation || IsShuttingDown) return;
                if (download.State == CoreWebView2DownloadState.Completed) dismissExport.Start();
                else automatic = false;
            };
            download.StateChanged += finished;
        };
    }

    void PickFolder(bool english)
    {
        string path = "";
        try {
            if (IsShuttingDown || view.CoreWebView2 == null || !Local(view.CoreWebView2.Source)) return;
            path = CourseFolderDialog.Show(Handle, english);
        }
        catch (COMException) {
            if (!IsDisposed) MessageBox.Show(this, english
                ? "Unable to open the folder picker. Paste a folder path instead."
                : "无法打开文件夹选择器，请直接粘贴资料目录路径。",
                Title, MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
        finally {
            choosing = false;
            if (!IsShuttingDown && view.CoreWebView2 != null && Local(view.CoreWebView2.Source))
                view.CoreWebView2.PostWebMessageAsString("naiwa.folder:" + path);
        }
    }

    [STAThread]
    static int Main(string[] args)
    {
        Uri url;
        if ((args.Length != 2 && args.Length != 3) || !Uri.TryCreate(args[0], UriKind.Absolute, out url)
            || url.Host != "127.0.0.1" || url.UserInfo != ""
            || (url.Scheme != Uri.UriSchemeHttp && url.Scheme != Uri.UriSchemeHttps))
            return 2;
        if (args.Length == 3 && (args[2] != "--wait-for-owner" || Console.ReadLine() != "start"))
            return 2;
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        var form = new CoachWindow(url, args[1]);
        using (form) Application.Run(form);
        // Allow WebView2 to commit profile and IndexedDB changes before the
        // owning Python process closes its Windows job handle.
        using (var browser = form.browser) {
            if (browser != null) browser.WaitForExit(2000);
        }
        return Environment.ExitCode;
    }
}
