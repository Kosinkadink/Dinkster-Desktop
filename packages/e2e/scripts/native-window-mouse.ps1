param(
  [Parameter(Mandatory)][long]$Handle,
  [Parameter(Mandatory)][uint32]$ProcessId,
  [Parameter(Mandatory)][ValidateSet('Click', 'DoubleClick', 'Drag')][string]$Action,
  [Parameter(Mandatory)][int]$X,
  [Parameter(Mandatory)][int]$Y,
  [int]$EndX,
  [int]$EndY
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
  [StructLayout(LayoutKind.Sequential)] struct Point { public int x, y; }
  [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CursorInfo info);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, Input[] inputs, int size);
  static void Guard(IntPtr window, uint expectedPid) {
    uint pid;
    var foreground = GetForegroundWindow();
    GetWindowThreadProcessId(foreground, out pid);
    if (foreground != window || pid != expectedPid) {
      var process = pid == 0 ? "none" : System.Diagnostics.Process.GetProcessById((int)pid).ProcessName;
      throw new InvalidOperationException("Owned Electron window is not foreground; refusing input. Expected " + window + "/" + expectedPid + ", actual " + foreground + "/" + pid + " (" + process + ")");
    }
  }
  static void Move(IntPtr window, uint pid, int x, int y) {
    Guard(window, pid);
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
    Move(window, pid, x, y);
    Guard(window, pid);
    var start = new CursorInfo { size = (uint)Marshal.SizeOf(typeof(CursorInfo)) };
    if (!GetCursorInfo(ref start)) throw new InvalidOperationException("Cannot read native cursor state before input");
    var target = GetAncestor(WindowFromPoint(new Point { x = start.x, y = start.y }), 2);
    uint targetPid;
    GetWindowThreadProcessId(target, out targetPid);
    Console.WriteLine("{\"requestedX\":" + x + ",\"requestedY\":" + y + ",\"actualX\":" + start.x + ",\"actualY\":" + start.y + ",\"targetWindow\":" + target + ",\"targetPid\":" + targetPid + "}");
    if (target != window || targetPid != pid) throw new InvalidOperationException("Native mouse target is not the verified Electron window; refusing input");
    Button(2);
    try {
      if (action == "Drag") {
        int thresholdX = GetSystemMetrics(68), thresholdY = GetSystemMetrics(69);
        Console.WriteLine("{\"thresholdX\":" + thresholdX + ",\"thresholdY\":" + thresholdY + "}");
        for (int step = 1; step <= 20; step++) {
          Move(window, pid, x + (endX - x) * step / 20, y + (endY - y) * step / 20);
          Thread.Sleep(20);
        }
      } else Thread.Sleep(60);
      Guard(window, pid);
    } finally {
      // Balance our press even after foreground loss; no new movement or press on failure.
      Button(4);
    }
    if (action == "DoubleClick") {
      Thread.Sleep(80);
      Guard(window, pid);
      Button(2);
      try { Thread.Sleep(60); }
      finally { Button(4); }
    }
    var cursor = new CursorInfo { size = (uint)Marshal.SizeOf(typeof(CursorInfo)) };
    if (!GetCursorInfo(ref cursor)) throw new InvalidOperationException("Cannot read native cursor state");
    Console.WriteLine("{\"cursorFlags\":" + cursor.flags + ",\"x\":" + cursor.x + ",\"y\":" + cursor.y + "}");
  }
}
'@
[Console]::WriteLine('native-input-ready')
if ([Console]::ReadLine() -ne 'run') { throw 'Native input was not authorized after helper startup' }
[NativeMouse]::Run($Handle, $ProcessId, $Action, $X, $Y, $EndX, $EndY)
