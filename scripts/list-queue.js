const QueueRepository = require('../src/queue/queue.repository');

// Lista a fila pela API Pod & Mais (rotas /api/juma/queue). Uso: node scripts/list-queue.js [STATUS]
async function listQueue() {
  const status = (process.argv[2] || 'WAITING_WINDOW').toUpperCase();
  const repo = new QueueRepository();
  if (repo.isInMemory) {
    console.error('JUMA_QUEUE_API_KEY não configurada no .env: não há fila remota para listar.');
    process.exit(1);
  }

  try {
    const res = await repo._request('get', '', { params: { status } });
    const rows = (res.items || []).map((r) => ({
      order_number: r.order_number,
      status: r.status,
      enqueued_at: r.enqueued_at,
      window_closes_at: r.window_closes_at,
      attempts: r.attempts,
      last_error: r.last_error,
      juma_delivery_id: r.juma_delivery_id,
    }));
    console.log(`\n--- FILA DO JUMA (${status}) ---`);
    if (rows.length === 0) console.log('Fila vazia.');
    else console.table(rows);
  } catch (err) {
    console.error('Erro ao listar fila:', err.message);
    process.exitCode = 1;
  }
}

listQueue();
