/**
 * Gateway Sentinela & Supervisor de Processos
 *
 * Funcionalidades endurecidas (SEC-004, SEC-009, SEC-024, SEC-025):
 * 1. Ponto de entrada único na rede (Porta 3000): encaminha tráfego HTTP (filtrando hop-by-hop)
 *    e faz tunneling TCP validado apenas para WebSocket em /ws para o backend (127.0.0.1:3001).
 * 2. Supervisão com backoff exponencial, respeito a --spawn/GATEWAY_SPAWN e shutdown limpo.
 * 3. Modo de Manutenção com cabeçalhos de segurança, sem wildcard 0.0.0.0 e sem vazamento de IPs.
 */
require('dotenv').config();
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const GATEWAY_PORT = parseInt(process.env.GATEWAY_PORT || process.env.PORT || '3000', 10);
const BACKEND_PORT = parseInt(process.env.BACKEND_PORT || '3001', 10);
const BACKEND_HOST = process.env.BACKEND_HOST || '127.0.0.1';
const MAX_BODY_BYTES = 200 * 1024; // 200 KB teto de segurança no Gateway (acima dos 100kb JSON do backend)

// Token interno efêmero compartilhado apenas entre Gateway e processo filho para health-check privilegiado
const GATEWAY_INTERNAL_TOKEN = process.env.GATEWAY_INTERNAL_TOKEN || crypto.randomBytes(24).toString('hex');

const origensPermitidas = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(',').map(s => s.trim()).filter(Boolean)
  : ['http://localhost:5173', 'http://localhost', `http://localhost:${GATEWAY_PORT}`, `http://127.0.0.1:${GATEWAY_PORT}`];

let backendOnline = false;
let backendProcess = null;
let lastHealthCheck = 0;
let encerrando = false;
let tentativasRespawn = 0;
let ultimoStartBackend = 0;

let configManutencao = {
  ativo: 0,
  mensagem: 'O sistema está passando por manutenção programada para melhorias técnicas. Retornaremos em breve.',
  previsao: 'Em instantes',
  ips_autorizados: '127.0.0.1,::1,::ffff:127.0.0.1'
};

const arquivoHtmlManutencao = path.join(__dirname, 'views', 'manutencao.html');
let templateHtmlManutencao = '';

try {
  templateHtmlManutencao = fs.readFileSync(arquivoHtmlManutencao, 'utf-8');
} catch (e) {
  templateHtmlManutencao = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Manutenção</title></head><body style="background:#111;color:#fff;font-family:sans-serif;text-align:center;padding:50px;"><h1>SESI Alimenta em Manutenção</h1><p>{{MENSAGEM}}</p></body></html>`;
}

const HEADERS_HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
]);

const HEADERS_SEGURANCA_GATEWAY = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-cache, no-store, must-revalidate'
};

function normalizarIp(ip) {
  if (!ip) return '127.0.0.1';
  if (typeof ip === 'string' && ip.includes(',')) ip = ip.split(',')[0].trim();
  if (ip === '::1' || ip === '::ffff:127.0.0.1') return '127.0.0.1';
  if (typeof ip === 'string' && ip.startsWith('::ffff:')) return ip.replace('::ffff:', '');
  return ip;
}

function obterIpCliente(req) {
  const socketIp = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : '127.0.0.1';
  return normalizarIp(socketIp);
}

function isIpAutorizado(ipCliente) {
  const ipNorm = normalizarIp(ipCliente).toLowerCase();
  if (ipNorm === '127.0.0.1' || ipNorm === 'localhost' || ipNorm === '::1') return true;

  const permitidos = (configManutencao.ips_autorizados || '')
    .split(',')
    .map(s => normalizarIp(s.trim()).toLowerCase())
    .filter(ip => Boolean(ip) && ip !== '0.0.0.0');

  return permitidos.includes(ipNorm);
}

function filtrarHeadersHopByHop(headersObj) {
  const clean = {};
  const connectionHeader = String(headersObj.connection || '')
    .split(',')
    .map(h => h.trim().toLowerCase())
    .filter(Boolean);
  const remover = new Set([...HEADERS_HOP_BY_HOP, ...connectionHeader]);

  for (const [k, v] of Object.entries(headersObj)) {
    const lk = k.toLowerCase();
    if (remover.has(lk)) continue;
    clean[k] = v;
  }
  return clean;
}

function origemWsPermitida(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  if (origensPermitidas.includes(origin)) return true;
  const host = req.headers.host;
  if (host && (origin === `http://${host}` || origin === `https://${host}`)) {
    return true;
  }
  return false;
}

