using System;
using System.Drawing;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;

sealed partial class CoachWindow
{
    const int WmWindowPosChanged = 0x47, WmNcCalcSize = 0x83, WmNcHitTest = 0x84, WmNcMouseMove = 0xA0;
    const int WmNcLeftDown = 0xA1, WmNcLeftDouble = 0xA3, WmNcRightUp = 0xA5, WmNcMouseLeave = 0x2A2;
    const int HtMin = 8, HtMax = 9, HtTop = 12, HtTopLeft = 13, HtTopRight = 14, HtClose = 20;
    const int ScMinimize = 0xF020, ScMaximize = 0xF030, ScRestore = 0xF120, ScClose = 0xF060;

    [StructLayout(LayoutKind.Sequential)]
    struct Rect { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    struct Track { public int Size, Flags; public IntPtr Window; public int Time; }

    [DllImport("user32.dll")]
    static extern bool IsZoomed(IntPtr window);
    [DllImport("user32.dll")]
    static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int w, int h, int flags);
    [DllImport("user32.dll")]
    static extern bool TrackMouseEvent(ref Track track);
    [DllImport("user32.dll")]
    static extern bool PostMessage(IntPtr window, int message, IntPtr wParam, IntPtr lParam);

    // Keep WS_OVERLAPPEDWINDOW, native snap buttons and the system menu.
    // Only an actual caption gesture should require work on the UI thread.
    bool supportsDrag = Environment.OSVersion.Version.Build >= 22000;
    bool integrated;
    int hover, pressed;
    FrameButton[] buttons;
    int ButtonWidth { get { return ScaleDip(46); } }
    int ButtonHeight { get { return ScaleDip(60); } }
    int Grip { get { return IsZoomed(Handle) ? 0 : ScaleDip(4); } }
    int ScaleDip(int n) { return (n * DeviceDpi + 48) / 96; }

    Size normalSize;
    Size lastFrame;
    int lastGrip, lastDpi;
    bool lastIntegrated;
    int normalDpi, captionInset;
    bool zoomed;

    void InitializeFrame()
    {
        buttons = new[] { new FrameButton(this, HtMin), new FrameButton(this, HtMax),
                          new FrameButton(this, HtClose) };
        Controls.AddRange(buttons);
        // Apply before the first paint. An older runtime will fall back to a
        // regular system caption before the initial navigation.
        integrated = supportsDrag && !SystemInformation.HighContrast;
    }

    void ConfigureCaption(CoreWebView2Settings settings)
    {
        if (!supportsDrag) return;
        try {
            // The animated bar changes its interactive subregions continuously.
            // WebView2 otherwise rebuilds native windows even on a text delta.
            settings.IsNonClientRegionSupportEnabled = false;
        }
        catch (NotImplementedException) { } // Older runtimes already use client input.
        catch (COMException) { supportsDrag = false; }
        UpdateFrame();
    }

    Point previousClick;
    long previousClickAt = -10000;

    internal int CaptionMessage(Point point, long now)
    {
        Size range = SystemInformation.DoubleClickSize;
        bool twice = now - previousClickAt <= SystemInformation.DoubleClickTime &&
            2 * Math.Abs(point.X - previousClick.X) <= range.Width &&
            2 * Math.Abs(point.Y - previousClick.Y) <= range.Height;
        previousClickAt = twice ? -10000 : now;
        previousClick = point;
        return twice ? WmNcLeftDouble : WmNcLeftDown;
    }

    void QueueCaptionGesture(bool menu)
    {
        if (!integrated || !IsHandleCreated || IsShuttingDown) return;
        Point point = Cursor.Position;
        if (!ClientRectangle.Contains(PointToClient(point))) return;
        int msg = menu ? WmNcRightUp : CaptionMessage(point, uptime.ElapsedMilliseconds);
        // A late single press after release must never leave a stuck drag.
        if (msg == WmNcLeftDown && (Control.MouseButtons & MouseButtons.Left) == 0) return;
        int coords = (point.X & 0xffff) | (point.Y << 16);
        PostMessage(Handle, msg, (IntPtr)2, (IntPtr)coords); // HTCAPTION
    }

    string FrameSize()
    {
        return integrated ? (3 * ButtonWidth) + "," + ButtonHeight : "0,0";
    }

    void SendFrameSize()
    {
        if (IsDisposed || Disposing || view.IsDisposed) return;
        var core = view.CoreWebView2;
        if (core != null && Local(core.Source))
            core.PostWebMessageAsString("naiwa.frame:" + FrameSize());
    }

