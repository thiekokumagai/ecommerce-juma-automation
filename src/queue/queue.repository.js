const axios = require('axios');
const config = require('../config');

const KEY_HEADER = 'x-juma-key';
const RETRYABLE_STATUS = new Set([502, 503, 504]);
// Erros em que o pedido nem chegou na API: sempre seguro repetir
const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);
// Erros em que o pedido pode ter chegado: só repete em operação idempotente
const MAYBE_SENT_CODES = new Set(['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'ERR_NETWORK', 'ERR_CANCELED']);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Fila de pedidos do Juma.
 * Fala só com a API Pod & Mais (rotas /api/juma/queue, chave JUMA_QUEUE_API_KEY), sem conexão com o banco.
 * Sem chave configurada (ou inMemory: true), guarda em memória: só para testes/dev.
 */
class QueueRepository {
  constructor(options = {}) {
    const apiKey = options.apiKey !== undefined ? options.apiKey : config.queueApi.key;
    this.isInMemory = Boolean(options.inMemory) || !apiKey;
    this.memoryItems = new Map();

    this.timeoutMs = options.timeoutMs || config.queueApi.timeoutMs;
    this.retries = options.retries !== undefined ? options.retries : config.queueApi.retries;
    this.retryDelayMs = options.retryDelayMs !== undefined ? options.retryDelayMs : 1000;

    if (!this.isInMemory) {
      const baseUrl = String(options.baseUrl || config.api.baseUrl).replace(/\/+$/, '');
      this.http =
        options.httpClient ||
        axios.create({
          baseURL: `${baseUrl}/api/juma/queue`,
          timeout: this.timeoutMs,
          headers: { [KEY_HEADER]: apiKey, 'Content-Type': 'application/json' },
        });
    }
  }

  async init() {
    if (this.isInMemory) {
      console.log('[QueueRepository] JUMA_QUEUE_API_KEY não configurada. Fila em memória (testes/dev): reiniciar o app perde a fila.');
      return;
    }
    try {
      const count = await this.getWaitingCount();
      console.log(`[QueueRepository] Fila via API Pod & Mais OK (${count} pedido(s) aguardando).`);
    } catch (err) {
      // Não trava o start: o ciclo da fila tenta de novo sozinho
      console.error(`[QueueRepository] ⚠️ API da fila indisponível no início: ${err.message}`);
    }
  }

  /**
   * Chamada com tempo máximo e novas tentativas.
   * idempotent=false: só repete quando o pedido com certeza não chegou na API.
   */
  async _request(method, url, { data, params, idempotent = true } = {}) {
    let lastError;
    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      try {
        const res = await this.http.request({ method, url, data, params, timeout: this.timeoutMs });
        return res.data || {};
      } catch (err) {
        lastError = err;
        if (!this._shouldRetry(err, idempotent) || attempt === this.retries) break;
        const wait = this.retryDelayMs * 2 ** attempt;
        console.warn(`[QueueRepository] ${method.toUpperCase()} ${url} falhou (${this._describe(err)}). Nova tentativa em ${wait}ms...`);
        await sleep(wait);
      }
    }
    throw this._wrapError(method, url, lastError);
  }

  _shouldRetry(err, idempotent) {
    const status = err.response && err.response.status;
    if (status) return RETRYABLE_STATUS.has(status) && idempotent;
    if (NOT_SENT_CODES.has(err.code)) return true;
    if (MAYBE_SENT_CODES.has(err.code)) return idempotent;
    return false;
  }

  _describe(err) {
    if (err.response) return `HTTP ${err.response.status}`;
    return err.code || err.message;
  }

  _wrapError(method, url, err) {
    const status = err && err.response && err.response.status;
    const msg = status === 401
      ? 'API recusou a chave da fila (confira JUMA_QUEUE_API_KEY nos dois lados)'
      : `API da fila falhou em ${method.toUpperCase()} ${url}: ${this._describe(err)}`;
    const wrapped = new Error(msg);
    wrapped.cause = err;
    wrapped.status = status;
    return wrapped;
  }

  async enqueue(order, windowMinutes = 20) {
    if (!this.isInMemory) {
      // ON CONFLICT no servidor: repetir é seguro
      const res = await this._request('post', '/orders', { data: { order, windowMinutes } });
      return res.item || null;
    }
    const orderId = order.id;
    if (this.memoryItems.has(orderId)) return null;
    const now = new Date();
    const windowClosesAt = new Date(now.getTime() + windowMinutes * 60 * 1000);
    const record = {
      id: `queue-${Date.now()}-${Math.random().toString(36).substring(7)}`,
      order_id: orderId,
      order_number: order.orderNumber,
      batch_id: null,
      status: 'WAITING_WINDOW',
      enqueued_at: now,
      scheduled_for: windowClosesAt,
      window_closes_at: windowClosesAt,
      attempts: 0,
      max_attempts: 3,
      last_error: null,
      juma_delivery_id: null,
      confirmed_at: null,
      payload: order,
      created_at: now,
      updated_at: now,
    };
    this.memoryItems.set(orderId, record);
    return record;
  }

  /**
   * Fila em memória: pedido que falhou 3x antes de chegar no Juma e segue CONFIRMED volta para a fila
   * depois do intervalo, em vez de ficar travado até reiniciar o app. Na API não faz nada (null).
   */
  async requeueFailed(order, windowMinutes = 20, cooldownMs = 15 * 60 * 1000) {
    if (!this.isInMemory) return null;
    const item = this.memoryItems.get(order.id);
    if (!item || item.status !== 'FAILED') return null;
    if (Date.now() - new Date(item.updated_at).getTime() < cooldownMs) return null;
    const now = new Date();
    const windowClosesAt = new Date(now.getTime() + windowMinutes * 60 * 1000);
    Object.assign(item, {
      status: 'WAITING_WINDOW',
      batch_id: null,
      attempts: 0,
      payload: order,
      scheduled_for: windowClosesAt,
      window_closes_at: windowClosesAt,
      updated_at: now,
    });
    return item;
  }

  async findByOrderId(orderId) {
    if (!this.isInMemory) {
      const res = await this._request('get', `/orders/${encodeURIComponent(orderId)}`);
      return res.item || null;
    }
    return this.memoryItems.get(orderId) || null;
  }

  async getWaitingOrders() {
    if (!this.isInMemory) {
      const res = await this._request('get', '', { params: { status: 'WAITING_WINDOW' } });
      return res.items || [];
    }
    return Array.from(this.memoryItems.values())
      .filter((item) => item.status === 'WAITING_WINDOW')
      .sort((a, b) => new Date(a.enqueued_at) - new Date(b.enqueued_at));
  }

  async lockOrdersForProcessing(orderIds, batchId) {
    if (!this.isInMemory) {
      // Mesmo batchId devolve os mesmos pedidos no servidor: repetir é seguro
      const res = await this._request('post', '/lock', { data: { orderIds: orderIds.map(String), batchId } });
      return res.items || [];
    }
    const locked = [];
    for (const id of orderIds) {
      const item = this.memoryItems.get(id);
      if (item && (item.status === 'WAITING_WINDOW' || (item.status === 'PROCESSING' && item.batch_id === batchId))) {
        item.status = 'PROCESSING';
        item.batch_id = batchId;
        item.updated_at = new Date();
        locked.push(item);
      }
    }
    return locked;
  }

  async markAsRegistered(orderId, jumaDeliveryId = null) {
    if (!this.isInMemory) {
      const res = await this._request('post', `/orders/${encodeURIComponent(orderId)}/registered`, {
        data: { jumaDeliveryId: jumaDeliveryId == null ? null : String(jumaDeliveryId) },
      });
      return res.item || null;
    }
    const item = this.memoryItems.get(orderId);
    if (item) {
      const now = new Date();
      item.status = 'REGISTERED';
      item.juma_delivery_id = jumaDeliveryId;
      item.confirmed_at = now;
      item.updated_at = now;
    }
    return item;
  }

  async markAsFailed(orderId, errorMessage) {
    if (!this.isInMemory) {
      // Soma tentativa no servidor: não repete se o pedido pode ter chegado
      const res = await this._request('post', `/orders/${encodeURIComponent(orderId)}/failed`, {
        data: { reason: this._limit(errorMessage) },
        idempotent: false,
      });
      return res.item || null;
    }
    const item = this.memoryItems.get(orderId);
    if (item) {
      item.attempts += 1;
      item.last_error = errorMessage;
      item.status = item.attempts >= item.max_attempts ? 'FAILED' : 'WAITING_WINDOW';
      item.updated_at = new Date();
    }
    return item;
  }

  async getWaitingCount() {
    if (!this.isInMemory) {
      const res = await this._request('get', '/count');
      return Number(res.count) || 0;
    }
    return Array.from(this.memoryItems.values()).filter((item) => item.status === 'WAITING_WINDOW').length;
  }

  /** Tira da fila só quem ainda está aguardando janela. */
  async removeOrder(orderId, reason = 'Entregue ou Cancelado') {
    return this._remove(orderId, reason, false);
  }

  /** Tira da fila também quem já foi travado (PROCESSING), antes de pedir no Juma. */
  async markAsRemoved(orderId, reason = 'Status mudou antes de pedir no Juma') {
    return this._remove(orderId, reason, true);
  }

  async _remove(orderId, reason, includeProcessing) {
    if (!this.isInMemory) {
      const res = await this._request('post', `/orders/${encodeURIComponent(orderId)}/removed`, {
        data: { reason: this._limit(reason), includeProcessing },
      });
      return res.item || null;
    }
    const item = this.memoryItems.get(orderId);
    const allowed = includeProcessing ? ['WAITING_WINDOW', 'PROCESSING'] : ['WAITING_WINDOW'];
    if (item && allowed.includes(item.status)) {
      item.status = 'REMOVED';
      item.last_error = reason;
      item.updated_at = new Date();
      return item;
    }
    return null;
  }

  async markForReconciliation(orderId, reason) {
    if (!this.isInMemory) {
      const res = await this._request('post', `/orders/${encodeURIComponent(orderId)}/reconciliation`, {
        data: { reason: this._limit(reason) },
      });
      return res.item || null;
    }
    const item = this.memoryItems.get(orderId);
    if (item) {
      item.status = 'NEEDS_RECONCILIATION';
      item.last_error = reason;
      item.updated_at = new Date();
    }
    return item;
  }

  _limit(text) {
    if (text == null) return undefined;
    const str = String(text);
    return str.length > 2000 ? `${str.slice(0, 1997)}...` : str;
  }

  async close() {
    // Nada a fechar: sem conexão com o banco
  }
}

module.exports = QueueRepository;
