import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { assertLocalLookupPath, windowsPowerShellPath } from './remote-share.js';
import { killProcessTree } from '../backends/process-tree.js';
import { DESKTOP_ACTIONS } from '../../extension/shared/exec-scope.js';

const INPUT_ACTIONS = new Set(['desktop_click', 'desktop_drag', 'desktop_scroll', 'desktop_type', 'desktop_key']);
const APP_NAMES = new Set(['notepad', 'notepad.exe', 'explorer', 'explorer.exe', 'calc', 'calc.exe', 'mspaint', 'mspaint.exe']);
const SNAPSHOT_MAX_AGE_MS = 5 * 60 * 1000;
const CANCEL_KILL_GRACE_MS = 2000;
const ABORT_MESSAGE = 'Operation aborted by user';
let desktopBusy = false;
let desktopRevision = 0;

function boundedText(value, max, name) {
  if (typeof value !== 'string' || !value.length || value.length > max || value.includes('\0')) {
    throw new Error(`Invalid desktop ${name}`);
  }
  return value;
}

function imageCoordinate(value, bound) {
  if (!Number.isInteger(value) || value < 0 || value >= bound) throw new Error('Coordinates are outside the desktop snapshot');
  return value;
}

function validateAction(action, target) {
  const name = action?.action;
  if (!DESKTOP_ACTIONS.includes(name)) throw new Error('Unsupported desktop action');
  const request = { action: name };
  if (name === 'desktop_focus') {
    const id = boundedText(action.id, 20, 'window id');
    if (!/^\d+$/.test(id) || BigInt(id) <= 0n || BigInt(id) > 9223372036854775807n) throw new Error('Invalid desktop window id');
    request.id = id;
  }
  if (name === 'desktop_launch') {
    const app = boundedText(action.text, 500, 'application').trim();
    if (!APP_NAMES.has(app.toLowerCase()) && (!/^[a-z]:\\/i.test(app) || path.win32.extname(app).toLowerCase() !== '.exe' || app.includes('"') || app.slice(2).includes(':'))) {
      throw new Error('Specify a built-in application name or an absolute local .exe path without arguments');
    }
    request.text = app;
  }
  if (INPUT_ACTIONS.has(name)) {
    if (!target) throw new Error('Capture a fresh desktop snapshot before sending input');
    request.target = target;
    if (name === 'desktop_click' || name === 'desktop_drag') {
      request.x = imageCoordinate(action.x, target.imageWidth);
      request.y = imageCoordinate(action.y, target.imageHeight);
    }
    if (name === 'desktop_click') {
      request.button = action.button ?? 'left';
      request.count = action.count ?? 1;
      if (!['left', 'right', 'middle'].includes(request.button) || ![1, 2].includes(request.count)) throw new Error('Invalid desktop click button or count');
    }
    if (name === 'desktop_drag') {
      request.toX = imageCoordinate(action.toX, target.imageWidth);
      request.toY = imageCoordinate(action.toY, target.imageHeight);
    }
    if (name === 'desktop_scroll') {
      request.direction = action.direction;
      request.amount = action.amount ?? 1;
      if (!['up', 'down', 'left', 'right'].includes(request.direction) || !Number.isInteger(request.amount) || request.amount < 1 || request.amount > 20) throw new Error('Invalid desktop scroll (1–20 wheel notches)');
    }
    if (name === 'desktop_type') request.text = boundedText(action.text, 4096, 'text');
    if (name === 'desktop_key') {
      request.key = boundedText(action.key, 24, 'key').trim();
      if (!request.key) throw new Error('Invalid desktop key');
      request.modifiers = action.modifiers ?? [];
      if (!Array.isArray(request.modifiers) || request.modifiers.length > 4 || request.modifiers.some((key) => !['ctrl', 'alt', 'shift', 'meta'].includes(key))) throw new Error('Invalid desktop key modifiers');
    }
  }
  return request;
}

