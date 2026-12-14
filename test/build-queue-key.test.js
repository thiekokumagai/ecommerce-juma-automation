const { hasQueueKey } = require('../scripts/queue-key-check');

describe('build exige JUMA_QUEUE_API_KEY no .env', () => {
  test('com chave: ok', () => {
    expect(hasQueueKey('A=1\nJUMA_QUEUE_API_KEY=abc123\n')).toBe(true);
    expect(hasQueueKey('JUMA_QUEUE_API_KEY = "abc"\r\n')).toBe(true);
  });

  test('sem chave, vazia ou comentada: bloqueia', () => {
    expect(hasQueueKey('')).toBe(false);
    expect(hasQueueKey('JUMA_LOGIN=x\nPODEMAIS_API_URL=y')).toBe(false);
    expect(hasQueueKey('JUMA_QUEUE_API_KEY=\n')).toBe(false);
    expect(hasQueueKey('JUMA_QUEUE_API_KEY=""\n')).toBe(false);
    expect(hasQueueKey('# JUMA_QUEUE_API_KEY=abc\n')).toBe(false);
    expect(hasQueueKey('JUMA_QUEUE_API_KEY_OLD=abc\n')).toBe(false);
  });
});
