const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const {
  BROWSER_MARKER,
  buildKillScript,
  killMarkedBrowsers,
  settleWithin,
} = require('../src/utils/browser-cleanup');
const { createAutoUpdate } = require('../auto-update');

jest.mock('playwright', () => ({ chromium: { launch: jest.fn() } }));
const { chromium } = require('playwright');
const { JumaService } = require('../src/juma/juma.service');

const ROOT = path.join(__dirname, '..');

describe('limpeza do navegador da automação', () => {
  test('script de encerramento procura a marca sem conter o texto inteiro', () => {
    const script = buildKillScript();
    expect(script).not.toContain(BROWSER_MARKER);
    const m = script.match(/\$m = '([^']*)' \+ '([^']*)'/);
    expect(m[1] + m[2]).toBe(BROWSER_MARKER);
    expect(script).toContain('taskkill.exe /F /T /PID');
  });

  test('fora do Windows não executa nada', async () => {
    const execFileFn = jest.fn();
    await expect(killMarkedBrowsers({ platform: 'linux', execFileFn })).resolves.toBe(false);
    expect(execFileFn).not.toHaveBeenCalled();
  });

  test('no Windows chama o PowerShell escondido e nunca rejeita', async () => {
    const ok = jest.fn((cmd, args, opts, cb) => cb(null));
    await expect(killMarkedBrowsers({ platform: 'win32', execFileFn: ok })).resolves.toBe(true);
    expect(ok.mock.calls[0][0]).toBe('powershell.exe');
    expect(ok.mock.calls[0][2]).toMatchObject({ windowsHide: true });

    const fail = jest.fn((cmd, args, opts, cb) => cb(new Error('x')));
    await expect(killMarkedBrowsers({ platform: 'win32', execFileFn: fail })).resolves.toBe(false);
    const throws = jest.fn(() => { throw new Error('spawn'); });
    await expect(killMarkedBrowsers({ platform: 'win32', execFileFn: throws })).resolves.toBe(false);
  });

  test('settleWithin: true quando termina (mesmo com erro), false quando estoura', async () => {
    await expect(settleWithin(Promise.resolve(1), 50)).resolves.toBe(true);
    await expect(settleWithin(Promise.reject(new Error('x')), 50)).resolves.toBe(true);
    await expect(settleWithin(new Promise(() => {}), 10)).resolves.toBe(false);
  });
});

describe('JumaService.close', () => {
  function service(killBrowsers) {
    return new JumaService({ closeTimeoutMs: 20, killBrowsers, dryRun: true });
  }

  test('fecha normal sem matar processo', async () => {
    const kill = jest.fn(async () => true);
    const s = service(kill);
    const context = { close: jest.fn(async () => {}) };
    const browser = { close: jest.fn(async () => {}) };
    s.context = context;
    s.browser = browser;
    await s.close();
    expect(context.close).toHaveBeenCalled();
    expect(browser.close).toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    expect(s.browser).toBeNull();
    expect(s.context).toBeNull();
  });

  test('navegador travado: não fica esperando e encerra o processo à força', async () => {
    const kill = jest.fn(async () => true);
    const s = service(kill);
    s.context = { close: () => new Promise(() => {}) };
    s.browser = { close: () => new Promise(() => {}) };
    await s.close();
    expect(kill).toHaveBeenCalledTimes(1);
    expect(s.browser).toBeNull();
  });

  test('abre o navegador com a marca da automação', async () => {
    const browser = { isConnected: () => true, newContext: jest.fn(async () => ({})) };
    chromium.launch.mockResolvedValueOnce(browser);
    const s = service(jest.fn());
    s.sessionPath = path.join(ROOT, 'nao-existe.json');
    await s.launch();
    expect(chromium.launch.mock.calls[0][0].args).toContain(BROWSER_MARKER);
  });
});

describe('atualização não fica presa no fechamento', () => {
  test('beforeInstall travado: instala depois do teto', async () => {
    const autoUpdater = new EventEmitter();
    autoUpdater.installs = [];
    autoUpdater.quitAndInstall = (...args) => autoUpdater.installs.push(args);
    const errors = [];
    createAutoUpdate({
      autoUpdater,
      app: { isPackaged: true, getVersion: () => '1.0.0' },
      beforeInstall: () => new Promise(() => {}),
      log: { log() {}, error: (m) => errors.push(m) },
      beforeInstallTimeoutMs: 10,
    });
    await autoUpdater.listeners('update-downloaded')[0]({ version: '9.9.9' });
    expect(autoUpdater.installs).toEqual([[true, true]]);
    expect(errors.join(' ')).toMatch(/demorou demais/);
  });
});

describe('main.js e instalador', () => {
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const nsh = fs.readFileSync(path.join(ROOT, 'installer.nsh'), 'utf8');

  test('instalação e saída passam pelo mesmo encerramento', () => {
    expect(main).toMatch(/beforeInstall: \(\) => shutdown\(\)/);
    expect(main).toMatch(/app\.on\('before-quit'/);
    expect(main).toMatch(/process\.chdir\(app\.getPath\('userData'\)\)/);
    expect(main).toMatch(/if \(!gotTheLock \|\| shutdownDone\) return;/);
  });

  test('instalador fecha app e navegador com o script empacotado', () => {
    expect(nsh).toMatch(/!macro customCheckAppRunning/);
    expect(nsh).toMatch(/\$\{PROJECT_DIR\}\\scripts\\juma-close\.ps1/);
    expect(fs.existsSync(path.join(ROOT, 'scripts', 'juma-close.ps1'))).toBe(true);
    // /T no app derrubaria o próprio instalador (na atualização ele é filho do app)
    expect(nsh).not.toMatch(/taskkill \/F \/T \/IM/);
  });

  test('script do instalador protege quem o chamou e usa os códigos 0/2', () => {
    const ps = fs.readFileSync(path.join(ROOT, 'scripts', 'juma-close.ps1'), 'utf8');
    expect(ps).toMatch(/Get-Protected/);
    expect(ps).toMatch(/exit 2 \} else \{ exit 0 \}/);
    expect(ps).not.toContain(BROWSER_MARKER);
  });
});
