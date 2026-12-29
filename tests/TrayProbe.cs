// Compile with the production partial class. Run on a private, non-interactive
// desktop so the tests never flash an icon or take focus from the user.
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;

sealed partial class CoachWindow
{
    [DllImport("user32.dll")]
    static extern IntPtr SendMessage(IntPtr hwnd, int message, IntPtr wparam, IntPtr lparam);

    static void Check(bool condition, string step)
    {
        if (!condition) throw new InvalidOperationException(step);
    }

    public static void CheckTray()
    {
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
        Application.EnableVisualStyles();
        using (var form = new CoachWindow(new Uri("https://127.0.0.1:48001"), Guid.NewGuid().ToString("N"))) {
            form.Shown -= form.Open; // Test the actual controls, without a server or a network navigation.
            form.Show();
            Application.DoEvents();
            var hwnd = form.Handle;
            var click = new System.Drawing.Point(50, 20);
            Check(form.CaptionMessage(click, 0) == WmNcLeftDown, "caption press");
            Check(form.CaptionMessage(click, 20) == WmNcLeftDouble, "caption double click");
            Check(form.CaptionMessage(click, 30) == WmNcLeftDown, "reset after maximize");
            click.X += SystemInformation.DoubleClickSize.Width + 1;
            Check(form.CaptionMessage(click, 40) == WmNcLeftDown, "moved outside caption click range");
            Check(form.CaptionMessage(click, 50 + SystemInformation.DoubleClickTime) == WmNcLeftDown, "late click");
            var tray = form.tray;
            var menu = form.trayMenu;
            var signal = form.activation;
            Check(tray.Visible && tray.Icon != null && tray.Text == Title, "tray registration");
            Check(menu.Items.Count == 4 && menu.Items[0] == form.openItem && menu.Items[1] == form.stayInTray
                && menu.Items[2] is ToolStripSeparator && menu.Items[3] == form.quitItem, "tray order");
            Check(menu.Renderer is PrismTrayRenderer && !menu.ShowImageMargin && menu.ShowCheckMargin,
                "custom tray and check layout");
            form.SetMenuLanguage(true);
            Check(form.openItem.Text == "Open NaiWa Coach" && form.quitItem.Text == "Quit NaiWa Coach"
                && form.stayInTray.Text == "Keep running in tray on close", "English");
            form.SetMenuLanguage(false);
            Check(form.openItem.Text == "打开 NaiWa Coach" && form.quitItem.Text == "退出程序"
                && form.stayInTray.Text == "关闭窗口后继续在托盘运行", "Chinese");
            menu.Show(new System.Drawing.Point(24, 24));
            Application.DoEvents();
            form.openItem.Select();
            using (var pixels = new System.Drawing.Bitmap(menu.Width, menu.Height)) {
                menu.DrawToBitmap(pixels, menu.ClientRectangle);
                int mint = 0, ink = 0, hover = 0, surface = 0;
                for (int y = 0; y < pixels.Height; y++) {
                    for (int x = 0; x < pixels.Width; x++) {
                        int color = pixels.GetPixel(x, y).ToArgb() & 0xffffff;
                        if (color == 0x64e2c4 && form.stayInTray.Bounds.Contains(x, y)) mint++;
                        if (color == 0xedf4f3) ink++;
                        if (color == 0x23333b && form.openItem.Bounds.Contains(x, y)) hover++;
                        if (color == 0x161f24) surface++;
                    }
                }
                Check(mint > 0 && ink > 0 && hover > 100 && surface > 100,
                    String.Format("tray check/text/hover/surface pixels: {0}/{1}/{2}/{3}", mint, ink, hover, surface));
            }
            menu.Close();

            foreach (int clicks in new[] { 1, 2 }) {
                form.Close();
                Check(!form.Visible && !form.IsDisposed && tray.Visible, "close to tray");
                form.TrayClick(tray, new MouseEventArgs(MouseButtons.Right, 1, 0, 0, 0));
                Check(!form.Visible, "right click leaves hidden");
                form.TrayClick(tray, new MouseEventArgs(MouseButtons.Left, clicks, 0, 0, 0));
                Check(form.Visible && form.Handle == hwnd && form.restoreView.Enabled, "tray restore");
            }
            // Hiding while the DWM restore timer is still pending must cancel it.
            form.Close();
            Check(!form.restoreView.Enabled, "stale restore cancelled");
            form.openItem.PerformClick();
            Check(!form.Visible, "open is deferred");
            Application.DoEvents();
            Check(form.Visible && form.Handle == hwnd, "open command");
            form.Close();
            var origin = SendMessage(signal.Handle, ActivateMessage, IntPtr.Zero, IntPtr.Zero);
            Check(origin == (IntPtr)(0x10000 | 48001) && form.Visible && form.Handle == hwnd, "activation");
            System.Threading.Thread.Sleep(240);
            Application.DoEvents();
            Check(form.view.Visible && !form.restoreView.Enabled, "child surface restored");
            form.Close();
            form.quitItem.PerformClick();
            Check(!form.IsDisposed, "quit is deferred");
            Application.DoEvents();
            Check(form.IsDisposed && !tray.Visible && menu.IsDisposed && signal.Handle == IntPtr.Zero, "quit");
        }
    }
}

static class TrayProbe
{
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, int flags, int access, IntPtr security);
    [DllImport("user32.dll", SetLastError = true)]
    static extern bool SetThreadDesktop(IntPtr desktop);
    [DllImport("user32.dll")]
    static extern bool CloseDesktop(IntPtr desktop);

    static int Main()
    {
        var desktop = CreateDesktop(Guid.NewGuid().ToString("N"), IntPtr.Zero, IntPtr.Zero, 0, 0xC3, IntPtr.Zero);
        if (desktop == IntPtr.Zero) {
            int error = Marshal.GetLastWin32Error();
            Console.Error.WriteLine("CreateDesktop failed " + error);
            return error == 5 ? 77 : 1;
        }
        try {
            int result = 1;
            var worker = new System.Threading.Thread(() => {
                if (!SetThreadDesktop(desktop)) {
                    int error = Marshal.GetLastWin32Error();
                    Console.Error.WriteLine("SetThreadDesktop failed " + error);
                    if (error == 5) result = 77;
                    return;
                }
                try { CoachWindow.CheckTray(); result = 0; }
                catch (Exception ex) { Console.Error.WriteLine(ex); result = 1; }
            });
            worker.Start();
            worker.Join();
            return result;
        }
        finally { CloseDesktop(desktop); }
    }
}
