const http = require('http');
const QueueRepository = require('../src/queue/queue.repository');
const QueueManager = require('../src/queue/queue.manager');
const AutomationOrchestrator = require('../src/orchestrator');

const KEY = 'chave-teste';

/** Servidor fake com o mesmo contrato das rotas /api/juma/queue da ecommerce-api. */
function startFakeApi({ hang = false } = {}) {
  const rows = new Map();
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, key: req.headers['x-juma-key'] });
      if (hang || server.hang) return; // nunca responde
      const send = (status, data) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      if (req.headers['x-juma-key'] !== KEY) return send(401, { message: 'Chave inválida' });
      if (server.failWith) return send(server.failWith, { message: 'erro' });

      const data = body ? JSON.parse(body) : {};
      const url = new URL(req.url, 'http://x');
      const p = url.pathname.replace('/api/juma/queue', '');
      let m;

      if (req.method === 'GET' && p === '/count') {
        return send(200, { count: [...rows.values()].filter((r) => r.status === 'WAITING_WINDOW').length });
      }
      if (req.method === 'GET' && p === '') {
        const status = url.searchParams.get('status') || 'WAITING_WINDOW';
        return send(200, { items: [...rows.values()].filter((r) => r.status === status) });
      }
      if (req.method === 'GET' && (m = p.match(/^\/orders\/([^/]+)$/))) {
        return send(200, { item: rows.get(decodeURIComponent(m[1])) || null });
      }
      if (req.method === 'POST' && p === '/orders') {
        const id = String(data.order.id);
        if (rows.has(id)) return send(200, { item: null });
        const closes = new Date(Date.now() + (data.windowMinutes || 0) * 60000).toISOString();
        const row = {
          order_id: id, order_number: data.order.orderNumber, status: 'WAITING_WINDOW', batch_id: null,
          enqueued_at: new Date().toISOString(), window_closes_at: closes, attempts: 0, max_attempts: 3,
          payload: data.order,
        };
        rows.set(id, row);
        return send(200, { item: row });
      }
      if (req.method === 'POST' && p === '/lock') {
        const items = data.orderIds.map((id) => rows.get(id)).filter(
          (r) => r && (r.status === 'WAITING_WINDOW' || (r.status === 'PROCESSING' && r.batch_id === data.batchId))
        );
        items.forEach((r) => { r.status = 'PROCESSING'; r.batch_id = data.batchId; });
        return send(200, { items });
      }
      if (req.method === 'POST' && (m = p.match(/^\/orders\/([^/]+)\/(registered|failed|removed|reconciliation)$/))) {
        const row = rows.get(decodeURIComponent(m[1]));
        if (!row) return send(200, { item: null });
        if (m[2] === 'registered') { row.status = 'REGISTERED'; row.juma_delivery_id = data.jumaDeliveryId; }
        if (m[2] === 'failed') {
          row.attempts += 1; row.last_error = data.reason;
          row.status = row.attempts >= row.max_attempts ? 'FAILED' : 'WAITING_WINDOW';
        }
        if (m[2] === 'reconciliation') row.status = 'NEEDS_RECONCILIATION';
        if (m[2] === 'removed') {
          const allowed = data.includeProcessing ? ['WAITING_WINDOW', 'PROCESSING'] : ['WAITING_WINDOW'];
          if (!allowed.includes(row.status)) return send(200, { item: null });
          row.status = 'REMOVED'; row.last_error = data.reason;
        }
        return send(200, { item: row });
      }
      return send(404, { message: 'not found' });
    });
  });
  server.rows = rows;
  server.calls = calls;
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const urlOf = (server) => `http://127.0.0.1:${server.address().port}`;
const closeServer = (server) => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); });
const silence = () => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
};

