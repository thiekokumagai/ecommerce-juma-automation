const EventEmitter = require('events');
const PodEMaisApiClient = require('./api/podemais-api.client');
const PodEMaisSocketClient = require('./api/podemais-socket.client');
const QueueRepository = require('./queue/queue.repository');
const QueueManager = require('./queue/queue.manager');
const RouteOptimizer = require('./routes/route-optimizer');
const { JumaService, ReconciliationNeededError } = require('./juma/juma.service');
const config = require('./config');

class AutomationOrchestrator extends EventEmitter {
  constructor(customComponents = {}) {
    super();
    this.apiClient = customComponents.apiClient || new PodEMaisApiClient();
    this.socketClient = customComponents.socketClient || new PodEMaisSocketClient();
    this.queueRepo = customComponents.queueRepo || new QueueRepository();
    this.routeOptimizer = customComponents.routeOptimizer || new RouteOptimizer();
    this.queueManager =
      customComponents.queueManager || new QueueManager(this.queueRepo, this.routeOptimizer);
    this.jumaService = customComponents.jumaService || new JumaService();

    this.pollTimer = null;
    this.isRunning = false;
    this.isPolling = false;
    this.activeBatches = 0;
    this.batchChain = Promise.resolve();
  }

  /** Ocupado = lote sendo cadastrado no Juma ou fila travando pedidos. O auto-update espera isso acabar. */
  isBusy() {
    return this.activeBatches > 0 || Boolean(this.queueManager && this.queueManager.isEvaluating);
  }

  async start() {
    this.isRunning = true;
    console.log('====================================================');
    console.log('🚀 INICIANDO ECOMMERCE JUMA AUTOMATION SERVICE');
    console.log('====================================================');

    // 1. Inicializar Repositório da Fila
    await this.queueRepo.init();

    // 2. Autenticar na API da Pod & Mais (se credenciais estiverem configuradas)
    if (config.api.email && config.api.password) {
      try {
        console.log(`[Orchestrator] Autenticando na API Pod & Mais (${config.api.email})...`);
        await this.apiClient.login();
        console.log('[Orchestrator] ✅ Autenticado com sucesso na Pod & Mais API.');
      } catch (err) {
        console.error(`[Orchestrator] ⚠️ Aviso: Não foi possível autenticar na Pod & Mais API no startup: ${err.message}`);
      }
    } else {
      console.log('[Orchestrator] ℹ️ Credenciais da Pod & Mais API não definidas no .env. Aguardando configuração.');
    }

    // 3. Ouvir lotes prontos da fila
    this.queueManager.on('batch.ready', async ({ batchId, orders }) => {
      console.log(`[Orchestrator] Recebido lote ${batchId} com ${orders.length} pedido(s) para cadastro no Juma.`);
      await this.processBatch(orders);
    });

    // 4. Iniciar Gerenciador da Fila (janela de 20 min)
    await this.queueManager.start();

    // 5. Conectar Socket.IO para eventos em tempo real
    this.socketClient.connect((order) => {
      console.log(`[Orchestrator] Pedido separado recebido via WebSocket: #${order.orderNumber || order.id}`);
      this.queueManager.addOrder(order).catch((err) => {
        console.error('[Orchestrator] Erro ao enfileirar pedido do WebSocket:', err);
      });
    });

    // 6. Iniciar Polling de contingência periódica
    this._startPolling();

    console.log('[Orchestrator] ✅ Serviço em execução e pronto para processamento.');
  }

  _startPolling() {
    const pollInterval = config.api.pollIntervalMs;
    this.pollTimer = setInterval(async () => {
      if (!this.isRunning) return;
      try {
        await this.pollConfirmedOrders();
      } catch (err) {
        console.warn(`[Orchestrator] Erro no polling de pedidos: ${err.message}`);
      }
    }, pollInterval);

    // Executa uma primeira checagem imediata
    setImmediate(() => this.pollConfirmedOrders().catch(() => {}));
  }

  async pollConfirmedOrders() {
    if (!config.api.email) return;
    // Um polling por vez: se a API demorar, o próximo não empilha em cima
    if (this.isPolling) return;
    this.isPolling = true;

    try {
      const data = await this.apiClient.getConfirmedOrders(1, 50);
      // Suporta resposta tanto no formato { data: [...] } quanto { items: [...] } ou array direto
      const confirmedOrders = data.data || data.items || data.orders || (Array.isArray(data) ? data : []);

      for (const order of confirmedOrders) {
        await this.queueManager.addOrder(order);
      }
    } finally {
      this.isPolling = false;
    }
  }

