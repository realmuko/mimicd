param(
  [ValidateSet('find', 'pin', 'status')]
  [string]$Action = 'status'
)
$ErrorActionPreference = 'Stop'

Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WxWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public struct RECT { public int Left, Top, Right, Bottom; }
}
"@
[void][WxWin]::SetProcessDPIAware()

$script:rows = New-Object System.Collections.ArrayList
$cb = [WxWin+EnumProc]{
  param($h, $l)
  $pid2 = 0
  [void][WxWin]::GetWindowThreadProcessId($h, [ref]$pid2)
  $p = Get-Process -Id $pid2 -EA 0
  if ($p -and $p.ProcessName -match 'Weixin') {
    $r = New-Object WxWin+RECT
    [void][WxWin]::GetWindowRect($h, [ref]$r)
    $cls = New-Object System.Text.StringBuilder 200
    [void][WxWin]::GetClassName($h, $cls, 200)
    $tit = New-Object System.Text.StringBuilder 300
    [void][WxWin]::GetWindowText($h, $tit, 300)
    [void]$script:rows.Add([pscustomobject]@{
      handle = [int64]$h
      class  = $cls.ToString()
      title  = $tit.ToString()
      x = $r.Left; y = $r.Top; w = ($r.Right - $r.Left); h = ($r.Bottom - $r.Top)
    })
  }
  return $true
}
[void][WxWin]::EnumWindows($cb, [IntPtr]::Zero)

$qwin = $script:rows | Where-Object { $_.class -like '*QWindowIcon*' } | Sort-Object { $_.w * $_.h } -Descending
$login = $qwin | Where-Object { $_.w -ge 250 -and $_.w -le 420 -and $_.h -ge 340 -and $_.h -le 520 } | Select-Object -First 1
$main  = $qwin | Where-Object { $_.w -ge 700 } | Select-Object -First 1

switch ($Action) {
  'status' {
    $out = @{ ok = $true; processes = @(); windows = @(); login = $null; main = $null; state = 'unknown' }
    Get-Process | Where-Object { $_.ProcessName -match 'Weixin' } | ForEach-Object {
      $out.processes += @{ pid = $_.Id; title = $_.MainWindowTitle }
    }
    foreach ($r in $qwin) { $out.windows += $r }
    if ($main) { $out.state = 'logged_in'; $out.main = $main }
    elseif ($login) { $out.state = 'login_page'; $out.login = $login }
    else { $out.state = 'unknown' }
    $out | ConvertTo-Json -Depth 5 -Compress
  }
  'find' {
    if ($login) { $login | ConvertTo-Json -Compress } else { 'null' }
  }
  'pin' {
    if (-not $login) { 'NO_LOGIN_WINDOW'; exit 1 }
    $h = [IntPtr]$login.handle
    [void][WxWin]::ShowWindow($h, 9)
    [void][WxWin]::SetWindowPos($h, [IntPtr](-1), 200, 60, 0, 0, 0x0001 -bor 0x0040)
    [void][WxWin]::BringWindowToTop($h)
    [void][WxWin]::SetForegroundWindow($h)
    Start-Sleep -Milliseconds 600
    $r = New-Object WxWin+RECT
    [void][WxWin]::GetWindowRect($h, [ref]$r)
    (@{ handle = [int64]$h; x = $r.Left; y = $r.Top; w = ($r.Right - $r.Left); h = ($r.Bottom - $r.Top) } | ConvertTo-Json -Compress)
  }
}