    void UpdateFrame()
    {
        if (buttons == null || !IsHandleCreated || Disposing) return;
        bool next = supportsDrag && !SystemInformation.HighContrast;
        if (integrated != next) {
            integrated = next;
            // SWP_FRAMECHANGED without moving, activating or reordering.
            SetWindowPos(Handle, IntPtr.Zero, 0, 0, 0, 0, 0x37);
            if (loaded) SendFrameSize();
        }
        LayoutFrame();
    }

    protected override void OnDpiChanged(DpiChangedEventArgs args)
    {
        base.OnDpiChanged(args);
        LayoutFrame();
        if (loaded) SendFrameSize();
    }

    void LayoutFrame()
    {
        if (buttons == null || !IsHandleCreated || Disposing || view.IsDisposed ||
            WindowState == FormWindowState.Minimized) return;
        // Clip only the *child*. This exposes native resize / caption targets
        // while leaving the top-level DWM shadow and rounded corners intact.
        int w = ClientSize.Width, h = ClientSize.Height;
        if (w <= 0 || h <= 0) return;
        int grip = Grip;
        // Assigning Region re-enters the child HWND and its accessibility
        // providers. Never rebuild the same region during a nested resize.
        if (ClientSize == lastFrame && grip == lastGrip &&
            DeviceDpi == lastDpi && integrated == lastIntegrated) return;
        lastFrame = ClientSize;
        lastGrip = grip;
        lastDpi = DeviceDpi;
        lastIntegrated = integrated;
        if (integrated) {
            var region = new Region(new Rectangle(0, grip, w, Math.Max(0, h - grip)));
            region.Exclude(new Rectangle(w - 3 * ButtonWidth, 0, 3 * ButtonWidth, ButtonHeight));
            view.Region = region;
        }
        else view.Region = null;
        for (int i = 0; i < buttons.Length; ++i) {
            buttons[i].Visible = integrated;
            if (integrated)
                buttons[i].SetBounds(w - (3 - i) * ButtonWidth, 0, ButtonWidth, ButtonHeight);
        }
        RefreshFrameButtons();
    }

    void RefreshFrameButtons()
    {
        if (!integrated || buttons == null) return;
        foreach (var button in buttons) button.RefreshGlyph();
    }

    void SetHover(int hit)
    {
        if (hover == hit) return;
        hover = hit;
        RefreshFrameButtons();
    }

    int ButtonAt(Point p)
    {
        foreach (var button in buttons)
            if (button.Bounds.Contains(p)) return button.Hit;
        return 0;
    }

    bool HandleFrameMessage(ref Message m)
    {
        switch (m.Msg) {
        case WmWindowPosChanged:
            // WinForms can reapply the original caption when it converts
            // cached client bounds back to a window on the first restore.
            // Correct only that measured delta, never a different layout,
            // monitor scale, or a user resize.
            bool previousZoom = zoomed;
            zoomed = IsZoomed(m.HWnd);
            Size saved = normalSize;
            int dpi = normalDpi;
            base.WndProc(ref m);
            if (!zoomed && WindowState == FormWindowState.Normal && !Disposing && !IsDisposed) {
                if (previousZoom && dpi == DeviceDpi && captionInset > 0 &&
                    Width == saved.Width && Height == saved.Height + captionInset)
                    Size = saved;
                normalSize = Size;
                normalDpi = DeviceDpi;
            }
            return true;
        case WmNcCalcSize:
            // NCCALCSIZE_PARAMS begins with the proposed window RECT. Preserve
            // the OS side and bottom borders. Maximized windows extend past the
            // monitor by one frame width on each edge, including the top.
            int top = Marshal.ReadInt32(m.LParam, sizeof(int));
            int bottom = Marshal.ReadInt32(m.LParam, 3 * sizeof(int));
            base.WndProc(ref m);
            var client = (Rect)Marshal.PtrToStructure(m.LParam, typeof(Rect));
            bool maximized = IsZoomed(m.HWnd);
            if (!maximized && client.Top > top) captionInset = client.Top - top;
            client.Top = top + (maximized ? bottom - client.Bottom : 0);
            Marshal.StructureToPtr(client, m.LParam, false);
            m.Result = IntPtr.Zero;
            return true;
        case WmNcHitTest:
            if (!IsHandleCreated || buttons == null) break;
            var point = PointToClient(new Point(unchecked((int)m.LParam.ToInt64())));
            int hit = ButtonAt(point);
            if (point.Y < Grip && Grip > 0)
                hit = point.X < ScaleDip(14) ? HtTopLeft :
                      point.X >= ClientSize.Width - ScaleDip(14) ? HtTopRight : HtTop;
            if (hit == 0) break;
            // HTMAXBUTTON lets the Windows 11 shell offer Snap layouts.
            m.Result = (IntPtr)hit;
            return true;
        case WmNcMouseMove:
            int hot = (int)m.WParam;
            if (hot == HtMin || hot == HtMax || hot == HtClose) {
                if (hover == 0) {
                    var track = new Track { Size = Marshal.SizeOf(typeof(Track)), Flags = 0x12,
                                            Window = Handle }; // TME_NONCLIENT | TME_LEAVE
                    TrackMouseEvent(ref track);
                }
                SetHover(hot);
            }
            else SetHover(0);
            break;
        case WmNcMouseLeave:
            SetHover(0);
            break;
        case WmNcRightUp:
            // Also expose the same menu when the notification area is hidden.
            if ((int)m.WParam != HtClose || trayMenu == null || IsShuttingDown) break;
            trayMenu.Show(this, PointToClient(new Point(unchecked((int)m.LParam.ToInt64()))));
            return true;
        case WmNcLeftDown:
        case WmNcLeftDouble:
            int down = (int)m.WParam;
            if (down != HtMin && down != HtMax && down != HtClose) break;
            pressed = down;
            Capture = true;
            RefreshFrameButtons();
            return true;
        }
        return false;
    }

