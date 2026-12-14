# Usado pelo instalador/desinstalador (installer.nsh) para fechar o app e o navegador da automação
# antes de trocar os arquivos da versão antiga.
#   -Action Find  : só procura o app.
#   -Action Close : encerra navegadores da automação e o app.
#   -DryRun       : só lista o que seria encerrado (não encerra nada).
# Sai com 2 se o app (algum .exe da pasta instalada) ainda está rodando; 0 se não está.
# Qualquer outro código = o script não rodou (o instalador usa o plano B com taskkill).
param(
  [Parameter(Mandatory = $true)][string]$InstallDir,
  [ValidateSet('Find', 'Close')][string]$Action = 'Close',
  [switch]$DryRun
)

$dir = $InstallDir.TrimEnd('\') + '\'
# Montado em partes para a linha de comando deste PowerShell não conter o texto procurado
$marker = '--juma-' + 'automation'
$pwProfile = 'playwright_chromium' + 'dev_profile'
$browserNames = '^(chrome|msedge|chromium|chrome-headless-shell)\.exe$'

function Get-AllProcesses { @(Get-CimInstance Win32_Process) }

# O processo que chamou este script (instalador/desinstalador) e seus pais nunca entram na lista:
# na atualização automática o instalador é filho do app.
function Get-Protected($all) {
  $byId = @{}
  foreach ($p in $all) { $byId[[int]$p.ProcessId] = $p }
  $ids = New-Object System.Collections.Generic.HashSet[int]
  $cur = [int]$PID
  while ($cur -and $byId.ContainsKey($cur) -and $ids.Add($cur)) { $cur = [int]$byId[$cur].ParentProcessId }
  return $ids
}

function Get-AppProcesses($all, $protected) {
  @($all | Where-Object {
      $_.Path -and $_.Path.StartsWith($dir, [StringComparison]::OrdinalIgnoreCase) -and -not $protected.Contains([int]$_.ProcessId)
    })
}

$all = Get-AllProcesses
$protected = Get-Protected $all
$app = Get-AppProcesses $all $protected

if ($Action -eq 'Close') {
  $alive = New-Object System.Collections.Generic.HashSet[int]
  foreach ($p in $all) { [void]$alive.Add([int]$p.ProcessId) }
  $appIds = New-Object System.Collections.Generic.HashSet[int]
  foreach ($p in $app) { [void]$appIds.Add([int]$p.ProcessId) }

  # Navegador da automação: filho do app, marcado, ou Playwright órfão (pai já encerrado)
  $browsers = @($all | Where-Object {
      $_.Name -match $browserNames -and -not $protected.Contains([int]$_.ProcessId) -and (
        $appIds.Contains([int]$_.ParentProcessId) -or
        ($_.CommandLine -and ($_.CommandLine.Contains($marker) -or
            ($_.CommandLine.Contains($pwProfile) -and -not $alive.Contains([int]$_.ParentProcessId)))))
    })

  foreach ($b in $browsers) {
    if ($DryRun) { Write-Output "navegador $($b.ProcessId) $($b.Name)"; continue }
    & taskkill.exe /F /T /PID $b.ProcessId 2>$null | Out-Null
  }
  foreach ($a in $app) {
    if ($DryRun) { Write-Output "app $($a.ProcessId) $($a.Name)"; continue }
    Stop-Process -Id $a.ProcessId -Force -ErrorAction SilentlyContinue
  }

  if (-not $DryRun) {
    Start-Sleep -Milliseconds 700
    $all = Get-AllProcesses
    $app = Get-AppProcesses $all $protected
  }
}

if ($app.Count -gt 0) { exit 2 } else { exit 0 }