describe('Fila via API (sem banco)', () => {
  let server;
  beforeEach(async () => { silence(); server = await startFakeApi(); });
  afterEach(async () => { jest.restoreAllMocks(); await closeServer(server); });

  const repoFor = (opts = {}) =>
    new QueueRepository({ apiKey: KEY, baseUrl: urlOf(server), timeoutMs: 500, retries: 1, retryDelayMs: 10, ...opts });

  test('manda a chave no header e não abre conexão com banco', async () => {
    const repo = repoFor();
    expect(repo.isInMemory).toBe(false);
    expect(repo.pool).toBeUndefined();
    await repo.getWaitingCount();
    expect(server.calls[0]).toMatchObject({ method: 'GET', url: '/api/juma/queue/count', key: KEY });
  });

  test('chave errada é recusada com mensagem clara e sem novas tentativas', async () => {
    const repo = repoFor({ apiKey: 'errada' });
    await expect(repo.getWaitingOrders()).rejects.toThrow(/recusou a chave/);
    expect(server.calls).toHaveLength(1);
  });

  test('fila completa pelas rotas: enfileira, não duplica, trava, registra', async () => {
    const repo = repoFor();
    const order = { id: 'o1', orderNumber: 1 };
    expect(await repo.enqueue(order, 0)).toMatchObject({ order_id: 'o1', status: 'WAITING_WINDOW' });
    expect(await repo.enqueue(order, 0)).toBeNull();
    expect(await repo.findByOrderId('o1')).toMatchObject({ status: 'WAITING_WINDOW' });
    expect(await repo.getWaitingCount()).toBe(1);

    const locked = await repo.lockOrdersForProcessing(['o1'], 'b1');
    expect(locked).toHaveLength(1);
    // Retry do mesmo lote devolve o mesmo pedido; outro lote não pega
    expect(await repo.lockOrdersForProcessing(['o1'], 'b1')).toHaveLength(1);
    expect(await repo.lockOrdersForProcessing(['o1'], 'b2')).toHaveLength(0);

    expect(await repo.markAsRegistered('o1', 'J-1')).toMatchObject({ status: 'REGISTERED', juma_delivery_id: 'J-1' });
    expect(await repo.removeOrder('o1')).toBeNull();
  });

  test('falha, reconciliação e remoção de PROCESSING', async () => {
    const repo = repoFor();
    await repo.enqueue({ id: 'a' }, 0);
    await repo.enqueue({ id: 'b' }, 0);
    await repo.enqueue({ id: 'c' }, 0);
    expect(await repo.markAsFailed('a', 'erro')).toMatchObject({ status: 'WAITING_WINDOW', attempts: 1 });
    await repo.lockOrdersForProcessing(['b', 'c'], 'b1');
    expect(await repo.removeOrder('b')).toBeNull();
    expect(await repo.markAsRemoved('b', 'DISPATCHED')).toMatchObject({ status: 'REMOVED' });
    expect(await repo.markForReconciliation('c', 'ver')).toMatchObject({ status: 'NEEDS_RECONCILIATION' });
  });

  test('ciclo QueueManager pelas rotas despacha o lote', async () => {
    const repo = repoFor();
    const manager = new QueueManager(repo, null, { windowMinutes: 0, maxOrdersPerRoute: 4 });
    const ready = jest.fn();
    manager.on('batch.ready', ready);
    await repo.enqueue({ id: 'o1', orderNumber: 1 }, 0); // janela já fechada
    expect(await manager.addOrder({ id: 'o1', orderNumber: 1 })).toMatchObject({ status: 'WAITING_WINDOW' }); // não duplica
    expect(await manager.runEvaluation()).toBe(true);
    expect(ready).toHaveBeenCalledTimes(1);
    expect(server.rows.get('o1').status).toBe('PROCESSING');
  });

  test('erro 503 é repetido; markAsFailed não repete após timeout', async () => {
    const repo = repoFor({ retries: 2 });
    server.failWith = 503;
    await expect(repo.getWaitingCount()).rejects.toThrow(/HTTP 503/);
    expect(server.calls).toHaveLength(3);

    server.failWith = null;
    server.hang = true;
    server.calls.length = 0;
    await expect(repo.markAsFailed('x', 'erro')).rejects.toThrow();
    expect(server.calls).toHaveLength(1);
  });
});