function escaparHtml(str) {
  if (!str || typeof str !== 'string') return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderizarPaginaManutencao(res) {
  res.writeHead(503, {
    ...HEADERS_SEGURANCA_GATEWAY,
    'Content-Type': 'text/html; charset=utf-8',
    'Retry-After': '5'
  });
  const mensagemSegura = escaparHtml(configManutencao.mensagem || 'O sistema está em manutenção técnica. Retornaremos em instantes.');
  const previsaoSegura = escaparHtml(configManutencao.previsao || 'Em instantes');

  const html = templateHtmlManutencao
    .replace(/\{\{MENSAGEM\}\}/g, mensagemSegura)
    .replace(/\{\{PREVISAO\}\}/g, previsaoSegura);
  res.end(html);
}

let falhasConsecutivas = 0;

function checarSaudeBackend() {
  if (encerrando) return;
  const req = http.request({
    hostname: BACKEND_HOST,
    port: BACKEND_PORT,
    path: '/api/status-manutencao',
    method: 'GET',
    headers: {
      'x-gateway-internal': GATEWAY_INTERNAL_TOKEN
    },
    timeout: 3000
  }, (res) => {
    let body = '';
    res.on('data', chunk => {
      if (body.length < 32768) body += chunk;
    });
    res.on('end', () => {
      falhasConsecutivas = 0;
      backendOnline = true;
      lastHealthCheck = Date.now();
      try {
        const json = JSON.parse(body);
        if (json && typeof json.modoManutencao !== 'undefined') {
          configManutencao.ativo = json.modoManutencao ? 1 : 0;
          if (json.mensagem) configManutencao.mensagem = json.mensagem;
          if (typeof json.previsao === 'string') configManutencao.previsao = json.previsao;
          if (json.ips_autorizados) configManutencao.ips_autorizados = json.ips_autorizados;
        }
      } catch (e) {}
    });
  });

  req.on('error', () => {
    falhasConsecutivas++;
    if (falhasConsecutivas >= 3) {
      backendOnline = false;
    }
  });

  req.on('timeout', () => {
    req.destroy();
    falhasConsecutivas++;
    if (falhasConsecutivas >= 3) {
      backendOnline = false;
    }
  });

  req.end();
}

const healthInterval = setInterval(checarSaudeBackend, 1500);
checarSaudeBackend();

function montarEnvFilho() {
  const allowlist = [
    'PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'COMSPEC', 'ComSpec', 'WINDIR',
    'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'TZ',
    'NODE_ENV', 'JWT_SECRET', 'TWO_FACTOR_ENCRYPTION_KEY', 'DATABASE_URL',
    'CORS_ORIGINS', 'COOKIE_SECURE', 'GATEWAY_PORT'
  ];
  const envFiltrado = {};
  for (const k of allowlist) {
    if (process.env[k] !== undefined) envFiltrado[k] = process.env[k];
  }
  envFiltrado.IS_CHILD_PROCESS = 'true';
  envFiltrado.BACKEND_HOST = BACKEND_HOST;
  envFiltrado.BACKEND_PORT = String(BACKEND_PORT);
  envFiltrado.PORT = String(BACKEND_PORT);
  envFiltrado.NODE_ENV = process.env.NODE_ENV || 'production';
  envFiltrado.GATEWAY_INTERNAL_TOKEN = GATEWAY_INTERNAL_TOKEN;
  return envFiltrado;
}

function iniciarProcessoBackend() {
  if (encerrando) return;
  console.log(`[GATEWAY] Iniciando processo do Servidor Principal em ${BACKEND_HOST}:${BACKEND_PORT}...`);
  ultimoStartBackend = Date.now();

  backendProcess = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: montarEnvFilho(),
    stdio: 'inherit'
  });

  backendProcess.on('exit', (code, signal) => {
    console.log(`[GATEWAY] Servidor Principal finalizado (Code: ${code}, Signal: ${signal}).`);
    backendOnline = false;
    backendProcess = null;
    if (encerrando) return;

    // Reset de backoff se o processo permaneceu estável por >30s
    if (Date.now() - ultimoStartBackend > 30000) {
      tentativasRespawn = 0;
    }
    tentativasRespawn++;
    const atrasoMs = Math.min(30000, 1500 * Math.pow(2, Math.min(tentativasRespawn - 1, 4)));
    console.log(`[GATEWAY] Reiniciando Servidor Principal em ${atrasoMs}ms (tentativa ${tentativasRespawn})...`);
    setTimeout(() => {
      iniciarProcessoBackend();
    }, atrasoMs);
  });
}