  /**
   * Antes de pedir no Juma, confere na API se o pedido ainda está CONFIRMED.
   * Já despachado/cancelado à mão: tira da fila e não pede. Se a API falhar, mantém o pedido.
   */
  async _filterStillConfirmed(orders) {
    const stillConfirmed = [];
    for (const order of orders) {
      const orderRef = `#${order.orderNumber || order.id}`;
      try {
        const details = await this.apiClient.getOrderDetails(order.id);
        const current = details && (details.status || (details.data && details.data.status));
        if (current && current !== 'CONFIRMED') {
          console.log(`[Orchestrator] Pedido ${orderRef} está ${current} na Pod & Mais. Não será pedido no Juma.`);
          try {
            await this.queueRepo.markAsRemoved(order.id, `Status ${current} antes de pedir no Juma`);
          } catch (err) {
            console.warn(`[Orchestrator] Não consegui tirar ${orderRef} da fila: ${err.message}`);
          }
          continue;
        }
      } catch (err) {
        console.warn(`[Orchestrator] Não consegui conferir o status de ${orderRef} (${err.message}). Segue para o Juma.`);
      }
      stillConfirmed.push(order);
    }
    return stillConfirmed;
  }

  /**
   * Um lote por vez. A fila pode soltar várias rotas no mesmo ciclo (rumos diferentes, cartão x pix);
   * em paralelo elas brigavam pelo mesmo navegador/sessão do Juma e uma delas não era pedida.
   */
  async processBatch(orders) {
    this.activeBatches += 1;
    const run = this.batchChain.then(() => this._processBatch(orders));
    // A fila segue mesmo se um lote falhar
    this.batchChain = run.catch(() => {});
    try {
      return await run;
    } finally {
      this.activeBatches -= 1;
    }
  }

  async _processBatch(batchOrders) {
    if (!batchOrders || batchOrders.length === 0) return;

    const canCheckStatus = Boolean(this.apiClient && typeof this.apiClient.getOrderDetails === 'function');
    const orders = canCheckStatus ? await this._filterStillConfirmed(batchOrders) : batchOrders;
    if (orders.length === 0) return;

    const orderNumbersStr = orders.map(o => `#${o.orderNumber || o.id}`).join(', ');
    console.log(`\n[Orchestrator] Despachando lote com ${orders.length} pedido(s) em rota: ${orderNumbersStr}...`);

    this.emit('batch.dispatching', { orders, orderNumbersStr });

    try {
      // 1. Cadastrar a rota completa no Juma (todas as paradas com 1 único motoboy)
      const result = typeof this.jumaService.registerRouteBatch === 'function'
        ? await this.jumaService.registerRouteBatch(orders)
        : await this.jumaService.registerOrder(orders[0]);

      // 2. Para cada pedido da rota confirmada, atualizar fila e status na API
      for (const order of orders) {
        const orderRef = `#${order.orderNumber || order.id}`;
        // Rota já criada no Juma: falha aqui não pode virar "falhou" (senão pediria de novo). Fica PROCESSING.
        try {
          await this.queueRepo.markAsRegistered(order.id, result.jumaDeliveryId);
          console.log(`[Orchestrator] ✅ Pedido ${orderRef} registrado na fila (Rota: ${result.jumaDeliveryId}).`);
        } catch (queueErr) {
          console.error(`[Orchestrator] ⚠️ Rota criada no Juma, mas falhou ao marcar ${orderRef} como registrado na fila: ${queueErr.message}`);
        }

        try {
          if (this.apiClient && !result.dryRun) {
            await this.apiClient.updateOrderStatus(order.id, 'DISPATCHED');
            console.log(`[Orchestrator] 🚀 Status do pedido ${orderRef} atualizado para 'DISPATCHED' na Pod & Mais.`);
          } else if (result.dryRun) {
            console.log(`[Orchestrator] [DRY RUN] Status de ${orderRef} mantido.`);
          }
        } catch (apiErr) {
          console.error(`[Orchestrator] ⚠️ Rota criada no Juma, mas falhou ao atualizar status de ${orderRef} na Pod & Mais: ${apiErr.message}`);
        }
      }

      const dispatchPayload = {
        orders,
        orderNumbersStr,
        jumaDeliveryId: result.jumaDeliveryId,
        dryRun: result.dryRun,
        result,
      };

      this.emit('batch.dispatched', dispatchPayload);
      this.queueManager.emit('batch.dispatched', dispatchPayload);
    } catch (err) {
      console.error(`[Orchestrator] ❌ Falha ao processar rota de pedidos (${orderNumbersStr}): ${err.message}`);
      for (const order of orders) {
        try {
          if (err instanceof ReconciliationNeededError) {
            await this.queueRepo.markForReconciliation(order.id, err.message);
          } else {
            await this.queueRepo.markAsFailed(order.id, err.message);
          }
        } catch (queueErr) {
          // Fica PROCESSING: não é pedido de novo sozinho
          console.error(`[Orchestrator] ⚠️ Não consegui atualizar a fila de #${order.orderNumber || order.id}: ${queueErr.message}`);
        }
      }

      const failPayload = { orders, orderNumbersStr, error: err };
      this.emit('batch.failed', failPayload);
      this.queueManager.emit('batch.failed', failPayload);
    }
  }

  async stop() {
    this.isRunning = false;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.socketClient.disconnect();
    this.queueManager.stop();
    await this.jumaService.close();
    await this.queueRepo.close();
    console.log('[Orchestrator] Serviço encerrado.');
  }
}

module.exports = AutomationOrchestrator;