describe('API fora do ar não congela o ciclo', () => {
  beforeEach(silence);
  afterEach(() => jest.restoreAllMocks());

  test('API desligada: avaliação falha rápido e o ciclo segue; volta a despachar quando a API volta', async () => {
    // Porta fechada: sobe e derruba um servidor para pegar uma porta livre
    const tmp = await startFakeApi();
    const port = tmp.address().port;
    await closeServer(tmp);

    const repo = new QueueRepository({
      apiKey: KEY, baseUrl: `http://127.0.0.1:${port}`, timeoutMs: 300, retries: 1, retryDelayMs: 10,
    });
    await expect(repo.init()).resolves.toBeUndefined(); // não derruba o start

    const manager = new QueueManager(repo, null, { windowMinutes: 0, maxOrdersPerRoute: 4, checkIntervalMs: 50 });
    const ready = jest.fn();
    manager.on('batch.ready', ready);
    await manager.start();
    await new Promise((r) => setTimeout(r, 300));
    expect(manager.isEvaluating).toBe(false);

    // API volta (aponta o mesmo cliente para um servidor no ar) e o ciclo, que seguiu rodando, despacha
    const server = await startFakeApi();
    repo.http.defaults.baseURL = `${urlOf(server)}/api/juma/queue`;
    await repo.enqueue({ id: 'o1', orderNumber: 1 }, 0);
    await new Promise((r) => setTimeout(r, 400));
    manager.stop();
    expect(ready).toHaveBeenCalledTimes(1);
    expect(server.rows.get('o1').status).toBe('PROCESSING');
    await closeServer(server);
  });

  test('API que aceita e não responde: timeout por chamada, ciclo continua', async () => {
    const server = await startFakeApi({ hang: true });
    const repo = new QueueRepository({
      apiKey: KEY, baseUrl: urlOf(server), timeoutMs: 200, retries: 1, retryDelayMs: 10,
    });
    const manager = new QueueManager(repo, null, { windowMinutes: 0, checkIntervalMs: 30, evaluationTimeoutMs: 5000 });

    const started = Date.now();
    expect(await manager.runEvaluation()).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(manager.isEvaluating).toBe(false);

    // O agendamento segue rodando depois de falhas
    const spy = jest.spyOn(manager, 'runEvaluation');
    await manager.start();
    await new Promise((r) => setTimeout(r, 1200));
    manager.stop();
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(2);
    await closeServer(server);
  });

  test('avaliação travada estoura o teto e não roda duas ao mesmo tempo', async () => {
    const repo = new QueueRepository({ inMemory: true });
    const manager = new QueueManager(repo, null, { evaluationTimeoutMs: 100 });
    let calls = 0;
    manager.evaluateQueue = () => { calls += 1; return new Promise(() => {}); };

    const first = manager.runEvaluation();
    expect(await manager.runEvaluation()).toBe(false); // segunda chamada ignorada
    expect(await first).toBe(false); // estourou o teto
    expect(manager.isEvaluating).toBe(false);
    expect(calls).toBe(1);
  });
});

describe('Orquestrador confere status antes de pedir no Juma', () => {
  beforeEach(silence);
  afterEach(() => jest.restoreAllMocks());

  const build = (statusById, { failApi = false } = {}) => {
    const repo = new QueueRepository({ inMemory: true });
    const jumaService = {
      registerRouteBatch: jest.fn().mockResolvedValue({ jumaDeliveryId: 'J1' }),
      close: jest.fn(),
    };
    const apiClient = {
      getOrderDetails: jest.fn(async (id) => {
        if (failApi) throw new Error('API fora');
        return { id, status: statusById[id] };
      }),
      updateOrderStatus: jest.fn().mockResolvedValue({}),
    };
    const orch = new AutomationOrchestrator({
      apiClient, jumaService, queueRepo: repo, socketClient: { connect() {}, disconnect() {} },
      routeOptimizer: {},
    });
    return { orch, repo, jumaService, apiClient };
  };

  const lockAll = async (repo, orders) => {
    for (const o of orders) await repo.enqueue(o, 0);
    await repo.lockOrdersForProcessing(orders.map((o) => o.id), 'b1');
  };

  test('pedido já despachado/cancelado sai da fila e não vai para o Juma', async () => {
    const orders = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const { orch, repo, jumaService } = build({ a: 'CONFIRMED', b: 'DISPATCHED', c: 'CANCELLED' });
    await lockAll(repo, orders);
    await orch.processBatch(orders);
    expect(jumaService.registerRouteBatch).toHaveBeenCalledWith([{ id: 'a' }]);
    expect((await repo.findByOrderId('b')).status).toBe('REMOVED');
    expect((await repo.findByOrderId('c')).status).toBe('REMOVED');
    expect((await repo.findByOrderId('a')).status).toBe('REGISTERED');
  });

  test('todos mudaram: Juma nem é aberto', async () => {
    const orders = [{ id: 'a' }];
    const { orch, repo, jumaService } = build({ a: 'DISPATCHED' });
    await lockAll(repo, orders);
    await orch.processBatch(orders);
    expect(jumaService.registerRouteBatch).not.toHaveBeenCalled();
  });

  test('API de pedidos falhou: segue para o Juma', async () => {
    const orders = [{ id: 'a' }];
    const { orch, repo, jumaService } = build({}, { failApi: true });
    await lockAll(repo, orders);
    await orch.processBatch(orders);
    expect(jumaService.registerRouteBatch).toHaveBeenCalledTimes(1);
  });

  test('rota criada mas fila fora: não marca como falha (não pede de novo)', async () => {
    const orders = [{ id: 'a' }];
    const { orch, repo } = build({ a: 'CONFIRMED' });
    await lockAll(repo, orders);
    repo.markAsRegistered = jest.fn().mockRejectedValue(new Error('API da fila fora'));
    const failed = jest.spyOn(repo, 'markAsFailed');
    await expect(orch.processBatch(orders)).resolves.toBeUndefined();
    expect(failed).not.toHaveBeenCalled();
    expect((await repo.findByOrderId('a')).status).toBe('PROCESSING');
  });
});

