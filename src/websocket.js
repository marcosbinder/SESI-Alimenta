/**
 * Servidor WebSocket Nativo (/ws) — Endurecido (SEC-005)
 *
 * Controles de Segurança:
 * 1. Validação de Origin no handshake (anti-CSWSH) contra allowlist CORS/mesmo host.
 * 2. Limite de payload (16 KB), teto global de conexões (100), teto por IP (15) e rate limit por socket.
 * 3. Segregação de eventos por autenticação JWT:
 *    - Conexões anônimas (ex.: Totem Público) recebem apenas sinais mínimos de atualização
 *      (`cardapio_atualizado`, `cozinha_atualizada`, `presenca_atualizada`, `manutencao_status`) sem PII/IPs/usuários.
 *    - Eventos administrativos (`usuario_atualizado`) são entregues somente a clientes autenticados.
 *    - Removidos broadcast global de IPs (`status_clientes`) e `mensagem_teste` irrestrito.
 */
const { WebSocketServer, WebSocket } = require('ws');
const { extrairToken, validarAccessToken } = require('./middlewares/auth');
const { normalizarIp } = require('./middlewares/manutencao');

const MAX_WS_PAYLOAD = 16 * 1024; // 16 KB
const MAX_TOTAL_CONNECTIONS = 100;
const MAX_CONNECTIONS_PER_IP = 15;
const MSG_WINDOW_MS = 10000;
const MAX_MSGS_PER_WINDOW = 20;

const EVENTOS_SINAL_PUBLICO = new Set([
  'presenca_atualizada',
  'cozinha_atualizada',
  'cardapio_atualizado',
  'manutencao_status'
]);

let wssInstance = null;

function isOriginPermitida(req) {
  const origin = req.headers.origin;
  if (!origin) return false;

  const origensEnv = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(',').map(s => s.trim()).filter(Boolean)
    : ['http://localhost:5173', 'http://localhost'];

  if (origensEnv.includes(origin)) return true;

  const host = req.headers.host;
  if (host && (origin === `http://${host}` || origin === `https://${host}`)) {
    return true;
  }

  return false;
}

function obterIpHandshake(req) {
  const remote = normalizarIp(req.socket?.remoteAddress || '127.0.0.1');
  const isLoopback = remote === '127.0.0.1' || remote === '::1';
  if (isLoopback && req.headers['x-forwarded-for']) {
    return normalizarIp(req.headers['x-forwarded-for']);
  }
  return remote;
}

function setupWebSocket(server) {
  const conexoesPorIp = new Map();

  const wss = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: MAX_WS_PAYLOAD,
    verifyClient: (info, done) => {
      if (!isOriginPermitida(info.req)) {
        return done(false, 403, 'Origin não autorizada');
      }
      if (wss.clients.size >= MAX_TOTAL_CONNECTIONS) {
        return done(false, 503, 'Limite global de conexões WebSocket atingido');
      }
      const ip = obterIpHandshake(info.req);
      const atuaisIp = conexoesPorIp.get(ip) || 0;
      if (atuaisIp >= MAX_CONNECTIONS_PER_IP) {
        return done(false, 429, 'Limite de conexões WebSocket por IP atingido');
      }
      return done(true);
    }
  });
  wssInstance = wss;

  console.log('[WEBSOCKET] Servidor WebSocket endurecido inicializado na rota /ws');

  let clienteCounter = 0;

  wss.on('connection', async (ws, req) => {
    clienteCounter++;
    const ip = obterIpHandshake(req);
    ws.clienteId = clienteCounter;
    ws.clienteIp = ip;
    ws.conectadoEm = Date.now();
    ws.isAlive = true;
    ws.autenticado = false;
    ws.usuarioTipo = null;
    ws.msgWindowStart = Date.now();
    ws.msgCount = 0;

    conexoesPorIp.set(ip, (conexoesPorIp.get(ip) || 0) + 1);

    // Tenta autenticar via cookie HttpOnly ou Bearer do handshake (sem desconectar o Totem público)
    try {
      const token = extrairToken(req);
      if (token) {
        const usuario = await validarAccessToken(token);
        if (usuario) {
          ws.autenticado = true;
          ws.usuarioId = usuario.id;
          ws.usuarioTipo = usuario.tipo;
        }
      }
    } catch {}

    ws.send(JSON.stringify({
      tipo: 'boas_vindas',
      payload: {
        autenticado: ws.autenticado,
        servidorHora: new Date().toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo' })
      },
      timestamp: Date.now()
    }));

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (dadosBrutos) => {
      const agora = Date.now();
      if (agora - ws.msgWindowStart > MSG_WINDOW_MS) {
        ws.msgWindowStart = agora;
        ws.msgCount = 0;
      }
      ws.msgCount++;
      if (ws.msgCount > MAX_MSGS_PER_WINDOW) {
        ws.close(1008, 'Limite de mensagens excedido');
        return;
      }

      try {
        const parsed = JSON.parse(dadosBrutos.toString('utf8'));
        const { tipo, payload } = parsed || {};

        if (tipo === 'ping') {
          ws.send(JSON.stringify({
            tipo: 'pong',
            payload: { clientTimestamp: typeof payload?.clientTimestamp === 'number' ? payload.clientTimestamp : null },
            timestamp: Date.now()
          }));
        }
      } catch (err) {
        // Ignora frames JSON malformados sem derrubar o servidor
      }
    });

    ws.on('close', () => {
      const count = (conexoesPorIp.get(ip) || 1) - 1;
      if (count <= 0) conexoesPorIp.delete(ip);
      else conexoesPorIp.set(ip, count);
    });

    ws.on('error', () => {
      // Silencia erros individuais de socket
    });
  });

  // Heartbeat a cada 15 segundos para detectar conexões mortas
  const heartbeatInterval = setInterval(() => {
    wss.clients.forEach(ws => {
      if (ws.isAlive === false) {
        return ws.terminate();
      }
      ws.isAlive = false;
      ws.ping();
    });
  }, 15000);

  wss.on('close', () => {
    clearInterval(heartbeatInterval);
  });

  return { wss, broadcast: broadcastEvento };
}

function broadcastEvento(tipo, payload, opcoes = {}) {
  if (!wssInstance) return;
  const apenasAutenticados = Boolean(opcoes.apenasAutenticados) || !EVENTOS_SINAL_PUBLICO.has(tipo);

  const mensagemAutenticada = JSON.stringify({ tipo, payload, timestamp: Date.now() });
  const payloadPublico = tipo === 'manutencao_status'
    ? { ativo: payload?.ativo ? 1 : 0, mensagem: payload?.mensagem || '', previsao: payload?.previsao || '' }
    : { atualizado: true };
  const mensagemPublica = JSON.stringify({ tipo, payload: payloadPublico, timestamp: Date.now() });

  wssInstance.clients.forEach(client => {
    if (client.readyState !== WebSocket.OPEN) return;
    if (apenasAutenticados && !client.autenticado) return;
    try {
      client.send(client.autenticado ? mensagemAutenticada : mensagemPublica, () => {});
    } catch {}
  });
}

function getWebSocketServer() {
  return wssInstance;
}

module.exports = { setupWebSocket, getWebSocketServer, broadcastEvento, isOriginPermitida };