function runNativeProcess(scriptFile, request, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(windowsPowerShellPath(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile], {
      windowsHide: true,
      cwd: path.dirname(scriptFile),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let failure;
    let cancelTimer = null;
    let termination;
    const kill = () => {
      termination ??= Promise.resolve(killProcessTree(child)).catch(() => {});
    };
    const fail = (error) => {
      failure ??= error;
      kill();
    };
    const cancel = () => {
      failure ??= new Error(ABORT_MESSAGE);
      if (INPUT_ACTIONS.has(request.action) || request.action === 'desktop_focus' || request.action === 'desktop_launch') {
        try {
          writeFileSync(path.join(path.dirname(scriptFile), 'cancel'), '');
          cancelTimer ??= setTimeout(kill, CANCEL_KILL_GRACE_MS);
        } catch {
          kill();
        }
      } else {
        kill();
      }
    };
    const timer = setTimeout(() => fail(new Error('Desktop action timed out')), 15000);
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (part) => {
      stdout += part;
      if (stdout.length > 1024 * 1024) fail(new Error('Desktop action result exceeds the supported size'));
    });
    child.stderr.on('data', (part) => {
      if (stderr.length < 2000) stderr += part.slice(0, 2000 - stderr.length);
    });
    child.stdin.on('error', () => {});
    child.on('error', (error) => { failure ??= error; });
    child.on('close', async (code) => {
      clearTimeout(timer);
      clearTimeout(cancelTimer);
      signal?.removeEventListener('abort', cancel);
      await termination;
      if (failure) return reject(failure);
      if (code !== 0) return reject(new Error(stderr.trim() || 'Windows desktop action failed'));
      try {
        return resolve(JSON.parse(stdout));
      } catch {
        return reject(new Error('Invalid response from Windows desktop controller'));
      }
    });
    child.stdin.end(Buffer.from(JSON.stringify(request), 'utf8').toString('base64'));
  });
}

async function executeNative(request, signal) {
  if (signal?.aborted) throw new Error(ABORT_MESSAGE);
  if (request.action === 'desktop_launch' && path.win32.isAbsolute(request.text)) await assertLocalLookupPath(request.text);
  if (signal?.aborted) throw new Error(ABORT_MESSAGE);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-desktop-'));
  const scriptFile = path.join(directory, 'desktop.ps1');
  let failed = false;
  try {
    await fs.writeFile(scriptFile, NATIVE_SCRIPT, 'utf8');
    if (signal?.aborted) throw new Error(ABORT_MESSAGE);
    return await runNativeProcess(scriptFile, request, signal);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch((error) => {
      if (!failed) throw error;
    });
  }
}

function snapshotResult(result) {
  const { target, screenshot, screenMeta, detail } = result ?? {};
  if (!target || !Number.isInteger(target.imageWidth) || target.imageWidth < 1 || target.imageWidth > 1024
    || !Number.isInteger(target.imageHeight) || target.imageHeight < 1 || target.imageHeight > 1024
    || typeof target.windowId !== 'string' || !screenMeta || screenMeta.windowId !== target.windowId
    || screenMeta.imageWidth !== target.imageWidth || screenMeta.imageHeight !== target.imageHeight
    || screenshot?.mimeType !== 'image/jpeg' || typeof screenshot.data !== 'string' || !screenshot.data.length
    || Buffer.from(screenshot.data, 'base64').length > 512 * 1024 || typeof detail !== 'string') {
    throw new Error('Invalid desktop snapshot');
  }
  return { target: structuredClone(target), screenshot, screenMeta, detail };
}

export function createDesktopController({ platform = process.platform, execute = executeNative, now = Date.now } = {}) {
  let target = null;
  let capturedAt = 0;
  let capturedRevision = -1;
  let disposed = false;
  const controller = new AbortController();
  return {
    async run(action, { signal } = {}) {
      if (platform !== 'win32') throw new Error('Computer Use is only supported on Windows');
      if (disposed || signal?.aborted) throw new Error(ABORT_MESSAGE);
      if (desktopBusy) throw new Error('Another desktop action is in progress');
      if (target && (now() - capturedAt > SNAPSHOT_MAX_AGE_MS || capturedRevision !== desktopRevision)) target = null;
      const request = validateAction(action, target);
      target = null;
      if (INPUT_ACTIONS.has(request.action) || request.action === 'desktop_focus' || request.action === 'desktop_launch') desktopRevision++;
      desktopBusy = true;
      try {
        const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
        const result = await execute(request, combinedSignal);
        if (combinedSignal.aborted) throw new Error(ABORT_MESSAGE);
        if (request.action === 'desktop_snapshot') {
          const snapshot = snapshotResult(result);
          target = snapshot.target;
          capturedAt = now();
          capturedRevision = desktopRevision;
          return { detail: snapshot.detail, screenshot: snapshot.screenshot, screenMeta: snapshot.screenMeta };
        }
        if (typeof result?.detail !== 'string') throw new Error('Invalid response from Windows desktop controller');
        return { detail: result.detail };
      } finally {
        desktopBusy = false;
      }
    },
    dispose() {
      disposed = true;
      target = null;
      controller.abort();
    },
  };
}