// SEC-024: Respeita --spawn / GATEWAY_SPAWN (ou quando carregado pelo master server.js)
const deveSpawnar =
  process.argv.includes('--spawn') ||
  process.env.GATEWAY_SPAWN === 'true' ||
  require.main !== module;

if (deveSpawnar) {
  iniciarProcessoBackend();
}

const gatewayServer = http.createServer((req, res) => {
  const ipCliente = obterIpCliente(req);
  const caminho = req.url || '/';

  // Proteção contra payloads excessivos já no Gateway (SEC-009)
  const contentLength = parseInt(req.headers['content-length'] || '0', 10);
  if (!isNaN(contentLength) && contentLength > MAX_BODY_BYTES) {
    res.writeHead(413, { ...HEADERS_SEGURANCA_GATEWAY, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ erro: 'Tamanho da requisição excede o limite permitido.' }));
  }

  // Se o backend estiver offline/reiniciando, responde status sem expor ips_autorizados ou meuIp (SEC-004)
  if (!backendOnline && caminho.startsWith('/api/status-manutencao')) {
    res.writeHead(200, { ...HEADERS_SEGURANCA_GATEWAY, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      sucesso: true,
      backendOnline: false,
      modoManutencao: true,
      emManutencao: true,
      mensagem: 'Reiniciando motor do sistema... Retornaremos em instantes.',
      previsao: configManutencao.previsao || 'Em instantes',
      isIpAutorizado: isIpAutorizado(ipCliente)
    }));
  }

  if (!backendOnline) {
    const aceitaHtml = (req.headers.accept || '').includes('text/html');
    if (aceitaHtml || caminho === '/' || caminho === '/login' || caminho === '/admin' || caminho === '/professor' || caminho === '/cozinha') {
      return renderizarPaginaManutencao(res);
    }
    res.writeHead(503, { ...HEADERS_SEGURANCA_GATEWAY, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      modoManutencao: true,
      erro: 'Servidor reiniciando ou em manutenção temporária.',
      mensagem: configManutencao.mensagem,
      previsao: configManutencao.previsao
    }));
  }

  if (configManutencao.ativo === 1 && !isIpAutorizado(ipCliente)) {
    const ehRotaTi =
      caminho.startsWith('/admin') ||
      caminho.startsWith('/api/admin') ||
      caminho.startsWith('/api/login') ||
      caminho.startsWith('/api/status-manutencao') ||
      caminho.startsWith('/assets');
    if (!ehRotaTi) {
      const aceitaHtml = (req.headers.accept || '').includes('text/html');
      if (aceitaHtml || !caminho.startsWith('/api/')) {
        return renderizarPaginaManutencao(res);
      }
      res.writeHead(503, { ...HEADERS_SEGURANCA_GATEWAY, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        modoManutencao: true,
        erro: 'Sistema em manutenção técnica programada.',
        mensagem: configManutencao.mensagem,
        previsao: configManutencao.previsao
      }));
    }
  }

  // PROXY REVERSO: remove cabeçalhos hop-by-hop e sobrescreve x-forwarded-* confiáveis (SEC-009)
  const headersLimpos = filtrarHeadersHopByHop(req.headers);
  delete headersLimpos['x-gateway-internal'];
  headersLimpos['x-forwarded-for'] = ipCliente;
  headersLimpos['x-forwarded-proto'] = req.socket.encrypted ? 'https' : 'http';
  headersLimpos['x-forwarded-host'] = req.headers.host || `localhost:${GATEWAY_PORT}`;

  const proxyReq = http.request({
    hostname: BACKEND_HOST,
    port: BACKEND_PORT,
    path: req.url,
    method: req.method,
    headers: headersLimpos,
    timeout: 25000
  }, (proxyRes) => {
    const resHeaders = filtrarHeadersHopByHop(proxyRes.headers);
    res.writeHead(proxyRes.statusCode, resHeaders);
    proxyRes.pipe(res);
  });

  proxyReq.on('timeout', () => {
    proxyReq.destroy();
    if (!res.headersSent) {
      res.writeHead(504, { ...HEADERS_SEGURANCA_GATEWAY, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ erro: 'Tempo limite excedido ao comunicar com o servidor interno.' }));
    }
  });

  // SEC-009: Não derruba backendOnline globalmente por 1 erro pontual de requisição
  proxyReq.on('error', () => {
    if (!res.headersSent) {
      const aceitaHtml = (req.headers.accept || '').includes('text/html');
      if (aceitaHtml && !caminho.startsWith('/api/')) {
        return renderizarPaginaManutencao(res);
      }
      res.writeHead(502, { ...HEADERS_SEGURANCA_GATEWAY, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ erro: 'Falha temporária de comunicação com o motor interno.' }));
    }
  });

  // Guarda de tamanho em streaming caso não exista Content-Length (Transfer-Encoding: chunked)
  let bytesRecebidos = 0;
  req.on('data', (chunk) => {
    bytesRecebidos += chunk.length;
    if (bytesRecebidos > MAX_BODY_BYTES) {
      req.pause();
      proxyReq.destroy();
      if (!res.headersSent) {
        res.writeHead(413, { ...HEADERS_SEGURANCA_GATEWAY, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ erro: 'Tamanho da requisição excede o limite permitido.' }));
      }
    }
  });

  req.pipe(proxyReq);
});

