// Reproduce the observed intra-process WctSendMessage wait deterministically
// on a private desktop. The slow receiver is a fixture, not a claim about D19.
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using System.Threading;

sealed partial class CoachWindow
{
    sealed class SlowReceiver : NativeWindow
    {
        public SlowReceiver()
        {
            CreateHandle(new CreateParams { Parent = (IntPtr)(-3) });
        }
        protected override void WndProc(ref Message m)
        {
            // The harness releases the receiver only after both samples are
            // persisted. A fixed sleep races symbol loading on busy runners.
            if (m.Msg == 0x8042) { Console.ReadLine(); Application.ExitThread(); return; }
            base.WndProc(ref m);
        }
    }

    [DllImport("user32.dll")]
    static extern IntPtr SendMessage(IntPtr hwnd, int msg, IntPtr wparam, IntPtr lparam);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern IntPtr CreateDesktop(string name, IntPtr dev, IntPtr mode, int flags, int access, IntPtr sa);
    [DllImport("user32.dll")]
    static extern bool SetThreadDesktop(IntPtr desktop);

    public static int Probe(bool synchronous)
    {
        IntPtr desktop = CreateDesktop(Guid.NewGuid().ToString("N"), IntPtr.Zero, IntPtr.Zero, 0, 0xC3, IntPtr.Zero);
        if (desktop == IntPtr.Zero || !SetThreadDesktop(desktop)) return 77;
        IntPtr target = IntPtr.Zero;
        var ready = new ManualResetEvent(false);
        var receiver = new Thread(() => {
            var window = new SlowReceiver();
            target = window.Handle;
            ready.Set();
            Application.Run();
            window.DestroyHandle();
        }) { IsBackground = true };
        receiver.Start();
        if (!ready.WaitOne(5000)) return 2;
        using (var form = new CoachWindow(new Uri("http://127.0.0.1:8766"), Guid.NewGuid().ToString("N"))) {
            form.Shown -= form.Open;
            form.Shown += (s, e) => form.BeginInvoke((Action)(() => {
                form.StartMonitor();
                form.ReadTiming("{\"type\":\"operation\",\"operation_id\":\"phase1-pump\",\"phase\":\"accepted\"}");
                if (synchronous) SendMessage(target, 0x8042, IntPtr.Zero, IntPtr.Zero);
                else PostMessage(target, 0x8042, IntPtr.Zero, IntPtr.Zero);
                form.TraceEvent("dispatch_return");
            }));
            using (var timer = new System.Windows.Forms.Timer { Interval = 150 }) {
                timer.Tick += (s, e) => { if (!receiver.IsAlive) form.Quit(); };
                timer.Start();
                Application.Run(form);
            }
        }
        return receiver.Join(3000) ? 0 : 3;
    }
}

static class PumpProbe
{
    static int Main(string[] args)
    {
        int result = 1;
        var ui = new Thread(() => { result = CoachWindow.Probe(args[0] == "sync"); });
        ui.Start();
        ui.Join();
        return result;
    }
}
