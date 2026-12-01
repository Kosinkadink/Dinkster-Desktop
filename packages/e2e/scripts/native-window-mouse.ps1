param(
  [Parameter(Mandatory)][string]$OutputPath
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows') {
  throw 'Native input is restricted to GitHub-hosted Windows sessions'
}
Add-Type @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Threading;
public static class NativeMouse {
  public static void Main(string[] args) {
    try {
      if (Environment.GetEnvironmentVariable("GITHUB_ACTIONS") != "true"
        || Environment.GetEnvironmentVariable("RUNNER_ENVIRONMENT") != "github-hosted"
        || Environment.GetEnvironmentVariable("RUNNER_OS") != "Windows")
        throw new InvalidOperationException("Native input is restricted to GitHub-hosted Windows sessions");
      if (args.Length != 7 || (args[2] != "Click" && args[2] != "DoubleClick" && args[2] != "Drag"))
        throw new ArgumentException("Native input requires an owned window and explicit action coordinates");
      // The hosted agent's Terminal activates itself even while no input is sent.
      // Hide its windows in this disposable hosted session before authorizing input.
      var terminals = System.Diagnostics.Process.GetProcessesByName("WindowsTerminal");
      EnumWindows((window, unused) => {
        uint owner;
        GetWindowThreadProcessId(window, out owner);
        if (Array.Exists(terminals, terminal => terminal.Id == owner)) {
          ShowWindow(window, 0);
          Console.WriteLine("{\"hiddenRunnerTerminal\":" + window + ",\"pid\":" + owner + "}");
        }
        return true;
      }, IntPtr.Zero);
      Console.WriteLine("native-input-ready");
      if (Console.ReadLine() != "run") throw new InvalidOperationException("Native input was not authorized after helper startup");
      Run(long.Parse(args[0]), uint.Parse(args[1]), args[2], int.Parse(args[3]), int.Parse(args[4]), int.Parse(args[5]), int.Parse(args[6]));
    } catch (Exception error) {
      Console.Error.WriteLine(error);
      Environment.Exit(1);
    }
  }
  [StructLayout(LayoutKind.Sequential)] struct MouseInput {
    public int dx, dy;
    public uint mouseData, flags, time;
    public UIntPtr extra;
  }
  [StructLayout(LayoutKind.Sequential)] struct Input {
    public uint type;
    public MouseInput mouse;
  }
  [StructLayout(LayoutKind.Sequential)] struct CursorInfo {
    public uint size, flags;
    public IntPtr cursor;
    public int x, y;
  }
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int left, top, right, bottom; }
  [StructLayout(LayoutKind.Sequential)] struct GuiThreadInfo {
    public uint size, flags;
    public IntPtr active, focus, capture, menuOwner, moveSize, caret;
    public Rect caretRect;
  }
  [StructLayout(LayoutKind.Sequential)] struct Point { public int x, y; }
  delegate bool EnumWindowProc(IntPtr window, IntPtr parameter);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowProc callback, IntPtr parameter);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window, int command);
  [DllImport("user32.dll", SetLastError = true)] static extern bool GetGUIThreadInfo(uint thread, ref GuiThreadInfo info);
  [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CursorInfo info);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, Input[] inputs, int size);
  static void TraceThread(IntPtr window, string name) {
    uint pid;
    var thread = GetWindowThreadProcessId(window, out pid);
    var info = new GuiThreadInfo { size = (uint)Marshal.SizeOf(typeof(GuiThreadInfo)) };
    if (!GetGUIThreadInfo(thread, ref info)) {
      Console.Error.WriteLine(name + " GUI thread query failed: " + Marshal.GetLastWin32Error());
      return;
    }
    Console.Error.WriteLine(name + " thread=" + thread + " pid=" + pid + " flags=" + info.flags
      + " active=" + info.active + " focus=" + info.focus + " capture=" + info.capture
      + " menu=" + info.menuOwner + " moveSize=" + info.moveSize);
  }
  static void Guard(IntPtr window, uint expectedPid, string stage) {
    uint pid;
    var foreground = GetForegroundWindow();
    GetWindowThreadProcessId(foreground, out pid);
    if (foreground != window || pid != expectedPid) {
      var process = pid == 0 ? "none" : System.Diagnostics.Process.GetProcessById((int)pid).ProcessName;
      var cursor = new CursorInfo { size = (uint)Marshal.SizeOf(typeof(CursorInfo)) };
      GetCursorInfo(ref cursor);
      var target = GetAncestor(WindowFromPoint(new Point { x = cursor.x, y = cursor.y }), 2);
      uint targetPid;
      GetWindowThreadProcessId(target, out targetPid);
      TraceThread(window, "expected");
      TraceThread(foreground, "foreground");
      throw new InvalidOperationException("Owned Electron window is not foreground; refusing input during " + stage + ". Expected " + window + "/" + expectedPid + ", actual " + foreground + "/" + pid + " (" + process + "), cursor " + cursor.x + "," + cursor.y + ", target " + target + "/" + targetPid);
    }
  }
  static void Move(IntPtr window, uint pid, int x, int y, string stage) {
    Guard(window, pid, stage + " to " + x + "," + y);
    var input = new Input { mouse = new MouseInput {
      dx = (int)Math.Round((x - GetSystemMetrics(76)) * 65535.0 / (GetSystemMetrics(78) - 1)),
      dy = (int)Math.Round((y - GetSystemMetrics(77)) * 65535.0 / (GetSystemMetrics(79) - 1)),
      flags = 0xC001
    } };
    if (SendInput(1, new[] { input }, Marshal.SizeOf(typeof(Input))) != 1)
      throw new Win32Exception(Marshal.GetLastWin32Error());
  }
  static void Button(uint flags) {
    var input = new Input { mouse = new MouseInput { flags = flags } };
    if (SendInput(1, new[] { input }, Marshal.SizeOf(typeof(Input))) != 1)
      throw new Win32Exception(Marshal.GetLastWin32Error());
  }
  public static void Run(long handle, uint pid, string action, int x, int y, int endX, int endY) {
    var window = new IntPtr(handle);
    uint owner;
    GetWindowThreadProcessId(window, out owner);
    if (owner != pid) throw new InvalidOperationException("Window does not belong to the expected Electron process");
    Move(window, pid, x, y, "initial move");
    Guard(window, pid, "target verification");
    var start = new CursorInfo { size = (uint)Marshal.SizeOf(typeof(CursorInfo)) };
    if (!GetCursorInfo(ref start)) throw new InvalidOperationException("Cannot read native cursor state before input");
    var target = GetAncestor(WindowFromPoint(new Point { x = start.x, y = start.y }), 2);
    uint targetPid;
    GetWindowThreadProcessId(target, out targetPid);
    IntPtr hitTest;
    if (SendMessageTimeout(window, 0x84, IntPtr.Zero, new IntPtr((y << 16) | (x & 0xffff)), 2, 1000, out hitTest) == IntPtr.Zero)
      throw new Win32Exception(Marshal.GetLastWin32Error());
    Console.WriteLine("{\"requestedX\":" + x + ",\"requestedY\":" + y + ",\"actualX\":" + start.x + ",\"actualY\":" + start.y + ",\"targetWindow\":" + target + ",\"targetPid\":" + targetPid + ",\"hitTest\":" + hitTest + "}");
    if (target != window || targetPid != pid) throw new InvalidOperationException("Native mouse target is not the verified Electron window; refusing input");
    Button(2);
    try {
      if (action == "Drag") {
        int thresholdX = GetSystemMetrics(68), thresholdY = GetSystemMetrics(69);
        Console.WriteLine("{\"thresholdX\":" + thresholdX + ",\"thresholdY\":" + thresholdY + "}");
        for (int step = 1; step <= 20; step++) {
          Move(window, pid, x + (endX - x) * step / 20, y + (endY - y) * step / 20, "drag step " + step);
          Thread.Sleep(20);
        }
      } else Thread.Sleep(60);
      Guard(window, pid, "button release");
    } finally {
      // Balance our press even after foreground loss; no new movement or press on failure.
      Button(4);
    }
    if (action == "DoubleClick") {
      Thread.Sleep(80);
      Guard(window, pid, "second click");
      Button(2);
      try { Thread.Sleep(60); }
      finally { Button(4); }
    }
    var cursor = new CursorInfo { size = (uint)Marshal.SizeOf(typeof(CursorInfo)) };
    if (!GetCursorInfo(ref cursor)) throw new InvalidOperationException("Cannot read native cursor state");
    Console.WriteLine("{\"cursorFlags\":" + cursor.flags + ",\"x\":" + cursor.x + ",\"y\":" + cursor.y + "}");
  }
}
'@ -OutputAssembly $OutputPath -OutputType WindowsApplication
