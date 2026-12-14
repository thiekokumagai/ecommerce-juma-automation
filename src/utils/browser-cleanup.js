const { execFile } = require('child_process');

// Marca posta na linha de comando do Chrome/Edge aberto pelo Playwright. O Chrome ignora
// a opção, mas ela permite achar e fechar só o navegador deste app (inclusive o que ficou
// órfão quando o app foi encerrado à força) sem tocar no Chrome do usuário.
const BROWSER_MARKER = '--juma-automation';

// O texto da marca é montado em partes para o próprio PowerShell não se encontrar na busca.
function buildKillScript(marker = BROWSER_MARKER) {
  const half = Math.ceil(marker.length / 2);
  const a = marker.slice(0, half).replace(/'/g, "''");
  const b = marker.slice(half).replace(/'/g, "''");
  return [
    `$m = '${a}' + '${b}'`,
    "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($m) } |",
    '  ForEach-Object { & taskkill.exe /F /T /PID $_.ProcessId 2>$null | Out-Null }',
  ].join('\n');
}

/** Fecha à força os navegadores marcados deste app (árvore inteira). Nunca rejeita. */
function killMarkedBrowsers({
  platform = process.platform,
  execFileFn = execFile,
  timeoutMs = 15000,
  marker = BROWSER_MARKER,
} = {}) {
  if (platform !== 'win32') return Promise.resolve(false);
  return new Promise((resolve) => {
    try {
      execFileFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', buildKillScript(marker)],
        { windowsHide: true, timeout: timeoutMs },
        (err) => resolve(!err)
      );
    } catch (err) {
      resolve(false);
    }
  });
}

/** true se a promessa terminou (com sucesso ou erro) dentro do prazo; false se estourou. */
function settleWithin(promise, ms, setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeoutFn(() => resolve(false), ms);
  });
  const settled = Promise.resolve(promise).then(() => true, () => true);
  return Promise.race([settled, timeout]).finally(() => clearTimeoutFn(timer));
}

module.exports = { BROWSER_MARKER, buildKillScript, killMarkedBrowsers, settleWithin };
