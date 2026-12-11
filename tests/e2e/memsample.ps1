# Samples memory of the Chrome processes of one test profile once a second, as JSON lines (tests/e2e/memory.mjs).
# Per process: type, private bytes, private working set, and GPU memory (dedicated "Local Usage", shared) by process.
param([string]$ProfileDir, [string]$Out, [int]$Ms = 1000)
$ErrorActionPreference = "SilentlyContinue"
$types = @{}
while ($true) {
  $t = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
  foreach ($p in Get-CimInstance Win32_Process -Filter "Name='chrome.exe'") {
    if (-not $types.ContainsKey($p.ProcessId) -and $p.CommandLine -like "*$ProfileDir*") {
      $ty = if ($p.CommandLine -match "--type=([\w-]+)") { $Matches[1] } else { "browser" }
      if ($ty -eq "utility" -and $p.CommandLine -match "--utility-sub-type=([\w.]+)") { $ty = $Matches[1] }
      $types[$p.ProcessId] = $ty
    }
  }
  $perf = @{}
  foreach ($q in Get-CimInstance Win32_PerfRawData_PerfProc_Process -Filter "Name like 'chrome%'") { $perf[[int]$q.IDProcess] = $q }
  $gpu = @{}
  foreach ($g in Get-CimInstance Win32_PerfRawData_GPUPerformanceCounters_GPUProcessMemory) {
    if ($g.Name -match "^pid_(\d+)_") { $id = [int]$Matches[1]; if (-not $gpu[$id]) { $gpu[$id] = @(0, 0) }; $gpu[$id][0] += [double]$g.LocalUsage; $gpu[$id][1] += [double]$g.SharedUsage }
  }
  $rows = @()
  foreach ($id in @($types.Keys)) {
    $q = $perf[[int]$id]
    if (-not $q) { continue }
    $g = $gpu[[int]$id]; if (-not $g) { $g = @(0, 0) }
    $rows += @{ pid = $id; type = $types[$id]; priv = [math]::Round($q.PrivateBytes / 1MB, 1); privWS = [math]::Round($q.WorkingSetPrivate / 1MB, 1); ws = [math]::Round($q.WorkingSet / 1MB, 1); gpuLocal = [math]::Round($g[0] / 1MB, 1); gpuShared = [math]::Round($g[1] / 1MB, 1) }
  }
  $ad = 0; foreach ($a in Get-CimInstance Win32_PerfRawData_GPUPerformanceCounters_GPUAdapterMemory) { $ad += [double]$a.DedicatedUsage }
  Add-Content -Path $Out -Value (@{ t = $t; adapter = [math]::Round($ad / 1MB, 1); procs = $rows } | ConvertTo-Json -Compress -Depth 4)
  Start-Sleep -Milliseconds $Ms
}