const NATIVE_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
try {
  Add-Type -AssemblyName System.Drawing,UIAutomationClient,UIAutomationTypes,WindowsBase,System.Web.Extensions
  $references = @('System.dll', 'System.Core.dll', [System.Drawing.Bitmap].Assembly.Location, [System.Windows.Automation.AutomationElement].Assembly.Location, [System.Windows.Automation.ControlType].Assembly.Location, [System.Windows.Rect].Assembly.Location, [System.Web.Script.Serialization.JavaScriptSerializer].Assembly.Location)
  Add-Type -ReferencedAssemblies $references -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;

namespace AgyDesktop {
  public sealed class Target {
    public string windowId, title;
    public uint processId;
    public int left, top, width, height, imageWidth, imageHeight;
    public int frameLeft, frameTop, frameRight, frameBottom;
    public int virtualLeft, virtualTop, virtualWidth, virtualHeight;
  }
  public sealed class Request {
    public string action, id, text, key, button, direction;
    public string[] modifiers;
    public int x, y, toX, toY, count, amount;
    public Target target;
  }
  public static class Native {
    [StructLayout(LayoutKind.Sequential)] struct POINT { public int x, y; public POINT(int x, int y) { this.x=x; this.y=y; } }
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint data, flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort vk, scan; public uint flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Explicit)] struct INPUTUNION {
      [FieldOffset(0)] public MOUSEINPUT mouse;
      [FieldOffset(0)] public KEYBDINPUT key;
    }
    [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION item; }
    [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr hwnd; public uint message; public UIntPtr wParam; public IntPtr lParam; public uint time; public POINT pt; }
    delegate bool WindowCallback(IntPtr hwnd, IntPtr lparam);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback callback, IntPtr lparam);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int maxCount);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr hwnd, int command);
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint attach, uint attachTo, bool enabled);
    [DllImport("user32.dll")] static extern bool PeekMessage(out MSG msg, IntPtr hwnd, uint first, uint last, uint remove);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int metric);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT point);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool GetUserObjectInformation(IntPtr obj, int index, StringBuilder information, uint length, out uint required);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("shcore.dll")] static extern int SetProcessDpiAwareness(int awareness);
    [DllImport("user32.dll")] static extern bool IsProcessDPIAware();
    [DllImport("user32.dll", SetLastError=true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);

    static void SetDpiAwareness() {
      try {
        if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
        if (SetThreadDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero) return;
        if (SetThreadDpiAwarenessContext(new IntPtr(-3)) != IntPtr.Zero) return;
      } catch (EntryPointNotFoundException) {}
      try { if (SetProcessDpiAwareness(2) == 0) return; }
      catch (DllNotFoundException) {} catch (EntryPointNotFoundException) {}
      if (!IsProcessDPIAware()) throw new InvalidOperationException("Could not establish DPI-aware coordinates.");
    }
    static void EnsureDesktop() {
      if (!Environment.UserInteractive || Process.GetCurrentProcess().SessionId == 0)
        throw new InvalidOperationException("Computer Use requires an interactive Windows desktop.");
      IntPtr desktop = OpenInputDesktop(0, false, 1);
      if (desktop == IntPtr.Zero) throw new InvalidOperationException("The Windows input desktop is locked or unavailable.");
      try {
        StringBuilder name = new StringBuilder(128);
        uint size;
        if (!GetUserObjectInformation(desktop, 2, name, 256, out size) || !String.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase))
          throw new InvalidOperationException("The Windows input desktop is locked or unavailable.");
      } finally { CloseDesktop(desktop); }
    }
    static void CheckCancel(string cancelPath) {
      if (File.Exists(cancelPath)) throw new OperationCanceledException("Operation aborted by user");
    }
    static string Title(IntPtr hwnd) {
      StringBuilder text = new StringBuilder(257);
      GetWindowText(hwnd, text, text.Capacity);
      return text.ToString();
    }
    static IntPtr Handle(string id) { return new IntPtr(Int64.Parse(id)); }
    static Rectangle VirtualScreen() { return new Rectangle(GetSystemMetrics(76), GetSystemMetrics(77), GetSystemMetrics(78), GetSystemMetrics(79)); }
    static Target CurrentTarget() { return WindowTarget(GetForegroundWindow()); }
    static Target WindowTarget(IntPtr hwnd) {
      RECT frame;
      if (hwnd == IntPtr.Zero || IsIconic(hwnd) || !IsWindowVisible(hwnd) || !GetWindowRect(hwnd, out frame))
        throw new InvalidOperationException("No active window is available.");
      Rectangle screen = VirtualScreen();
      Rectangle visible = Rectangle.Intersect(Rectangle.FromLTRB(frame.left, frame.top, frame.right, frame.bottom), screen);
      if (visible.Width <= 0 || visible.Height <= 0 || (long)visible.Width * visible.Height > 32000000)
        throw new InvalidOperationException("Active window is outside the supported screen bounds.");
      uint pid;
      GetWindowThreadProcessId(hwnd, out pid);
      double scale = Math.Min(1.0, 1024.0 / Math.Max(visible.Width, visible.Height));
      return new Target {
        windowId=hwnd.ToInt64().ToString(), title=Title(hwnd), processId=pid,
        left=visible.Left, top=visible.Top, width=visible.Width, height=visible.Height,
        imageWidth=Math.Max(1, (int)Math.Round(visible.Width*scale)), imageHeight=Math.Max(1, (int)Math.Round(visible.Height*scale)),
        frameLeft=frame.left, frameTop=frame.top, frameRight=frame.right, frameBottom=frame.bottom,
        virtualLeft=screen.Left, virtualTop=screen.Top, virtualWidth=screen.Width, virtualHeight=screen.Height
      };
    }
    static void CheckTarget(Target expected) {
      CheckTarget(expected, CurrentTarget());
    }
    static void CheckTarget(Target expected, Target current) {
      if (expected == null || current.windowId != expected.windowId || current.processId != expected.processId || current.title != expected.title ||
          current.frameLeft != expected.frameLeft || current.frameTop != expected.frameTop || current.frameRight != expected.frameRight || current.frameBottom != expected.frameBottom ||
          current.left != expected.left || current.top != expected.top || current.width != expected.width || current.height != expected.height ||
          current.virtualLeft != expected.virtualLeft || current.virtualTop != expected.virtualTop || current.virtualWidth != expected.virtualWidth || current.virtualHeight != expected.virtualHeight)
        throw new InvalidOperationException("The active window changed. Capture a new desktop snapshot before sending input.");
    }
    static string TextLine(string value, int max) {
      if (String.IsNullOrEmpty(value)) return "";
      string line = value.Replace('\r', ' ').Replace('\n', ' ').Trim();
      return line.Length <= max ? line : line.Substring(0, max);
    }
    static string Accessibility(Target target, string cancelPath) {
      StringBuilder result = new StringBuilder();
      try {
        AutomationElement root = AutomationElement.FromHandle(Handle(target.windowId));
        TreeWalker walker = TreeWalker.ControlViewWalker;
        Queue<AutomationElement> queue = new Queue<AutomationElement>();
        if (root != null) queue.Enqueue(root);
        int visited=0;
        while (queue.Count > 0 && visited++ < 160 && result.Length < 4800) {
          CheckCancel(cancelPath);
          AutomationElement node = queue.Dequeue();
          try {
            AutomationElement.AutomationElementInformation info = node.Current;
            System.Windows.Rect bounds = info.BoundingRectangle;
            if (!info.IsOffscreen && !bounds.IsEmpty && bounds.Width > 0 && bounds.Height > 0 && bounds.Right > target.left && bounds.Left < target.left + target.width && bounds.Bottom > target.top && bounds.Top < target.top + target.height) {
              string name = info.IsPassword ? "[password field]" : TextLine(info.Name, 160);
              if (name.Length > 0 || info.IsKeyboardFocusable) {
                int x=(int)Math.Max(0, Math.Floor((bounds.Left-target.left)*target.imageWidth/target.width));
                int y=(int)Math.Max(0, Math.Floor((bounds.Top-target.top)*target.imageHeight/target.height));
                int right=(int)Math.Min(target.imageWidth-1, Math.Ceiling((bounds.Right-target.left)*target.imageWidth/target.width)-1);
                int bottom=(int)Math.Min(target.imageHeight-1, Math.Ceiling((bounds.Bottom-target.top)*target.imageHeight/target.height)-1);
                result.AppendFormat("{0} [{1},{2}-{3},{4}] {5}{6}\n", TextLine(info.ControlType.ProgrammaticName, 50), x, y, right, bottom, name, info.IsEnabled ? "" : " (disabled)");
              }
            }
            AutomationElement child = walker.GetFirstChild(node);
            while (child != null && visited + queue.Count < 160) {
              CheckCancel(cancelPath);
              queue.Enqueue(child);
              child = walker.GetNextSibling(child);
            }
          } catch (ElementNotAvailableException) {} catch (InvalidOperationException) {}
        }
      } catch (OperationCanceledException) { throw; }
      catch (Exception) { result.Append("Accessibility information is unavailable for this window.\n"); }
      return result.ToString();
    }
    static object Snapshot(string cancelPath) {
      Target target = CurrentTarget();
      string data = null;
      using (Bitmap physical = new Bitmap(target.width, target.height, PixelFormat.Format24bppRgb)) {
        using (Graphics graphics = Graphics.FromImage(physical)) {
          graphics.CopyFromScreen(target.left, target.top, 0, 0, physical.Size, CopyPixelOperation.SourceCopy);
        }
        using (Bitmap image = new Bitmap(target.imageWidth, target.imageHeight, PixelFormat.Format24bppRgb)) {
          using (Graphics graphics = Graphics.FromImage(image)) {
            graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
            graphics.DrawImage(physical, 0, 0, image.Width, image.Height);
          }
          ImageCodecInfo encoder = Array.Find(ImageCodecInfo.GetImageEncoders(), item => item.MimeType == "image/jpeg");
          foreach (long quality in new long[] {75, 55, 35, 15}) {
            using (MemoryStream stream = new MemoryStream())
            using (EncoderParameters parameters = new EncoderParameters(1)) {
              parameters.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, quality);
              image.Save(stream, encoder, parameters);
              if (stream.Length <= 512 * 1024) { data = Convert.ToBase64String(stream.ToArray()); break; }
            }
          }
        }
      }
      if (data == null) throw new InvalidOperationException("Desktop screenshot exceeds the supported image size.");
      string tree = Accessibility(target, cancelPath);
      EnsureDesktop();
      CheckTarget(target);
      CheckCancel(cancelPath);
      return new {
        target=target,
        detail="Active desktop window " + target.windowId + ": " + TextLine(target.title, 256) + "\nScreenshot coordinates: " + target.imageWidth + " x " + target.imageHeight + "\nAccessible controls (image pixel bounds):\n" + tree,
        screenshot=new { data=data, mimeType="image/jpeg" },
        screenMeta=new { windowId=target.windowId, title=target.title, width=target.imageWidth, height=target.imageHeight, imageWidth=target.imageWidth, imageHeight=target.imageHeight, viewportWidth=target.width, viewportHeight=target.height, scale=(double)target.imageWidth/target.width }
      };
    }
    static object ListWindows(string cancelPath) {
      List<string> windows = new List<string>();
      IntPtr active = GetForegroundWindow();
      EnumWindows((hwnd, unused) => {
        if (File.Exists(cancelPath)) return false;
        if (!IsWindowVisible(hwnd)) return true;
        string title = TextLine(Title(hwnd), 120);
        if (title.Length == 0) return true;
        windows.Add(hwnd.ToInt64().ToString() + "  " + title + (hwnd == active ? " (active)" : ""));
        return windows.Count < 50;
      }, IntPtr.Zero);
      CheckCancel(cancelPath);
      return new { detail=windows.Count==0 ? "No visible windows found." : "Visible windows (id and title):\n" + String.Join("\n", windows) };
    }
    static void TryFocusWindow(IntPtr hwnd, string cancelPath) {
      if (GetForegroundWindow() != hwnd && !SetForegroundWindow(hwnd)) {
        MSG message;
        PeekMessage(out message, IntPtr.Zero, 0, 0, 0);
        uint unusedPid;
        uint foregroundThread = GetWindowThreadProcessId(GetForegroundWindow(), out unusedPid);
        uint currentThread = GetCurrentThreadId();
        bool attached = foregroundThread != 0 && foregroundThread != currentThread && AttachThreadInput(currentThread, foregroundThread, true);
        try { CheckCancel(cancelPath); SetForegroundWindow(hwnd); }
        finally { if (attached) AttachThreadInput(currentThread, foregroundThread, false); }
      }
      Thread.Sleep(100);
      CheckCancel(cancelPath);
    }
    static void EnsureTargetForeground(Target expected, string cancelPath) {
      if (expected == null || String.IsNullOrEmpty(expected.windowId)) return;
      IntPtr hwnd = Handle(expected.windowId);
      if (GetForegroundWindow() == hwnd) return;
      if (!IsWindow(hwnd) || !IsWindowVisible(hwnd) || IsIconic(hwnd) || GetAncestor(hwnd, 2) != hwnd) return;
      CheckTarget(expected, WindowTarget(hwnd));
      TryFocusWindow(hwnd, cancelPath);
    }
    static object Focus(string id, string cancelPath) {
      IntPtr hwnd = Handle(id);
      if (!IsWindow(hwnd) || !IsWindowVisible(hwnd) || GetAncestor(hwnd, 2) != hwnd) throw new InvalidOperationException("Window is no longer available.");
      CheckCancel(cancelPath);
      if (IsIconic(hwnd)) ShowWindowAsync(hwnd, 9);
      TryFocusWindow(hwnd, cancelPath);
      if (GetForegroundWindow() != hwnd) throw new InvalidOperationException("Windows refused to focus the requested window.");
      return new { detail="Focused window " + id + ": " + TextLine(Title(hwnd), 256) + ". Capture a desktop snapshot before input." };
    }
    static object Launch(string app, string cancelPath) {
      string executable = app;
      if (!Path.IsPathRooted(app)) {
        string name = app.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? app : app + ".exe";
        string root = name.Equals("explorer.exe", StringComparison.OrdinalIgnoreCase) ? Environment.GetFolderPath(Environment.SpecialFolder.Windows) : Environment.SystemDirectory;
        executable = Path.Combine(root, name);
        if (!File.Exists(executable) && name.Equals("mspaint.exe", StringComparison.OrdinalIgnoreCase)) {
          executable = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Microsoft", "WindowsApps", name);
        }
      }
      if (!File.Exists(executable)) throw new InvalidOperationException("Application executable was not found.");
      CheckCancel(cancelPath);
      using (Process appProcess = Process.Start(new ProcessStartInfo {
        FileName=executable, WorkingDirectory=Path.GetDirectoryName(executable), UseShellExecute=true
      })) {}
      return new { detail="Started application. List windows or capture a desktop snapshot to inspect the result." };
    }
    static bool InTarget(POINT point, Target target) {
      return point.x >= target.left && point.x < target.left+target.width && point.y >= target.top && point.y < target.top+target.height &&
        GetAncestor(WindowFromPoint(point), 2) == Handle(target.windowId);
    }
    static POINT ImagePoint(int x, int y, Target target) {
      if (x < 0 || x >= target.imageWidth || y < 0 || y >= target.imageHeight) throw new InvalidOperationException("Coordinates are outside the desktop snapshot.");
      POINT point = new POINT(target.left + (int)(((2L*x+1)*target.width)/(2L*target.imageWidth)), target.top + (int)(((2L*y+1)*target.height)/(2L*target.imageHeight)));
      if (!InTarget(point, target)) throw new InvalidOperationException("The point is no longer over the active window. Capture a new desktop snapshot.");
      return point;
    }
    static INPUT Mouse(uint flags, uint data, int x, int y) {
      INPUT input = new INPUT();
      input.type=0; input.item.mouse.flags=flags; input.item.mouse.data=data; input.item.mouse.dx=x; input.item.mouse.dy=y;
      return input;
    }
    static INPUT Move(POINT point, Target target) {
      int x=(int)(((long)(point.x-target.virtualLeft)*65536 + target.virtualWidth/2)/target.virtualWidth);
      int y=(int)(((long)(point.y-target.virtualTop)*65536 + target.virtualHeight/2)/target.virtualHeight);
      return Mouse(0xE001, 0, Math.Min(65535, x), Math.Min(65535, y));
    }
    static INPUT Key(ushort vk, ushort scan, uint flags) {
      INPUT input = new INPUT();
      input.type=1; input.item.key.vk=vk; input.item.key.scan=scan; input.item.key.flags=flags;
      return input;
    }
    static ushort KeyCode(string key) {
      string value=key.Trim().ToLowerInvariant();
      if (value.Length==1 && ((value[0]>='a' && value[0]<='z') || (value[0]>='0' && value[0]<='9'))) return (ushort)Char.ToUpperInvariant(value[0]);
      int f;
      if (value.StartsWith("f") && Int32.TryParse(value.Substring(1), out f) && f>=1 && f<=24) return (ushort)(0x6F+f);
      switch (value) {
        case "backspace": return 0x08;
        case "tab": return 0x09;
        case "enter": case "return": return 0x0D;
        case "shift": return 0x10;
        case "ctrl": case "control": return 0x11;
        case "alt": return 0x12;
        case "pause": return 0x13;
        case "capslock": return 0x14;
        case "esc": case "escape": return 0x1B;
        case "space": return 0x20;
        case "pageup": return 0x21;
        case "pagedown": return 0x22;
        case "end": return 0x23;
        case "home": return 0x24;
        case "left": case "arrowleft": return 0x25;
        case "up": case "arrowup": return 0x26;
        case "right": case "arrowright": return 0x27;
        case "down": case "arrowdown": return 0x28;
        case "printscreen": return 0x2C;
        case "insert": return 0x2D;
        case "delete": return 0x2E;
        case "win": case "windows": case "meta": return 0x5B;
        default: throw new InvalidOperationException("Unsupported desktop key. Use a letter, digit, function key, or named navigation key.");
      }
    }
    static void AddKey(List<INPUT> inputs, ushort code, bool up) {
      uint flags=up ? 2u : 0u;
      if (code>=0x21 && code<=0x28 || code==0x2C || code==0x2D || code==0x2E || code==0x5B) flags|=1;
      inputs.Add(Key(code, 0, flags));
    }
    static void EnsureInputIdle() {
      foreach (int key in new int[] {1, 2, 4, 5, 6, 0x10, 0x11, 0x12, 0x5B, 0x5C}) {
        if ((GetAsyncKeyState(key)&0x8000)!=0) throw new InvalidOperationException("Release the mouse buttons and modifier keys before desktop input.");
      }
    }
    static void ReleasePartial(INPUT[] inputs, int sent) {
      List<INPUT> releases = new List<INPUT>();
      for (int i=0; i<sent; i++) {
        INPUT current=inputs[i];
        if (current.type==1) {
          KEYBDINPUT key=current.item.key;
          if ((key.flags&2)==0) releases.Add(Key(key.vk,key.scan,key.flags|2));
          else {
            int index=releases.FindLastIndex(item => item.type==1 && item.item.key.vk==key.vk && item.item.key.scan==key.scan && item.item.key.flags==(key.flags|2));
            if (index>=0) releases.RemoveAt(index);
          }
        } else {
          uint flags=current.item.mouse.flags;
          if (flags==2 || flags==8 || flags==32) releases.Add(Mouse(flags<<1,0,0,0));
          else if (flags==4 || flags==16 || flags==64) {
            int index=releases.FindLastIndex(item => item.type==0 && item.item.mouse.flags==flags);
            if (index>=0) releases.RemoveAt(index);
          }
        }
      }
      releases.Reverse();
      if (releases.Count>0) SendInput((uint)releases.Count,releases.ToArray(),Marshal.SizeOf(typeof(INPUT)));
    }
    static object Input(Request request, string cancelPath) {
      Target target=request.target;
      EnsureTargetForeground(target, cancelPath);
      CheckTarget(target);
      List<INPUT> inputs = new List<INPUT>();
      switch (request.action) {
        case "desktop_click": {
          POINT point=ImagePoint(request.x,request.y,target);
          inputs.Add(Move(point,target));
          uint down=request.button=="right" ? 8u : request.button=="middle" ? 32u : 2u;
          for (int i=0; i<request.count; i++) { inputs.Add(Mouse(down,0,0,0)); inputs.Add(Mouse(down<<1,0,0,0)); }
          break;
        }
        case "desktop_drag": {
          POINT start=ImagePoint(request.x,request.y,target), end=ImagePoint(request.toX,request.toY,target);
          inputs.Add(Move(start,target)); inputs.Add(Mouse(2,0,0,0));
          for (int i=1; i<=8; i++) inputs.Add(Move(new POINT(start.x+(end.x-start.x)*i/8,start.y+(end.y-start.y)*i/8),target));
          inputs.Add(Mouse(4,0,0,0)); break;
        }
        case "desktop_scroll": {
          POINT point;
          if (!GetCursorPos(out point) || !InTarget(point,target)) point=ImagePoint(target.imageWidth/2,target.imageHeight/2,target);
          inputs.Add(Move(point,target));
          bool horizontal=request.direction=="left" || request.direction=="right";
          int delta=(request.direction=="up" || request.direction=="right" ? 1 : -1)*120*request.amount;
          inputs.Add(Mouse(horizontal ? 0x1000u : 0x800u,unchecked((uint)delta),0,0)); break;
        }
        case "desktop_type":
          foreach (char character in request.text) { inputs.Add(Key(0,character,4)); inputs.Add(Key(0,character,6)); }
          break;
        case "desktop_key": {
          List<ushort> modifiers=new List<ushort>();
          foreach (string modifier in request.modifiers) { ushort code=KeyCode(modifier); if (!modifiers.Contains(code)) modifiers.Add(code); }
          ushort key=KeyCode(request.key);
          modifiers.Remove(key);
          foreach (ushort code in modifiers) AddKey(inputs,code,false);
          AddKey(inputs,key,false); AddKey(inputs,key,true);
          modifiers.Reverse(); foreach (ushort code in modifiers) AddKey(inputs,code,true);
          break;
        }
      }
      EnsureDesktop(); CheckTarget(target); EnsureInputIdle(); CheckCancel(cancelPath);
      INPUT[] events=inputs.ToArray();
      uint sent=SendInput((uint)events.Length,events,Marshal.SizeOf(typeof(INPUT)));
      if (sent!=events.Length) {
        ReleasePartial(events,(int)sent);
        throw new InvalidOperationException("Windows rejected some or all desktop input. The application may have higher privileges.");
      }
      return new { detail="Desktop input sent. Capture a new desktop snapshot to verify the result." };
    }
    public static string Run(string json, string cancelPath) {
      JavaScriptSerializer serializer=new JavaScriptSerializer();
      serializer.MaxJsonLength=2*1024*1024;
      Request request=serializer.Deserialize<Request>(json);
      CheckCancel(cancelPath);
      SetDpiAwareness(); EnsureDesktop();
      object result;
      switch (request.action) {
        case "desktop_snapshot": result=Snapshot(cancelPath); break;
        case "desktop_list_windows": result=ListWindows(cancelPath); break;
        case "desktop_focus": result=Focus(request.id,cancelPath); break;
        case "desktop_launch": result=Launch(request.text,cancelPath); break;
        default: result=Input(request,cancelPath); break;
      }
      return serializer.Serialize(result);
    }
  }
}
'@
  $request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
  [Console]::WriteLine([AgyDesktop.Native]::Run($request, (Join-Path $PSScriptRoot 'cancel')))
} catch {
  [Console]::Error.WriteLine($_.Exception.GetBaseException().Message)
  exit 1
}`;
