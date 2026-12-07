<#
.SYNOPSIS
  Script defensivo de hardening do host Windows para o SESI-Alimenta (SEC-002, SEC-004, SEC-008, SEC-011).

.DESCRIPTION
  Deve ser executado como Administrador em PowerShell elevado.
  Por padrão roda em modo de diagnóstico (Dry-Run). Passe -Apply para aplicar as alterações no host.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\hardening-windows-admin.ps1
  powershell -ExecutionPolicy Bypass -File scripts\hardening-windows-admin.ps1 -Apply
#>
#Requires -RunAsAdministrator
param(
  [switch]$Apply,
  [string]$ProjectDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path,
  [string]$ServiceAccount = "NT AUTHORITY\NetworkService",
  [string]$ServiceName = "sesialimentabackend.exe"
)

$ErrorActionPreference = "Stop"

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host " Hardening Windows Host - SESI-Alimenta" -ForegroundColor Cyan
Write-Host " Diretorio: $ProjectDir"
Write-Host " Modo: $(if ($Apply) { 'APLICACAO (-Apply)' } else { 'DIAGNOSTICO (Dry-Run)' })"
Write-Host "==========================================================" -ForegroundColor Cyan

# 1. Windows Firewall (SEC-008 / SEC-004)
Write-Host "`n[1/5] Windows Firewall (Perfis Domain, Private, Public + Porta 3000/3001)..." -ForegroundColor Yellow
if ($Apply) {
  Set-NetFirewallProfile -Profile Domain,Private,Public -Enabled True
  if (-not (Get-NetFirewallRule -DisplayName "SESI-Alimenta Gateway TCP 3000" -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName "SESI-Alimenta Gateway TCP 3000" -Direction Inbound -Protocol TCP -LocalPort 3000 -Action Allow -Profile Domain,Private | Out-Null
  }
  if (-not (Get-NetFirewallRule -DisplayName "SESI-Alimenta Bloquear Backend 3001" -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName "SESI-Alimenta Bloquear Backend 3001" -Direction Inbound -Protocol TCP -LocalPort 3001 -Action Block -Profile Any | Out-Null
  }
  Write-Host "  [OK] Firewall ativado, TCP 3000 liberada na intranet e TCP 3001 bloqueada externamente." -ForegroundColor Green
} else {
  Get-NetFirewallProfile | Select-Object Name, Enabled | Format-Table -AutoSize
}

# 2. Windows Defender Real-Time Protection (SEC-008)
Write-Host "`n[2/5] Windows Defender Real-Time Protection..." -ForegroundColor Yellow
if ($Apply) {
  Set-MpPreference -DisableRealtimeMonitoring $false
  Write-Host "  [OK] Protecao em tempo real do Windows Defender reativada." -ForegroundColor Green
} else {
  Get-MpComputerStatus | Select-Object RealTimeProtectionEnabled, AntivirusEnabled, AntivirusSignatureLastUpdated | Format-Table -AutoSize
}

# 3. NTFS ACLs em arquivos sensiveis (SEC-002 / SEC-007)
Write-Host "`n[3/5] Endurecimento de ACLs NTFS (.env, sqlite.db*, backups, src)..." -ForegroundColor Yellow
$SensitivePaths = @(
  (Join-Path $ProjectDir ".env"),
  (Join-Path $ProjectDir "sqlite.db"),
  (Join-Path $ProjectDir "sqlite.db-wal"),
  (Join-Path $ProjectDir "sqlite.db-shm"),
  (Join-Path $ProjectDir "backups"),
  (Join-Path $ProjectDir "src\daemon")
)

foreach ($p in $SensitivePaths) {
  if (Test-Path $p) {
    if ($Apply) {
      icacls $p /inheritance:r | Out-Null
      icacls $p /grant:r "Administrators:(OI)(CI)F" "SYSTEM:(OI)(CI)F" "${ServiceAccount}:(OI)(CI)M" 2>$null | Out-Null
      if (-not (Test-Path $p -PathType Container)) {
        icacls $p /grant:r "Administrators:F" "SYSTEM:F" "${ServiceAccount}:M" | Out-Null
      }
      Write-Host "  [OK] ACL restrita aplicada em: $p" -ForegroundColor Green
    } else {
      Write-Host "  [DRY-RUN] Revisaria ACL de: $p"
    }
  }
}

# 4. Servico Windows com menor privilegio (SEC-002 / SEC-024)
Write-Host "`n[4/5] Servico Windows ($ServiceName) - Migracao de LocalSystem para $ServiceAccount..." -ForegroundColor Yellow
if ($Apply) {
  sc.exe stop $ServiceName | Out-Null
  Start-Sleep -Seconds 2
  sc.exe config $ServiceName obj= "$ServiceAccount" | Out-Null
  # Garante leitura/execucao da pasta do projeto para a conta de servico (somente leitura em src/site)
  icacls (Join-Path $ProjectDir "src") /grant "${ServiceAccount}:(OI)(CI)RX" | Out-Null
  icacls (Join-Path $ProjectDir "node_modules") /grant "${ServiceAccount}:(OI)(CI)RX" | Out-Null
  icacls (Join-Path $ProjectDir "site\dist") /grant "${ServiceAccount}:(OI)(CI)RX" | Out-Null
  sc.exe start $ServiceName | Out-Null
  Write-Host "  [OK] Servico reconfigurado para $ServiceAccount e reiniciado." -ForegroundColor Green
} else {
  sc.exe qc $ServiceName
}

# 5. netsh portproxy 80 -> 3000 (SEC-004 / SEC-011)
Write-Host "`n[5/5] Verificacao de netsh portproxy (porta 80 -> 3000 mascara IP real para 127.0.0.1)..." -ForegroundColor Yellow
netsh interface portproxy show all
Write-Host "  [RECOMENDACAO] Substitua o portproxy por Caddy/Nginx/IIS na porta 443 (HTTPS) preservando X-Forwarded-For," -ForegroundColor Cyan
Write-Host "  remova o portproxy com: netsh interface portproxy delete v4tov4 listenport=80 listenaddress=0.0.0.0" -ForegroundColor Cyan
Write-Host "  e defina COOKIE_SECURE=true no arquivo .env." -ForegroundColor Cyan

Write-Host "`nConcluido." -ForegroundColor Green
