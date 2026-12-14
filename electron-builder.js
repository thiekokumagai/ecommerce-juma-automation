const fs = require('fs');
const path = require('path');
const { hasQueueKey } = require('./scripts/queue-key-check');

/**
 * O .env vai dentro do instalador. Sem JUMA_QUEUE_API_KEY o app guarda a fila só na memória:
 * nada é salvo na delivery_queue e a fila some ao reiniciar. Por isso o build para aqui.
 * Para gerar mesmo assim (teste), use ALLOW_MEMORY_QUEUE=1.
 */
function assertQueueKey() {
  if (process.env.ALLOW_MEMORY_QUEUE === '1') return;
  const envPath = path.join(__dirname, '.env');
  const content = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  if (!hasQueueKey(content)) {
    throw new Error(
      'JUMA_QUEUE_API_KEY ausente ou vazia no .env. Sem ela a fila fica só na memória e não salva na delivery_queue. ' +
        'Coloque a mesma chave configurada na API (Railway) ou rode com ALLOW_MEMORY_QUEUE=1 para um build de teste.'
    );
  }
}

assertQueueKey();

const files = ['**/*', 'icon.png', 'icon.ico'];
for (const optionalFile of ['.env', 'som.mp3', 'som.wav']) {
  if (fs.existsSync(path.join(__dirname, optionalFile))) {
    files.push(optionalFile);
  }
}

module.exports = {
  appId: 'com.podemais.jumaautomation',
  productName: 'Juma Automação',
  artifactName: 'juma-automation-setup.exe',
  files,
  publish: [
    {
      provider: 'github',
      owner: 'thiekokumagai',
      repo: 'ecommerce-juma-automation',
      releaseType: 'release',
    },
  ],
  win: {
    target: 'nsis',
    icon: 'icon.ico',
    requestedExecutionLevel: 'asInvoker',
  },
  nsis: {
    oneClick: true,
    perMachine: false,
    allowToChangeInstallationDirectory: false,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: 'Juma Automação',
    installerIcon: 'icon.ico',
    uninstallerIcon: 'icon.ico',
    deleteAppDataOnUninstall: true,
    include: 'installer.nsh',
  },
};