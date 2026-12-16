param(
  [Parameter(Mandatory=$true)]
  [ValidateSet('info','focus','shot','click','rclick','scroll','type','key','clear','resize')]
  [string]$Action,
  [string]$Out = '',
  [int]$X = 0,
  [int]$Y = 0,
  [string]$TextB64 = '',
  [string]$Key = '',
  [int]$TargetW = 1102,
  [int]$TargetH = 801,
  [int]$Notches = 3
)

# ASCII-only on purpose: Windows PowerShell 5.1 reads BOM-less scripts as ANSI.
$ErrorActionPreference = 'Stop'

Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class PcUiWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int ht, bool repaint);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int n);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, int data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT r, int size);
  public static IntPtr FindWechatMain() {
    IntPtr best = IntPtr.Zero;
    int bestArea = 0;
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      try {
        var p = System.Diagnostics.Process.GetProcessById((int)pid);
        if (p.ProcessName.IndexOf("Weixin", StringComparison.OrdinalIgnoreCase) < 0) return true;
        var cls = new StringBuilder(200); GetClassName(h, cls, 200);
        if (cls.ToString().IndexOf("QWindowIcon") < 0) return true;
        RECT r; GetWindowRect(h, out r);
        int area = (r.Right - r.Left) * (r.Bottom - r.Top);
        if (area > bestArea) { bestArea = area; best = h; }
      } catch {}
      return true;
    }, IntPtr.Zero);
    return best;
  }
  public static RECT Bounds(IntPtr h) {
    RECT r;
    int hr = DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(RECT)));
    if (hr != 0) GetWindowRect(h, out r);
    return r;
  }
  public static string Info() {
    IntPtr fg = GetForegroundWindow();
    var tit = new StringBuilder(300); GetWindowText(fg, tit, 300);
    uint pid; GetWindowThreadProcessId(fg, out pid);
    string pn = "";
    try { pn = System.Diagnostics.Process.GetProcessById((int)pid).ProcessName; } catch {}
    IntPtr main = FindWechatMain();
    RECT b = Bounds(main);
    return "{\"ok\":true,\"fgHwnd\":" + fg.ToInt64() + ",\"fgProcess\":\"" + pn.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\",\"fgTitleLen\":" + tit.Length + ",\"wechatHwnd\":" + main.ToInt64() + ",\"wechatX\":" + b.Left + ",\"wechatY\":" + b.Top + ",\"wechatW\":" + (b.Right-b.Left) + ",\"wechatH\":" + (b.Bottom-b.Top) + ",\"isWechatForeground\":" + ((fg == main && main != IntPtr.Zero) ? "true" : "false") + "}";
  }
  public static void Resize(IntPtr h, int targetW, int targetH) {
    RECT d = Bounds(h); RECT w; GetWindowRect(h, out w);
    int dw = (w.Right - w.Left) - (d.Right - d.Left);
    int dh = (w.Bottom - w.Top) - (d.Bottom - d.Top);
    MoveWindow(h, w.Left, w.Top, targetW + dw, targetH + dh, true);
  }
}
"@
[void][PcUiWin]::SetProcessDPIAware()

function Get-Main {
  $h = [PcUiWin]::FindWechatMain()
  if ($h -eq [IntPtr]::Zero) { throw 'WECHAT_WINDOW_NOT_FOUND' }
  return $h
}