describe('Lotes em sequência e retomada de FAILED', () => {
  beforeEach(silence);
  afterEach(() => jest.restoreAllMocks());

  test('duas rotas no mesmo ciclo: Juma recebe uma de cada vez', async () => {
    const repo = new QueueRepository({ inMemory: true });
    let running = 0;
    let maxRunning = 0;
    const jumaService = {
      registerRouteBatch: jest.fn(async () => {
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        await new Promise((r) => setTimeout(r, 20));
        running -= 1;
        return { jumaDeliveryId: 'J' };
      }),
      close: jest.fn(),
    };
    const orch = new AutomationOrchestrator({
      apiClient: { updateOrderStatus: jest.fn().mockResolvedValue({}) },
      jumaService, queueRepo: repo, socketClient: { connect() {}, disconnect() {} }, routeOptimizer: {},
    });
    await Promise.all([orch.processBatch([{ id: 'a' }]), orch.processBatch([{ id: 'b' }])]);
    expect(jumaService.registerRouteBatch).toHaveBeenCalledTimes(2);
    expect(maxRunning).toBe(1);
    expect(orch.activeBatches).toBe(0);
  });

  test('lote que falha não trava o próximo', async () => {
    const repo = new QueueRepository({ inMemory: true });
    const jumaService = {
      registerRouteBatch: jest.fn()
        .mockRejectedValueOnce(new Error('Juma caiu'))
        .mockResolvedValueOnce({ jumaDeliveryId: 'J2' }),
      close: jest.fn(),
    };
    const orch = new AutomationOrchestrator({
      apiClient: { updateOrderStatus: jest.fn().mockResolvedValue({}) },
      jumaService, queueRepo: repo, socketClient: { connect() {}, disconnect() {} }, routeOptimizer: {},
    });
    await repo.enqueue({ id: 'b' }, 0);
    await Promise.all([orch.processBatch([{ id: 'a' }]), orch.processBatch([{ id: 'b' }])]);
    expect((await repo.findByOrderId('b')).status).toBe('REGISTERED');
  });

  test('FAILED em memória volta para a fila depois do intervalo se ainda vier CONFIRMED', async () => {
    const repo = new QueueRepository({ inMemory: true });
    const manager = new QueueManager(repo, null, { windowMinutes: 0, failedRetryCooldownMs: 1000 });
    await manager.addOrder({ id: 'x', orderNumber: 9 });
    for (let i = 0; i < 3; i += 1) await repo.markAsFailed('x', 'erro');
    expect((await repo.findByOrderId('x')).status).toBe('FAILED');

    await manager.addOrder({ id: 'x', orderNumber: 9 }); // cedo demais
    expect((await repo.findByOrderId('x')).status).toBe('FAILED');

    (await repo.findByOrderId('x')).updated_at = new Date(Date.now() - 2000);
    await manager.addOrder({ id: 'x', orderNumber: 9 });
    const item = await repo.findByOrderId('x');
    expect(item.status).toBe('WAITING_WINDOW');
    expect(item.attempts).toBe(0);
  });

  test('REGISTERED nunca volta para a fila', async () => {
    const repo = new QueueRepository({ inMemory: true });
    const manager = new QueueManager(repo, null, { windowMinutes: 0, failedRetryCooldownMs: 0 });
    await manager.addOrder({ id: 'y' });
    await repo.markAsRegistered('y', 'J');
    await manager.addOrder({ id: 'y' });
    expect((await repo.findByOrderId('y')).status).toBe('REGISTERED');
  });
});
