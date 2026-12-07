using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

// Observe actual top-level windows on the test user's desktop, including a
// console hosted by an existing Windows Terminal process outside the SDK job.
public static class RelayConsoleWindowWatch {
    delegate void WinEvent(IntPtr hook, uint evt, IntPtr hwnd, int obj, int child, uint thread, uint time);
    static readonly WinEvent callback = Observe;
    const uint Foreground = 3, Show = 0x8002;
    static IntPtr calibrationWindow;
    static bool calibrated, recording;

    [DllImport("user32.dll", SetLastError = true)]
    static extern IntPtr SetWinEventHook(uint first, uint last, IntPtr module, WinEvent handler, uint pid, uint tid, uint flags);
    [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint thread);
    [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder info, uint size, out uint needed);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("kernel32.dll")] static extern IntPtr OpenThread(uint access, bool inherit, uint thread);
    [DllImport("kernel32.dll")] static extern uint GetProcessIdOfThread(IntPtr thread);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder name, int length);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateWindowEx(uint exStyle, string cls, string name, uint style, int x, int y, int w, int h,
        IntPtr parent, IntPtr menu, IntPtr instance, IntPtr data);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int cmd);
    [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr hwnd);

    static string DesktopName(IntPtr handle) {
        var name = new StringBuilder(256);
        uint needed;
        if (handle == IntPtr.Zero || !GetUserObjectInformation(handle, 2, name, (uint)name.Capacity * 2, out needed)) {
            throw new InvalidOperationException("Could not verify the input desktop");
        }
        return name.ToString();
    }

    static void Observe(IntPtr hook, uint evt, IntPtr hwnd, int obj, int child, uint thread, uint time) {
        if (hwnd == IntPtr.Zero || obj != 0 || child != 0) return;
        IntPtr root = GetAncestor(hwnd, 2);
        if (root != IntPtr.Zero && root != hwnd) return;
        bool control = hwnd == calibrationWindow && evt == Show;
        if (!recording && !control) return;
        var cls = new StringBuilder(256);
        GetClassName(hwnd, cls, cls.Capacity);
        uint pid;
        GetWindowThreadProcessId(hwnd, out pid);
        // SHOW is delivered asynchronously. A very short flash can already
        // have lost its HWND; resolve its event thread or flag it as unknown.
        if (pid == 0) {
            IntPtr handle = OpenThread(0x0800, false, thread);
            if (handle != IntPtr.Zero) {
                try { pid = GetProcessIdOfThread(handle); } finally { CloseHandle(handle); }
            }
        }
        string exe = "";
        try { if (pid != 0) using (var process = Process.GetProcessById((int)pid)) exe = process.ProcessName; }
        catch (ArgumentException) {} // Already exited.
        catch (InvalidOperationException) {}
        catch (System.ComponentModel.Win32Exception) {}
        string className = cls.ToString();
        bool consoleClass = className == "ConsoleWindowClass" || className == "CASCADIA_HOSTING_WINDOW_CLASS"
            || className == "mintty";
        bool consoleProcess = Array.IndexOf(new[] { "cmd", "conhost", "openconsole", "windowsterminal",
            "windowsterminalpreview", "powershell", "pwsh", "mintty" }, exe.ToLowerInvariant()) >= 0;
        if (consoleClass || consoleProcess || (root == IntPtr.Zero && exe == "")) {
            if (control) { calibrated = true; return; }
            Console.WriteLine("event\t{0}\t{1}\t{2}\t{3}", evt == Show ? "show" : "foreground", pid, exe, className);
        }
    }

    public static void Run(string stopFile, int parentPid) {
        IntPtr input = OpenInputDesktop(0, false, 1); // DESKTOP_READOBJECTS
        try {
            if (DesktopName(input) != DesktopName(GetThreadDesktop(GetCurrentThreadId()))) {
                throw new InvalidOperationException("Window watch is on a different desktop than the user");
            }
        } finally { if (input != IntPtr.Zero) CloseDesktop(input); }
        IntPtr showHook = SetWinEventHook(Show, Show, IntPtr.Zero, callback, 0, 0, 0);
        IntPtr focusHook = SetWinEventHook(Foreground, Foreground, IntPtr.Zero, callback, 0, 0, 0);
        try {
            if (showHook == IntPtr.Zero || focusHook == IntPtr.Zero) throw new InvalidOperationException("WinEvent hook failed");
            // SW_SHOWNOACTIVATE, WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW. Verify
            // SHOW delivery on this desktop without putting a window on screen.
            calibrationWindow = CreateWindowEx(0x08000080, "STATIC", "", 0x80000000, -32000, -32000, 1, 1,
                IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
            if (calibrationWindow == IntPtr.Zero) throw new InvalidOperationException("Could not create calibration window");
            ShowWindow(calibrationWindow, 4);
            var clock = Stopwatch.StartNew();
            while (!calibrated && clock.ElapsedMilliseconds < 5000) { Application.DoEvents(); Thread.Sleep(5); }
            DestroyWindow(calibrationWindow);
            calibrationWindow = IntPtr.Zero;
            if (!calibrated) throw new TimeoutException("Window show positive control was not observed");
            recording = true;
            Console.WriteLine("ready");
            using (var parent = Process.GetProcessById(parentPid)) {
                while (!File.Exists(stopFile)) {
                    Application.DoEvents();
                    if (parent.HasExited || clock.ElapsedMilliseconds > 120000) throw new TimeoutException("Window watch abandoned");
                    Thread.Sleep(5);
                }
            }
            // Let any out-of-context notifications already in transit arrive.
            clock.Restart();
            while (clock.ElapsedMilliseconds < 150) { Application.DoEvents(); Thread.Sleep(5); }
            Console.WriteLine("done");
        } finally {
            recording = false;
            if (calibrationWindow != IntPtr.Zero) DestroyWindow(calibrationWindow);
            if (focusHook != IntPtr.Zero) UnhookWinEvent(focusHook);
            if (showHook != IntPtr.Zero) UnhookWinEvent(showHook);
        }
    }
}
