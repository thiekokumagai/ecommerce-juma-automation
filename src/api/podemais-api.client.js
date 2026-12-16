const axios = require('axios');
const config = require('../config');

class PodEMaisApiClient {
  constructor(customConfig = {}) {
    let rawBaseUrl = customConfig.baseUrl || config.api.baseUrl;
    // Garante que o prefixo global /api do NestJS esteja presente
    if (!rawBaseUrl.endsWith('/api') && !rawBaseUrl.endsWith('/api/')) {
      rawBaseUrl = rawBaseUrl.replace(/\/+$/, '') + '/api';
    }
    this.baseUrl = rawBaseUrl.replace(/\/+$/, '');
    this.email = customConfig.email || config.api.email;
    this.password = customConfig.password || config.api.password;
    this.accessToken = null;
    this.refreshToken = null;
    this.refreshPromise = null;

    this.http = axios.create({
      baseURL: this.baseUrl,
      timeout: 10000,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
    });

    this._setupInterceptors();
  }

  _setupInterceptors() {
    this.http.interceptors.request.use((reqConfig) => {
      if (this.accessToken && !reqConfig.headers.Authorization) {
        reqConfig.headers.Authorization = `Bearer ${this.accessToken}`;
      }
      return reqConfig;
    });

    // Token vencido (15 min na API): renova uma vez e repete a chamada.
    // Antes, quem disparava a renovação só se inscrevia depois de os inscritos serem avisados e ficava
    // pendurado até a renovação seguinte (~15 min): lotes do Juma esperavam esse tempo para sair.
    this.http.interceptors.response.use(
      (response) => response,
      async (error) => {
        const originalRequest = error.config;
        if (
          !error.response ||
          error.response.status !== 401 ||
          !originalRequest ||
          originalRequest._retry ||
          (originalRequest.url || '').includes('/auth/')
        ) {
          return Promise.reject(error);
        }

        originalRequest._retry = true;
        try {
          const tokens = await this._refreshOnce();
          originalRequest.headers = originalRequest.headers || {};
          originalRequest.headers.Authorization = `Bearer ${tokens.accessToken}`;
          return this.http(originalRequest);
        } catch (refreshErr) {
          this.accessToken = null;
          this.refreshToken = null;
          return Promise.reject(refreshErr);
        }
      }
    );
  }

  /** Uma renovação por vez: chamadas que recebem 401 juntas esperam a mesma promessa. */
  _refreshOnce() {
    if (!this.refreshPromise) {
      this.refreshPromise = this.refreshTokens().finally(() => {
        this.refreshPromise = null;
      });
    }
    return this.refreshPromise;
  }

  async login() {
    if (!this.email || !this.password) {
      throw new Error('Credenciais da API Pod & Mais não configuradas (email e senha necessários)');
    }

    const response = await this.http.post('/auth/login', {
      email: this.email,
      password: this.password,
    });

    this.accessToken = response.data.accessToken;
    this.refreshToken = response.data.refreshToken;
    return response.data;
  }

  async refreshTokens() {
    if (!this.refreshToken) {
      return this.login();
    }

    try {
      const response = await axios.post(
        `${this.baseUrl}/auth/refresh`,
        {},
        {
          timeout: 10000,
          headers: {
            Authorization: `Bearer ${this.refreshToken}`,
            Accept: 'application/json',
          },
        }
      );

      this.accessToken = response.data.accessToken;
      this.refreshToken = response.data.refreshToken;
      return response.data;
    } catch (err) {
      // Se falhar o refresh, tenta login completo
      return this.login();
    }
  }

  async ensureAuthenticated() {
    if (!this.accessToken) {
      await this.login();
    }
  }

  async getConfirmedOrders(page = 1, limit = 50) {
    await this.ensureAuthenticated();
    const response = await this.http.get('/orders', {
      params: {
        status: 'CONFIRMED',
        page,
        limit,
      },
    });
    return response.data;
  }

  async getOrderDetails(orderId) {
    await this.ensureAuthenticated();
    const response = await this.http.get(`/orders/${orderId}`);
    return response.data;
  }

  async updateOrderStatus(orderId, status = 'DISPATCHED') {
    await this.ensureAuthenticated();
    const response = await this.http.patch(`/orders/${orderId}/status`, {
      status,
    });
    return response.data;
  }
}

module.exports = PodEMaisApiClient;
