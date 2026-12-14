; Fecha o app e o navegador da automação antes de remover a versão antiga.
; O padrão do electron-builder só encerra processos cujo .exe está na pasta instalada. O Chrome/Edge
; aberto pelo Playwright fica fora dela e, quando o app era encerrado à força, continuava vivo e
; prendia arquivos: a remoção da versão antiga falhava com
; "Falha ao desinstalar os arquivos do aplicativo antigo ...: 2".
; scripts\juma-close.ps1 encerra antes os navegadores filhos do app, os marcados com --juma-automation
; e os do Playwright que ficaram órfãos, e depois o app. Nunca encerra o próprio instalador (na
; atualização ele é filho do app). Usado pelo instalador e pelo desinstalador.
!macro jumaRunCloseScript ACTION
  nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\juma-close.ps1" -InstallDir "$INSTDIR" -Action ${ACTION}`
  Pop $R9
  ; 0 = app fechado; 2 = app ainda rodando; outro = script não rodou -> plano B com taskkill
  ${if} $R9 != 0
  ${andIf} $R9 != 2
    ${if} ${ACTION} == Close
      nsExec::Exec `"$CmdPath" /C taskkill /F /IM "${APP_EXECUTABLE_FILENAME}" /FI "USERNAME eq %USERNAME%"`
      Pop $R9
      Sleep 700
    ${endIf}
    nsExec::Exec `"$CmdPath" /C tasklist /FI "USERNAME eq %USERNAME%" /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${APP_EXECUTABLE_FILENAME}\""`
    Pop $R9
    ${if} $R9 == 0
      StrCpy $R9 2
    ${else}
      StrCpy $R9 0
    ${endIf}
  ${endIf}
!macroend

!macro customCheckAppRunning
  InitPluginsDir
  File "/oname=$PLUGINSDIR\juma-close.ps1" "${PROJECT_DIR}\scripts\juma-close.ps1"

  ${if} ${isUpdated}
    ; Dá tempo do app fechar sozinho (ele já fecha o navegador antes de chamar o instalador)
    Sleep 1500
  ${endIf}

  !insertmacro jumaRunCloseScript Find
  ${if} $R9 == 2
  ${andIfNot} ${isUpdated}
    MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK +2
    Quit
  ${endIf}

  DetailPrint "$(appClosing)"

  ; Até 5 rodadas; depois pergunta (no modo silencioso, desiste)
  StrCpy $R7 0
  juma_close_loop:
    IntOp $R7 $R7 + 1
    !insertmacro jumaRunCloseScript Close
    ${if} $R9 == 2
      ${if} $R7 < 5
        Sleep 1000
        Goto juma_close_loop
      ${endIf}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY juma_close_retry
      Quit
      juma_close_retry:
        StrCpy $R7 0
        Goto juma_close_loop
    ${endIf}

  ; Margem para o Windows liberar os arquivos dos processos encerrados
  Sleep 1000
!macroend

!macro customUnInstall
  ; Só limpa na desinstalação manual (nunca durante atualização automática)
  ${ifNot} ${isUpdated}
    ; Remove entradas de inicialização com o Windows criadas pelo Electron
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "electron.app.Juma Automação"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Juma Automação"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "electron.app.juma-automation"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "juma-automation"

    ; Remove o histórico de aprovação da aba Aplicativos de Inicialização do Windows
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "electron.app.Juma Automação"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "Juma Automação"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "electron.app.juma-automation"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "juma-automation"

    ; Remove atalho legado da pasta Inicializar (Startup), caso exista
    Delete "$SMSTARTUP\PodEMais-Juma-Automation.lnk"

    ; Remove cache do atualizador automático
    RMDir /r "$LOCALAPPDATA\juma-automation-updater"
  ${endIf}
!macroend