try {
  if ($Action -eq 'info') {
    Write-Output ([PcUiWin]::Info())
    exit 0
  }
  if ($Action -eq 'focus') {
    $h = Get-Main
    [void][PcUiWin]::ShowWindow($h, 9)
    [void][PcUiWin]::BringWindowToTop($h)
    $f = [PcUiWin]::SetForegroundWindow($h)
    Start-Sleep -Milliseconds 500
    $fg = [PcUiWin]::GetForegroundWindow()
    $b = [PcUiWin]::Bounds($h)
    $ok = ($f -and $fg -eq $h)
    Write-Output ("{`"ok`":" + $(if ($ok) { 'true' } else { 'false' }) + ",`"hwnd`":" + $h.ToInt64() + ",`"fgHwnd`":" + $fg.ToInt64() + ",`"w`":" + ($b.Right-$b.Left) + ",`"h`":" + ($b.Bottom-$b.Top) + ",`"x`":" + $b.Left + ",`"y`":" + $b.Top + "}")
    exit 0
  }
  if ($Action -eq 'resize') {
    $win = Get-Main
    [void][PcUiWin]::ShowWindow($win, 9)
    [void][PcUiWin]::SetForegroundWindow($win)
    Start-Sleep -Milliseconds 200
    [PcUiWin]::Resize($win, $TargetW, $TargetH)
    Start-Sleep -Milliseconds 500
    $b = [PcUiWin]::Bounds($win)
    Write-Output (@{ ok = $true; x = $b.Left; y = $b.Top; w = ($b.Right-$b.Left); h = ($b.Bottom-$b.Top) } | ConvertTo-Json -Compress)
    exit 0
  }
  $h = Get-Main
  $r = [PcUiWin]::Bounds($h)
  $w = $r.Right - $r.Left
  $ht = $r.Bottom - $r.Top
  if ($Action -eq 'shot') {
    if (-not $Out) { throw 'OUT_REQUIRED' }
    Add-Type -AssemblyName System.Drawing
    $bmp = New-Object System.Drawing.Bitmap $w, $ht
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($r.Left, $r.Top, 0, 0, $bmp.Size)
    $g.Dispose()
    $bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    Write-Output ("{`"ok`":true,`"path`":`"" + $Out.Replace('\','\\') + "`",`"x`":" + $r.Left + ",`"y`":" + $r.Top + ",`"w`":" + $w + ",`"h`":" + $ht + "}")
    exit 0
  }
  if ($Action -notin @('click', 'scroll') -and [PcUiWin]::GetForegroundWindow() -ne $h) {
    Write-Output '{"ok":false,"error":"FOREGROUND_REQUIRED"}'
    exit 0
  }
  if ($Action -eq 'click') {
    # Allow clicks below the window rect: a right-click context menu may extend past the window bottom
    # (e.g. the 「引用」 item). They still must be inside the desktop screen.
    $sx = $r.Left + $X
    $sy = $r.Top + $Y
    if ($sx -lt 0 -or $sy -lt 0 -or $sx -ge [PcUiWin]::GetSystemMetrics(0) -or $sy -ge [PcUiWin]::GetSystemMetrics(1)) { throw 'CLICK_OUT_OF_SCREEN' }
    [void][PcUiWin]::SetCursorPos($sx, $sy)
    Start-Sleep -Milliseconds 80
    [PcUiWin]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 60
    [PcUiWin]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
    Write-Output ("{`"ok`":true,`"screenX`":" + $sx + ",`"screenY`":" + $sy + "}")
    exit 0
  }
  if ($Action -eq 'rclick') {
    if ($X -lt 0 -or $Y -lt 0 -or $X -ge $w -or $Y -ge $ht) { throw 'CLICK_OUT_OF_WINDOW' }
    [void][PcUiWin]::SetCursorPos($r.Left + $X, $r.Top + $Y)
    Start-Sleep -Milliseconds 80
    [PcUiWin]::mouse_event(0x0008, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 60
    [PcUiWin]::mouse_event(0x0010, 0, 0, 0, [UIntPtr]::Zero)
    Write-Output ("{`"ok`":true,`"screenX`":" + ($r.Left + $X) + ",`"screenY`":" + ($r.Top + $Y) + "}")
    exit 0
  }
  if ($Action -eq 'scroll') {
    # Positive wheel delta scrolls up (toward older messages). Move cursor into the message area first.
    if ($X -lt 0 -or $Y -lt 0 -or $X -ge $w -or $Y -ge $ht) { throw 'CLICK_OUT_OF_WINDOW' }
    [void][PcUiWin]::SetCursorPos($r.Left + $X, $r.Top + $Y)
    Start-Sleep -Milliseconds 80
    $n = [Math]::Max(-20, [Math]::Min(20, $Notches))
    if ($n -eq 0) { $n = 1 }
    $delta = if ($n -gt 0) { 120 } else { -120 }
    for ($i = 0; $i -lt [Math]::Abs($n); $i++) {
      [PcUiWin]::mouse_event(0x0800, 0, 0, $delta, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 130
    }
    Start-Sleep -Milliseconds 350
    Write-Output (@{ ok = $true; notches = $n } | ConvertTo-Json -Compress)
    exit 0
  }
  if ($Action -eq 'type') {
    $text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($TextB64))
    try { Set-Clipboard -Value $text } catch {
      Write-Output (@{ ok = $false; error = ('SET_CLIPBOARD_FAILED: ' + $_.Exception.Message) } | ConvertTo-Json -Compress)
      exit 0
    }
    Start-Sleep -Milliseconds 200
    $got = ''
    try { $got = [string](Get-Clipboard -Raw -ErrorAction Stop) } catch {
      Write-Output (@{ ok = $false; error = ('GET_CLIPBOARD_FAILED: ' + $_.Exception.Message) } | ConvertTo-Json -Compress)
      exit 0
    }
    if ($got -cne $text) {
      Write-Output (@{ ok = $false; error = ('CLIPBOARD_MISMATCH gotLen=' + $got.Length + ' wantLen=' + $text.Length) } | ConvertTo-Json -Compress)
      exit 0
    }
    [PcUiWin]::keybd_event(0x11, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 40
    [PcUiWin]::keybd_event(0x56, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 40
    [PcUiWin]::keybd_event(0x56, 0, 2, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 40
    [PcUiWin]::keybd_event(0x11, 0, 2, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 200
    Write-Output (@{ ok = $true; chars = $text.Length; clipboardOk = $true } | ConvertTo-Json -Compress)
    exit 0
  }
  if ($Action -eq 'clear') {
    # Ctrl+A then Backspace: clear a draft left in the composer (never sends anything).
    [PcUiWin]::keybd_event(0x11, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 40
    [PcUiWin]::keybd_event(0x41, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 40
    [PcUiWin]::keybd_event(0x41, 0, 2, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 40
    [PcUiWin]::keybd_event(0x11, 0, 2, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 120
    [PcUiWin]::keybd_event(0x08, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 40
    [PcUiWin]::keybd_event(0x08, 0, 2, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 200
    Write-Output '{"ok":true,"clear":true}'
    exit 0
  }
  if ($Action -eq 'key') {
    $map = @{ 'ENTER' = 0x0D; 'ESC' = 0x1B; 'TAB' = 0x09; 'BACKSPACE' = 0x08; 'DOWN' = 0x28; 'UP' = 0x26 }
    $k = $Key.ToUpperInvariant()
    if (-not $map.ContainsKey($k)) { throw ('UNKNOWN_KEY_' + $k) }
    [PcUiWin]::keybd_event([byte]$map[$k], 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 50
    [PcUiWin]::keybd_event([byte]$map[$k], 0, 2, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 200
    Write-Output ("{`"ok`":true,`"key`":`"" + $k + "`"}")
    exit 0
  }
} catch {
  $msg = $_.Exception.Message.Replace('\\', '\\\\').Replace('"', '\"')
  Write-Output ("{`"ok`":false,`"error`":`"" + $msg + "`"}")
  exit 0
}