gatewayServer.headersTimeout = 15000;
gatewayServer.requestTimeout = 30000;
gatewayServer.keepAliveTimeout = 10000;

// Suporte endurecido a WebSocket no Gateway (SEC-009 + SEC-005)
gatewayServer.on('upgrade', (req, clientSocket, head) => {
  const ipCliente = obterIpCliente(req);

  const ehUpgradeValido =
    req.method === 'GET' &&
    typeof req.url === 'string' &&
    (req.url === '/ws' || req.url.startsWith('/ws?')) &&
    !/[\r\n]/.test(req.url) &&
    String(req.headers.upgrade || '').toLowerCase() === 'websocket' &&
    Boolean(req.headers['sec-websocket-key']);

  if (!ehUpgradeValido) {
    clientSocket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    clientSocket.destroy();
    return;
  }

  if (!origemWsPermitida(req)) {
    clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    clientSocket.destroy();
    return;
  }

  if (!backendOnline) {
    clientSocket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    clientSocket.destroy();
    return;
  }

  if (configManutencao.ativo === 1 && !isIpAutorizado(ipCliente)) {
    clientSocket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    clientSocket.destroy();
    return;
  }

  let tunelConectado = false;
  const backendSocket = net.connect(BACKEND_PORT, BACKEND_HOST, () => {
    tunelConectado = true;
    let rawHeaders = `GET ${req.url} HTTP/1.1\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const key = req.rawHeaders[i];
      const val = req.rawHeaders[i + 1];
      const lk = key.toLowerCase();
      if (lk === 'x-forwarded-for' || lk === 'x-gateway-internal') continue;
      if (/[\r\n]/.test(key) || /[\r\n]/.test(val)) continue;
      rawHeaders += `${key}: ${val}\r\n`;
    }
    rawHeaders += `x-forwarded-for: ${ipCliente}\r\n\r\n`;

    backendSocket.write(rawHeaders);
    if (head && head.length > 0) backendSocket.write(head);

    backendSocket.pipe(clientSocket);
    clientSocket.pipe(backendSocket);
  });

  backendSocket.setTimeout(60000);
  backendSocket.on('timeout', () => {
    backendSocket.destroy();
    clientSocket.destroy();
  });

  backendSocket.on('error', () => {
    if (!tunelConectado && !clientSocket.destroyed) {
      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    }
    clientSocket.destroy();
  });

  backendSocket.on('close', () => {
    if (!clientSocket.destroyed) clientSocket.destroy();
  });

  clientSocket.on('error', () => {
    if (!backendSocket.destroyed) backendSocket.destroy();
  });

  clientSocket.on('close', () => {
    if (!backendSocket.destroyed) backendSocket.destroy();
  });
});

function encerrarComSeguranca(sinal) {
  if (encerrando) return;
  encerrando = true;
  clearInterval(healthInterval);
  console.log(`[GATEWAY] Recebido ${sinal}. Encerrando Gateway e processo filho...`);
  if (backendProcess && !backendProcess.killed) {
    try { backendProcess.kill('SIGTERM'); } catch {}
  }
  gatewayServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => encerrarComSeguranca('SIGTERM'));
process.on('SIGINT', () => encerrarComSeguranca('SIGINT'));

gatewayServer.listen(GATEWAY_PORT, '0.0.0.0', () => {
  console.log(`=======================================================`);
  console.log(`[GATEWAY SENTINELA] Ativo na porta ${GATEWAY_PORT}`);
  console.log(`[GATEWAY SENTINELA] Encaminhando tráfego para ${BACKEND_HOST}:${BACKEND_PORT}`);
  console.log(`=======================================================`);
});

module.exports = { gatewayServer };