    protected override void OnMouseMove(MouseEventArgs args)
    {
        base.OnMouseMove(args);
        if (pressed != 0) SetHover(ButtonAt(args.Location));
    }

    protected override void OnMouseUp(MouseEventArgs args)
    {
        int hit = pressed;
        base.OnMouseUp(args);
        if (hit == 0 || args.Button != MouseButtons.Left) return;
        Capture = false;
        if (hit == ButtonAt(args.Location)) CaptionAction(hit);
    }

    protected override void OnMouseCaptureChanged(EventArgs args)
    {
        base.OnMouseCaptureChanged(args);
        if (!Capture && pressed != 0) {
            pressed = hover = 0;
            RefreshFrameButtons();
        }
    }

    void CaptionAction(int hit)
    {
        int action = hit == HtClose ? ScClose : hit == HtMin ? ScMinimize :
                     IsZoomed(Handle) ? ScRestore : ScMaximize;
        PostMessage(Handle, 0x112, (IntPtr)action, IntPtr.Zero); // WM_SYSCOMMAND
    }

    // Real WinForms buttons expose accessible names and default actions to UIA.
    // Mouse hit testing belongs to the parent HWND for native layout support.
    sealed class FrameButton : Button
    {
        readonly CoachWindow owner;
        public readonly int Hit;
        string glyph;

        public FrameButton(CoachWindow owner, int hit)
        {
            this.owner = owner;
            Hit = hit;
            TabStop = false;
            Visible = false;
            Click += (s, e) => owner.CaptionAction(Hit);
        }

        public void RefreshGlyph()
        {
            bool restore = Hit == HtMax && IsZoomed(owner.Handle);
            string next = Hit == HtMin ? "\uE921" : Hit == HtClose ? "\uE8BB" :
                          restore ? "\uE923" : "\uE922";
            if (glyph != next) {
                glyph = next;
                AccessibleName = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "zh"
                    ? (Hit == HtMin ? "最小化" : Hit == HtClose ? "关闭" : restore ? "还原" : "最大化")
                    : (Hit == HtMin ? "Minimize" : Hit == HtClose ? "Close" : restore ? "Restore" : "Maximize");
            }
            Invalidate();
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WmNcHitTest) { m.Result = (IntPtr)(-1); return; } // HTTRANSPARENT
            base.WndProc(ref m);
        }

        protected override void OnPaint(PaintEventArgs args)
        {
            bool hot = owner.hover == Hit && (owner.pressed == 0 || owner.pressed == Hit);
            bool down = hot && owner.pressed == Hit;
            Color ink = owner.captionText;
            args.Graphics.Clear(owner.captionSurface);
            if (owner.overlay) {
                using (var shade = new SolidBrush(Color.FromArgb(71, 7, 23, 18)))
                    args.Graphics.FillRectangle(shade, ClientRectangle);
                if (owner.darkCaption) ink = Color.White;
            }
            if (hot && Hit == HtClose) {
                args.Graphics.Clear(down ? Color.FromArgb(190, 25, 40) : Color.FromArgb(196, 43, 28));
                ink = Color.White;
            }
            else if (hot) {
                using (var fill = new SolidBrush(Color.FromArgb(down ? 36 : 23, ink)))
                    args.Graphics.FillRectangle(fill, ClientRectangle);
            }
            using (var font = new Font("Segoe Fluent Icons", owner.ScaleDip(10), GraphicsUnit.Pixel))
                TextRenderer.DrawText(args.Graphics, glyph, font, ClientRectangle, ink,
                    TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter |
                    TextFormatFlags.NoPadding | TextFormatFlags.SingleLine);
        }
    }
}
