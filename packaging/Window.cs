// Build with the .NET Framework compiler shipped with Windows (C# 5).
using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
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
    string desktopToken;
    readonly string profile;
    readonly Timer restoreView = new Timer { Interval = 180 };
    readonly Timer dismissExport = new Timer { Interval = 2000 };
    readonly Timer heartbeat = new Timer { Interval = 200 };
    readonly Stopwatch uptime = Stopwatch.StartNew();
    readonly ConcurrentQueue<string> events = new ConcurrentQueue<string>();
    readonly System.Threading.AutoResetEvent pendingEvents = new System.Threading.AutoResetEvent(false);
    volatile bool stopEvents;
    string operation = "";
    uint uiThread;
    [DllImport("kernel32.dll")]
    static extern uint GetCurrentThreadId();
    static readonly Regex Operation = new Regex(
        @"^\{""type"":""operation"",""operation_id"":""([a-zA-Z0-9_-]{1,96})""(?:,""phase"":""(start|accepted|received|visible|readable|completed|failed|cancelled|detached)"")?\}$");
    static readonly Regex RenderTiming = new Regex(@"^""naiwa\.(frame_gap|long_task):([0-9]{1,9})""$");

    // No disk, pipe or synchronous window calls in a WebView/WinForms callback.
    // The Python owner owns the stall clock, so even a wedged CLR stays observable.
    void TraceEvent(string phase, long duration = 0, int code = 0)
    {
        if (uiThread == 0 || stopEvents || events.Count >= 1024) return;
        events.Enqueue(String.Format(CultureInfo.InvariantCulture,
            "{{\"phase\":\"{0}\",\"operation_id\":\"{1}\",\"ui_tid\":{2},\"elapsed_ms\":{3},\"duration_ms\":{4},\"code\":{5}}}",
            phase, operation, uiThread, uptime.ElapsedMilliseconds, duration, code));
        pendingEvents.Set();
    }

    void StartMonitor()
    {
        uiThread = GetCurrentThreadId();
        var writer = new System.Threading.Thread(() => {
            try {
                for (;;) {
                    pendingEvents.WaitOne();
                    string row;
                    while (events.TryDequeue(out row)) Console.WriteLine(row);
                    if (stopEvents) return;
                }
            }
            catch (System.IO.IOException) { stopEvents = true; }
        }) { IsBackground = true, Name = "NaiWa telemetry" };
        writer.Start();
        heartbeat.Tick += (s, e) => {
            activation.Pulse();
            TraceEvent("pump");
        };
        heartbeat.Start();
        TraceEvent("host_started");
    }

    bool ReadTiming(string message)
    {
        if (message.Length > 220) return false;
        var match = Operation.Match(message);
        if (match.Success) {
            string phase = match.Groups[2].Success ? match.Groups[2].Value : "start";
            string prior = operation;
            operation = match.Groups[1].Value;
            TraceEvent(phase);
            if (phase == "received" || phase == "visible" || phase == "readable")
                operation = prior;
            else if (phase == "completed" || phase == "failed" || phase == "cancelled" || phase == "detached")
                operation = prior == operation ? "" : prior;
            return true;
        }
        match = RenderTiming.Match(message);
        if (!match.Success) return false;
        TraceEvent(match.Groups[1].Value, Int32.Parse(match.Groups[2].Value, CultureInfo.InvariantCulture));
        return true;
    }
    Process browser;
    bool viewMinimized;
    bool choosing;
    bool overlay;
    static readonly Regex FolderRequest = new Regex(
        @"^""naiwa\.pickFolder\.(en|zh):([0-9a-f]{32})""$");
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
            let lastFrame = 0, lastReport = -1000, sampling = false, sampleUntil = 0;
            function timing(name, ms) {
                const now = performance.now();
                if (document.hidden || ms < 100 || now - lastReport < 1000) return;
                lastReport = now;
                channel.postMessage('naiwa.' + name + ':' + Math.round(ms));
            }
            if (PerformanceObserver.supportedEntryTypes.includes('longtask'))
                new PerformanceObserver(list => {
                    for (const entry of list.getEntries()) timing('long_task', entry.duration);
                }).observe({type: 'longtask'});
            document.addEventListener('visibilitychange', () => { lastFrame = 0; });
            function measure(now) {
                if (lastFrame) timing('frame_gap', now - lastFrame);
                lastFrame = now;
                if (now < sampleUntil && !document.hidden) requestAnimationFrame(measure);
                else { sampling = false; lastFrame = 0; }
            }
            // Observe interaction frames only. Long tasks and the native pump remain monitored at rest.
            function sampleInteraction() {
                sampleUntil = performance.now() + 1200;
                if (!sampling) { sampling = true; requestAnimationFrame(measure); }
            }
            for (const event of ['pointerdown', 'keydown', 'resize', 'wheel'])
                window.addEventListener(event, sampleInteraction, {capture:true, passive:true});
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
                let language, overlay;
                const update = () => {
                    const next = root.lang.startsWith('en') ? 'en' : 'zh';
                    const masked = root.dataset.nativeOverlay === 'true';
                    if (next !== language) channel.postMessage('naiwa.menu.' + next);
                    if (masked !== overlay) channel.postMessage('naiwa.overlay.' + (masked ? 'on' : 'off'));
                    language = next;
                    overlay = masked;
                };
                new MutationObserver(update).observe(root, {attributeFilter: ['lang', 'data-native-overlay']});
                update();
            }, { once: true });
            window.addEventListener('resize', applyFrame);
            // Match the existing .nw-bar drag and interactive no-drag zones.
            // No layout observer, per-frame IPC or native region rebuilds.
            function captionGesture(event) {
                const target = event.target;
                if (!event.isTrusted || !(target instanceof Element) ||
                    !document.documentElement.hasAttribute('data-native-frame') ||
                    !target.closest('.nw-bar') ||
                    target.closest('button, .nw-popover, .nw-activity, a, input, textarea, select, [contenteditable]')) return;
                const menu = event.type === 'contextmenu';
                if (!menu && (!event.isPrimary || event.button !== 0)) return;
                event.preventDefault();
                channel.postMessage(menu ? 'naiwa.caption.menu' : 'naiwa.caption.press');
            }
            window.addEventListener('pointerdown', captionGesture, true);
            window.addEventListener('contextmenu', captionGesture, true);
            channel.addEventListener('message', event => {
                if (typeof event.data === 'string' && event.data.startsWith('naiwa.frame:')) {
                    frame = event.data.slice('naiwa.frame:'.length);
                    applyFrame();
                    return;
                }
                if (!pending || typeof event.data !== 'string') return;
                const prefix = 'naiwa.folder:' + pending.id + ':';
                if (!event.data.startsWith(prefix)) return;
                const result = event.data.slice(prefix.length);
                if (result === 'open') renewFolderLease();
                else if (result === 'cancel') settleFolder(null);
                else if (result.startsWith('ok:') && result.length > 3) settleFolder(result.slice(3));
                else settleFolder(undefined);
            });
            function settleFolder(value) {
                if (!pending) return;
                const {timer, resolve, reject} = pending;
                pending = undefined;
                clearTimeout(timer);
                if (value === undefined) reject(new Error('Folder picker unavailable'));
                else resolve(value);
            }
            function renewFolderLease() {
                clearTimeout(pending.timer);
                pending.timer = setTimeout(() => settleFolder(undefined), 12000);
            }
            window.addEventListener('pagehide', () => settleFolder(null));
            Object.defineProperty(window, 'naiwaDesktop', {
                value: Object.freeze({
                    setAppearance(dark, surface, text) {
                        const rgb = /^#[\da-f]{6}$/i;
                        if (typeof dark === 'boolean' && rgb.test(surface) && rgb.test(text))
                            channel.postMessage('naiwa.appearance:' + (dark ? '1' : '0') + surface + text);
                    },
                    pickFolder() {
                        if (pending) return Promise.reject(new Error('Folder picker already open'));
                        return new Promise((resolve, reject) => {
                            const id = Array.from(crypto.getRandomValues(new Uint8Array(16)),
                                b => b.toString(16).padStart(2, '0')).join('');
                            pending = { id, resolve, reject };
                            renewFolderLease();
                            const lang = document.documentElement.lang.startsWith('en') ? 'en' : 'zh';
                            try { channel.postMessage('naiwa.pickFolder.' + lang + ':' + id); }
                            catch { settleFolder(undefined); }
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
        if (disposing && heartbeat != null) {
            heartbeat.Dispose();
            if (uiThread != 0 && !stopEvents) {
                TraceEvent("host_exit");
                stopEvents = true;
                pendingEvents.Set();
            }
        }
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
        long start = uptime != null ? uptime.ElapsedMilliseconds : 0;
        try { DispatchWindowMessage(ref message); }
        finally {
            if (uptime != null && uptime.ElapsedMilliseconds - start >= 100)
                TraceEvent("slow_dispatch", uptime.ElapsedMilliseconds - start, message.Msg);
        }
    }

    void DispatchWindowMessage(ref Message message)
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
        if (darkCaption == (message[mode] == '1') && (captionSurface.ToArgb() & 0xffffff) == surface
            && (captionText.ToArgb() & 0xffffff) == text) return;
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
            if (desktopToken != null) {
                core.AddWebResourceRequestedFilter(home.GetLeftPart(UriPartial.Authority) + "/*",
                    CoreWebView2WebResourceContext.All);
                core.WebResourceRequested += (s, e) => {
                    if (Local(e.Request.Uri))
                        e.Request.Headers.SetHeader("X-NaiWa-Desktop", desktopToken);
                };
            }
            core.ProcessFailed += (s, e) => TraceEvent("webview_failed", 0, (int)e.ProcessFailedKind);
            browser = Process.GetProcessById((int)core.BrowserProcessId);
            core.Settings.AreHostObjectsAllowed = false;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            ConfigureCaption(core.Settings);
            try { WatchPackageDownloads(core); }
            catch (NotImplementedException) { /* Older runtimes keep their default download UI. */ }
            core.NavigationStarting += (s, e) => { e.Cancel = !Local(e.Uri); };
            core.FrameNavigationStarting += (s, e) => { e.Cancel = !Local(e.Uri); };
            core.NewWindowRequested += (s, e) => {
                e.Handled = true;
                Uri link;
                if (e.IsUserInitiated && Uri.TryCreate(e.Uri, UriKind.Absolute, out link)
                    && link.Scheme == Uri.UriSchemeHttps && !Local(e.Uri)) {
                    System.Threading.ThreadPool.QueueUserWorkItem(_ => {
                        try { Process.Start(new ProcessStartInfo(link.AbsoluteUri) { UseShellExecute = true }); }
                        catch (System.ComponentModel.Win32Exception) { }
                    });
                }
            };
            core.WebMessageReceived += (s, e) => {
                if (IsShuttingDown || !Local(e.Source)) return;
                string message = e.WebMessageAsJson;
                if (ReadTiming(message)) return;
                if (!Local(core.Source)) return;
                if (message == "\"naiwa.caption.press\"" || message == "\"naiwa.caption.menu\"") {
                    QueueCaptionGesture(message == "\"naiwa.caption.menu\"");
                    return;
                }
                if (message == "\"naiwa.menu.en\"" || message == "\"naiwa.menu.zh\"") {
                    SetMenuLanguage(message == "\"naiwa.menu.en\"");
                    return;
                }
                if (message.StartsWith(AppearanceMessage, StringComparison.Ordinal)) {
                    BeginInvoke((Action)(() => { if (!IsShuttingDown) ReadAppearance(message); }));
                    return;
                }
                if (message == "\"naiwa.overlay.on\"" || message == "\"naiwa.overlay.off\"") {
                    overlay = message == "\"naiwa.overlay.on\"";
                    RefreshFrameButtons();
                    return;
                }
                var request = FolderRequest.Match(message);
                if (!request.Success) return;
                string id = request.Groups[2].Value;
                if (choosing) { ReplyFolder(id, "busy"); return; }
                choosing = true;
                // A modal dialog must not nest a message loop in a WebView2 callback.
                BeginInvoke((Action)(() => PickFolder(request.Groups[1].Value == "en", id)));
            };
            core.NavigationCompleted += (s, e) => {
                if (IsShuttingDown) return;
                if (e.IsSuccess && Local(core.Source)) SendFrameSize();
                if (loaded) return;
                if (e.IsSuccess && Local(core.Source)) {
                    loaded = true;
                    Text = Title;
                    TraceEvent("navigation_ready");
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

    void ReplyFolder(string id, string result)
    {
        if (IsShuttingDown || view.IsDisposed) return;
        try {
            var core = view.CoreWebView2;
            if (core != null && Local(core.Source))
                core.PostWebMessageAsString("naiwa.folder:" + id + ":" + result);
        }
        catch (COMException) { TraceEvent("folder_bridge_lost"); }
        catch (InvalidOperationException) { TraceEvent("folder_bridge_lost"); }
    }

    void PickFolder(bool english, string id)
    {
        string result = "error";
        // WM_TIMER is dispatched by the shell's modal loop. A human may take
        // arbitrarily long to choose, but a dead bridge cannot lock the UI.
        using (var lease = new Timer { Interval = 2000 }) {
            try {
                if (IsShuttingDown || view.CoreWebView2 == null || !Local(view.CoreWebView2.Source)) return;
                lease.Tick += (s, e) => ReplyFolder(id, "open");
                lease.Start();
                ReplyFolder(id, "open");
                string path = CourseFolderDialog.Show(Handle, english);
                if (path == null) result = "cancel";
                else if (path.Length > 0) result = "ok:" + path;
            }
            catch (COMException) { TraceEvent("folder_error"); }
            catch (InvalidOperationException) { TraceEvent("folder_error"); }
            finally {
                lease.Stop();
                choosing = false;
                ReplyFolder(id, result);
            }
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
        string token = null;
        if (args.Length == 3) {
            string gate = Console.ReadLine();
            if (args[2] != "--wait-for-owner" || gate == null || gate.Length != 70 ||
                !gate.StartsWith("start ", StringComparison.Ordinal)) return 2;
            token = gate.Substring(6);
        }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        var form = new CoachWindow(url, args[1]);
        form.desktopToken = token;
        if (args.Length == 3) form.StartMonitor();
        using (form) Application.Run(form);
        // Allow WebView2 to commit profile and IndexedDB changes before the
        // owning Python process closes its Windows job handle.
        using (var browser = form.browser) {
            if (browser != null) browser.WaitForExit(2000);
        }
        return Environment.ExitCode;
    }
}
