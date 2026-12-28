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
            var tray = form.tray;
            var menu = form.trayMenu;
            var signal = form.activation;
            Check(tray.Visible && tray.Icon != null && tray.Text == Title, "tray registration");
            form.SetMenuLanguage(true);
            Check(menu.Items[0].Text == "Open NaiWa Coach" && menu.Items[1].Text == "Quit NaiWa Coach", "English");
            form.SetMenuLanguage(false);
            Check(menu.Items[0].Text == "打开 NaiWa Coach" && menu.Items[1].Text == "退出程序", "Chinese");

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
            menu.Items[0].PerformClick();
            Application.DoEvents();
            Check(form.Visible && form.Handle == hwnd, "open command");
            form.Close();
            var origin = SendMessage(signal.Handle, ActivateMessage, IntPtr.Zero, IntPtr.Zero);
            Check(origin == (IntPtr)(0x10000 | 48001) && form.Visible && form.Handle == hwnd, "activation");
            System.Threading.Thread.Sleep(240);
            Application.DoEvents();
            Check(form.view.Visible && !form.restoreView.Enabled, "child surface restored");
            form.Close();
            menu.Items[1].PerformClick();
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
