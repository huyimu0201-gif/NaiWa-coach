// Read only the accessibility subtree of the test-owned window. No global input.
using System;
using System.Diagnostics;
using System.Text;
using System.Threading;
using System.Windows.Automation;

static class ClassroomProbe
{
    static AutomationElement app;

    static AutomationElement WaitFor(bool enabled, params string[] names)
    {
        var choices = Array.ConvertAll(names, s => (Condition)new PropertyCondition(AutomationElement.NameProperty, s));
        var name = choices.Length == 1 ? choices[0] : new OrCondition(choices);
        var timer = Stopwatch.StartNew();
        do {
            try {
                var candidate = app.FindFirst(TreeScope.Descendants, name);
                if (candidate != null && (!enabled || candidate.Current.IsEnabled))
                    return candidate;
            } catch (ElementNotAvailableException) { }
            Thread.Sleep(80);
        } while (timer.ElapsedMilliseconds < 16000);
        foreach (AutomationElement item in app.FindAll(TreeScope.Descendants,
                 new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button)))
            Console.Error.WriteLine("Control: " + item.Current.Name);
        throw new TimeoutException(String.Join("/", names));
    }

    static void Invoke(params string[] names)
    {
        var item = WaitFor(true, names);
        ((InvokePattern)item.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
    }

    static int Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        try {
            app = AutomationElement.FromHandle(new IntPtr(Int64.Parse(args[0])));
            Invoke("问老师", "Ask Teacher");
            for (int i = 0; i < Int32.Parse(args[1]); ++i) {
                if (i == 0) Invoke("AI 梳理考前重点", "AI 细讲本节", "AI exam priorities", "AI explanation");
                else Invoke("举个例子", "Show an example");
                Console.WriteLine("sent");
                if (Console.ReadLine() != "committed") return 2;
                WaitFor(true, "举个例子", "Show an example");
            }
            int turns = 0;
            foreach (AutomationElement item in app.FindAll(TreeScope.Descendants,
                     new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Text))) {
                if (item.Current.Name.Contains("看清边界再相乘")) turns++;
            }
            Console.WriteLine("Accessible final answers: " + turns);
            return turns == Int32.Parse(args[1]) ? 0 : 3;
        }
        catch (Exception error) {
            Console.Error.WriteLine(error);
            return 1;
        }
    }
}
