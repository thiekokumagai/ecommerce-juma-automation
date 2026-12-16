const axios = require('axios');
const PodEMaisApiClient = require('../src/api/podemais-api.client');

/**
 * Token de acesso da API vence em 15 min. Antes, a chamada que recebia 401 e disparava a renovação
 * ficava pendurada até a renovação seguinte (~15 min): o lote do Juma esperava esse tempo para sair.
 */
function buildClient() {
  const client = new PodEMaisApiClient({ baseUrl: 'http://api.test', email: 'bot@test', password: 'x' });
  client.accessToken = 'vencido';
  client.refreshToken = 'refresh-ok';
  const calls = [];
  client.http.defaults.adapter = async (config) => {
    const auth = config.headers.Authorization;
    calls.push({ url: config.url, auth });
    if (auth !== 'Bearer novo') {
      const err = new Error('Request failed with status code 401');
      err.config = config;
      err.response = { status: 401, data: {}, headers: {}, config };
      throw err;
    }
    return { data: { id: config.url, status: 'CONFIRMED' }, status: 200, statusText: 'OK', headers: {}, config };
  };
  return { client, calls };
}

function withTimeout(promise, ms = 2000) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('pendurou')), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

describe('PodEMaisApiClient: renovação do token', () => {
  afterEach(() => jest.restoreAllMocks());

  test('a chamada que recebe 401 renova o token e é repetida na hora', async () => {
    const { client } = buildClient();
    const post = jest.spyOn(axios, 'post').mockResolvedValue({ data: { accessToken: 'novo', refreshToken: 'r2' } });

    const details = await withTimeout(client.getOrderDetails('66162'));

    expect(details.status).toBe('CONFIRMED');
    expect(post).toHaveBeenCalledTimes(1);
    expect(client.accessToken).toBe('novo');
  });

  test('várias chamadas com 401 ao mesmo tempo usam uma renovação só', async () => {
    const { client } = buildClient();
    let release;
    const post = jest.spyOn(axios, 'post').mockReturnValue(
      new Promise((resolve) => { release = () => resolve({ data: { accessToken: 'novo', refreshToken: 'r2' } }); })
    );

    const pending = Promise.all([client.getOrderDetails('a'), client.getOrderDetails('b'), client.getConfirmedOrders()]);
    await new Promise((r) => setTimeout(r, 20));
    release();

    const results = await withTimeout(pending);
    expect(results).toHaveLength(3);
    expect(post).toHaveBeenCalledTimes(1);
  });

  test('renovação falhou: a chamada falha em vez de ficar pendurada', async () => {
    const { client } = buildClient();
    jest.spyOn(axios, 'post').mockRejectedValue(new Error('refresh recusado'));
    jest.spyOn(client, 'login').mockRejectedValue(new Error('login recusado'));

    await expect(withTimeout(client.getOrderDetails('a'))).rejects.toThrow('login recusado');
    expect(client.accessToken).toBeNull();
  });

  test('401 de novo depois de renovar não entra em laço', async () => {
    const { client, calls } = buildClient();
    jest.spyOn(axios, 'post').mockResolvedValue({ data: { accessToken: 'ainda-invalido', refreshToken: 'r2' } });

    await expect(withTimeout(client.getOrderDetails('a'))).rejects.toThrow('401');
    expect(calls).toHaveLength(2);
  });
});
