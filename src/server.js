require('dotenv').config();

// Override global para garantir que todos os logs do serviço tenham Data e Hora em Brasília
const origLog = console.log;
const origError = console.error;
console.log = function () {
  const ts = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  origLog.apply(console, [`[${ts}]`, ...arguments]);
};
console.error = function () {
  const ts = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  origError.apply(console, [`[${ts}][ERRO]`, ...arguments]);
};

const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { rateLimit } = require('express-rate-limit');
const helmet = require('helmet');
const compression = require('compression');
const { sql } = require('drizzle-orm');

const origensPermitidas = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(',').map(s => s.trim()).filter(Boolean)
  : ['http://localhost:5173', 'http://localhost', 'http://localhost:3000', 'http://127.0.0.1:3000'];

const usarHsts = process.env.COOKIE_SECURE === 'true';

const { db, initDB } = require('./db');
const { logs_sistema } = require('./db/schema');
const {
  sanitizarParaLog,
  mascararObjetoSensivel,
  getDataHojeBRT,
  getAgoraFormatadoBRT
} = require('./utils/security');
const { DIR_BACKUPS, limparBackupsAntigos, escaparCaminhoSql } = require('./utils/backup');
const {
  middlewareManutencao,
  getManutencaoConfig,
  obterIpCliente,
  isIpNaAllowlist
} = require('./middlewares/manutencao');

const rotasAdmin = require('./routes/admin');
const rotasAuth = require('./routes/auth');
const rotasDocente = require('./routes/docente');
const rotasNutricao = require('./routes/nutricao');
const rotasCoordenacao = require('./routes/coordenacao');
const rotasPublicas = require('./routes/publico');
const rotasNotificacoes = require('./routes/notificacoes');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 'loopback');

// SEC-025 / SEC-011: Helmet com CSP estrita para scripts e HSTS condicional ao HTTPS
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:'],
      connectSrc: ["'self'", 'ws:', 'wss:'],
      fontSrc: ["'self'", 'data:'],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: ["'none'"]
    }
  },
  crossOriginOpenerPolicy: false,
  originAgentCluster: false,
  hsts: usarHsts ? { maxAge: 31536000, includeSubDomains: true } : false
}));

app.use((req, res, next) => {
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  next();
});

app.use(compression());
app.use(cookieParser());

function isOrigemAutorizada(origin, hostHeader) {
  if (!origin) return true;
  if (origensPermitidas.includes(origin)) return true;
  if (hostHeader && (origin === `http://${hostHeader}` || origin === `https://${hostHeader}`)) {
    return true;
  }
  return false;
}

// SEC-026: CORS limpo (403 em vez de 500) e com suporte a x_2fa_code
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && !isOrigemAutorizada(origin, req.headers.host)) {
    return res.status(403).json({ erro: 'Origem não autorizada pela política de CORS.' });
  }
  next();
});

app.use(
  cors({
    origin: function (origin, callback) {
      callback(null, true);
    },
    allowedHeaders: ['Content-Type', 'Authorization', 'x_2fa_code', 'x-2fa-code'],
    credentials: true
  })
);

app.use(express.static(path.join(__dirname, '../site/dist'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('index.html')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    }
  }
}));

app.use(express.json({ limit: '100kb' }));

// SEC-025: Impede cache de respostas de API contendo dados operacionais/sensíveis
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  next();
});

// SEC-026: Defesa em profundidade contra CSRF em mutações (valida Origin/Referer quando presentes)
app.use('/api', (req, res, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  const origin = req.headers.origin;
  const referer = req.headers.referer;
  if (origin && !isOrigemAutorizada(origin, req.headers.host)) {
    return res.status(403).json({ erro: 'Requisição bloqueada pela política anti-CSRF (Origin inválida).' });
  }
  if (!origin && referer) {
    try {
      const refOrigin = new URL(referer).origin;
      if (!isOrigemAutorizada(refOrigin, req.headers.host)) {
        return res.status(403).json({ erro: 'Requisição bloqueada pela política anti-CSRF (Referer inválido).' });
      }
    } catch {
      return res.status(403).json({ erro: 'Requisição bloqueada: cabeçalho Referer inválido.' });
    }
  }
  next();
});

// SEC-006: Rate limiter ancorado exclusivamente em IP confiável (sem bypass via User-Agent/machine_id)
const limitadorPorMaquina = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1500,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `ip_${obterIpCliente(req)}`,
  skip: (req) => {
    if (req.method === 'OPTIONS') return true;
    const caminho = req.path || '';
    if (
      caminho === '/teste-tempo' ||
      caminho === '/favicon.ico' ||
      caminho.startsWith('/assets/') ||
      caminho.startsWith('/api/notificacoes') ||
      caminho === '/api/status-manutencao'
    ) {
      return true;
    }
    return false;
  },
  message: { erro: 'Muitas requisições originadas deste endereço. Limite temporariamente excedido. Aguarde alguns minutos.' },
  validate: { trustProxy: false }
});
app.use(limitadorPorMaquina);

app.get('/teste-tempo', (req, res) => {
  try {
    res.json({ timestamp: Date.now() });
  } catch (erro) {
    res.status(500).json({ erro: 'Falha interna' });
  }
});

let filaLogs = [];
let gravandoLogs = false;

async function descarregarFilaLogs() {
  if (filaLogs.length === 0 || gravandoLogs) return;
  gravandoLogs = true;
  const lote = [...filaLogs];
  filaLogs = [];

  try {
    for (const logItem of lote) {
      await db.insert(logs_sistema).values(logItem);
    }
  } catch (e) {
    console.error('[CRÍTICO] Falha ao descarregar lote de auditoria no banco:', sanitizarParaLog(e.message, 200));
  } finally {
    gravandoLogs = false;
  }
}

// SEC-015 / SEC-018: Auditoria passiva com mascaramento profundo (incluindo senhaAtual e PII) e registro de falhas 401/403/429
app.use((req, res, next) => {
  res.on('finish', () => {
    try {
      const isMutacaoSucesso = ['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method) && res.statusCode >= 200 && res.statusCode < 300;
      const isFalhaSeguranca = req.originalUrl.startsWith('/api/') && [401, 403, 429].includes(res.statusCode);

      if (!isMutacaoSucesso && !isFalhaSeguranca) return;

      const agora = getAgoraFormatadoBRT();
      const ipReal = obterIpCliente(req);
      const rotaSegura = sanitizarParaLog(req.originalUrl, 200);
      const usuarioSeguro = sanitizarParaLog(req.usuarioLogado ? req.usuarioLogado.usuario : 'Anonimo', 100);

      let nivel = 'INFO';
      let msg = `Operação ${req.method} concluída.`;

      if (isFalhaSeguranca) {
        nivel = 'AVISO';
        msg = `Evento de segurança HTTP ${res.statusCode} em ${req.method} ${rotaSegura}`;
      } else if (req.originalUrl.includes('/lancamento-completo')) {
        msg = 'Chamada diária e avaliações lançadas no sistema.';
      } else if (req.originalUrl.includes('/solicitacoes')) {
        msg = 'Manipulação de solicitação de almoço de contraturno.';
      } else if (req.originalUrl.includes('/calendario/salvar')) {
        msg = 'Cardápio nutricional atualizado/injetado.';
      } else if (req.originalUrl.includes('/auditoria-lixo')) {
        msg = 'Pesagem de lixo (Sobra/Resto) auditada na matriz.';
      } else if (req.originalUrl.includes('/alunos-especiais')) {
        msg = 'Ficha clínica de restrição alimentar modificada.';
      } else if (req.originalUrl.includes('/admin/usuarios')) {
        msg = 'Privilégios ou credenciais de operador modificadas.';
      }

      let payloadSeguro = 'Sem Payload';
      if (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
        const mascarado = mascararObjetoSensivel(req.body);
        payloadSeguro = sanitizarParaLog(JSON.stringify(mascarado), 400);
      }

      filaLogs.push({
        nivel,
        rota: rotaSegura,
        mensagem: sanitizarParaLog(msg, 250),
        detalhes: sanitizarParaLog(`Método: ${req.method} | Status: ${res.statusCode} | IP: ${ipReal} | Payload: ${payloadSeguro}`, 500),
        usuario: usuarioSeguro,
        criado_em: agora
      });

      if (filaLogs.length >= 20) {
        descarregarFilaLogs();
      }
    } catch (e) {}
  });
  next();
});

app.use(middlewareManutencao);

function isHealthCheckInternoGateway(req) {
  const esperado = process.env.GATEWAY_INTERNAL_TOKEN;
  const recebido = req.headers['x-gateway-internal'];
  if (!esperado || typeof recebido !== 'string') return false;
  const ip = obterIpCliente(req);
  if (ip !== '127.0.0.1' && ip !== '::1') return false;
  const bufA = Buffer.from(esperado, 'utf8');
  const bufB = Buffer.from(recebido, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

// SEC-004 / SEC-027: Nunca expõe ips_autorizados ou meuIp para clientes públicos; fail-closed em erro
app.get('/api/status-manutencao', async (req, res) => {
  try {
    const config = await getManutencaoConfig();
    const meuIp = obterIpCliente(req);
    const ipAutorizado = isIpNaAllowlist(meuIp, config.ips_autorizados);

    const resposta = {
      sucesso: true,
      backendOnline: true,
      modoManutencao: config.ativo === 1,
      emManutencao: config.ativo === 1,
      mensagem: config.mensagem,
      previsao: config.previsao || '',
      isIpAutorizado: ipAutorizado
    };

    if (isHealthCheckInternoGateway(req)) {
      resposta.ips_autorizados = config.ips_autorizados;
    }

    res.json(resposta);
  } catch (e) {
    res.status(503).json({
      sucesso: false,
      backendOnline: true,
      modoManutencao: true,
      emManutencao: true,
      isIpAutorizado: false
    });
  }
});

app.use('/api', rotasPublicas);
app.use('/api', rotasAuth);
app.use('/api', rotasDocente);
app.use('/api', rotasAdmin);
app.use('/api', rotasNutricao);
app.use('/api', rotasCoordenacao);
app.use('/api/notificacoes', rotasNotificacoes);

app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ erro: 'Endpoint não encontrado.' });
  }
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, '../site/dist/index.html'));
});

// SEC-027 / SEC-015: Trata 4xx limpo sem poluir logs CRITICO e evita vazar PII/hashes em console.error
app.use(async (erro, req, res, next) => {
  if (erro && (erro.type === 'entity.parse.failed' || (erro instanceof SyntaxError && erro.status === 400))) {
    return res.status(400).json({ erro: 'JSON malformado na requisição.' });
  }
  if (erro && (erro.type === 'entity.too.large' || erro.status === 413)) {
    return res.status(413).json({ erro: 'Tamanho da requisição excede o limite permitido (100kb).' });
  }

  const msgSegura = sanitizarParaLog(erro?.message || 'Erro Interno', 300);
  const stackCurto = sanitizarParaLog((erro?.stack || '').split('\n').slice(0, 6).join(' | '), 800);
  console.error(`[LOG INTERNO] ${new Date().toISOString()} - ${msgSegura}`);

  try {
    const agora = getAgoraFormatadoBRT();
    await db.insert(logs_sistema).values({
      nivel: 'CRITICO',
      rota: sanitizarParaLog(req.originalUrl, 200),
      mensagem: msgSegura,
      detalhes: stackCurto,
      usuario: sanitizarParaLog(req.usuarioLogado ? req.usuarioLogado.usuario : 'Sistema', 100),
      criado_em: agora
    });
  } catch (e) {
    console.error('[CRÍTICO] Falha ao gravar log no banco:', sanitizarParaLog(e.message, 200));
  }

  if (erro.code === 'SQLITE_CONSTRAINT_FOREIGNKEY' || erro.code === 'SQLITE_CONSTRAINT_UNIQUE') {
    return res.status(400).json({ erro: 'Operação recusada: Conflito de integridade nos dados.' });
  }

  res.status(500).json({ erro: 'Falha interna no servidor.' });
});

const { setupWebSocket } = require('./websocket');

function iniciarServicosEmBackground() {
  const logInterval = setInterval(descarregarFilaLogs, 2000);
  let backupEmAndamento = false;

  // SEC-024 / SEC-034 / SEC-037: Cron exclusivo no processo servidor, com lock, timezone BRT e path escapado
  cron.schedule('0 3 * * *', async () => {
    if (backupEmAndamento) return;
    backupEmAndamento = true;
    const hoje = getDataHojeBRT();
    const arquivoBackup = path.join(DIR_BACKUPS, `backup-${hoje}.db`);
    const safeBackupPath = escaparCaminhoSql(arquivoBackup);
    try {
      if (!fs.existsSync(DIR_BACKUPS)) fs.mkdirSync(DIR_BACKUPS, { recursive: true });
      if (fs.existsSync(arquivoBackup)) {
        const st = fs.lstatSync(arquivoBackup);
        if (st.isFile() && !st.isSymbolicLink()) fs.unlinkSync(arquivoBackup);
      }
      await db.run(sql.raw(`VACUUM INTO '${safeBackupPath}'`));
      console.log(`[Backup Sucesso] Snapshot diário criado com segurança em: ${arquivoBackup}`);

      const resLimpeza = await limparBackupsAntigos(30);
      if (resLimpeza.totalRemovidos > 0) {
        console.log(`[Backup Retenção] Limpeza periódica: ${resLimpeza.totalRemovidos} backup(s) antigo(s) removido(s).`);
      }
    } catch (err) {
      console.error('[Backup Erro] Falha ao processar o dump:', sanitizarParaLog(err.message, 200));
    } finally {
      backupEmAndamento = false;
    }
  }, { timezone: 'America/Sao_Paulo' });

  return { logInterval };
}

if (require.main === module) {
  if (process.env.IS_CHILD_PROCESS === 'true' || process.env.STANDALONE === 'true') {
    const port = parseInt(process.env.BACKEND_PORT || process.env.PORT || '3001', 10);
    // SEC-004: Escuta estritamente em loopback por padrão, impedindo bypass do Gateway pela LAN
    const host = process.env.BACKEND_HOST || '127.0.0.1';
    const server = http.createServer(app);
    server.headersTimeout = 15000;
    server.requestTimeout = 30000;
    server.keepAliveTimeout = 10000;

    setupWebSocket(server);
    const { logInterval } = iniciarServicosEmBackground();

    const encerrarGraciosamente = async (sinal) => {
      console.log(`[ERP SESI] Recebido ${sinal}. Descarregando logs e encerrando...`);
      clearInterval(logInterval);
      try { await descarregarFilaLogs(); } catch {}
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 5000).unref();
    };

    process.on('SIGTERM', () => encerrarGraciosamente('SIGTERM'));
    process.on('SIGINT', () => encerrarGraciosamente('SIGINT'));
    process.on('unhandledRejection', (reason) => {
      console.error('[UNHANDLED REJECTION]', sanitizarParaLog(reason?.message || String(reason), 300));
    });
    process.on('uncaughtException', (err) => {
      console.error('[UNCAUGHT EXCEPTION]', sanitizarParaLog(err?.message || String(err), 300));
      encerrarGraciosamente('uncaughtException');
    });

    initDB().then(() => {
      limparBackupsAntigos(30).catch(err => {
        console.error('[Backup Retenção] Falha na limpeza de inicialização:', sanitizarParaLog(err.message, 200));
      });

      server.listen(port, host, () => {
        console.log(`[ERP SESI] Motor Principal HTTP e WebSocket operando em ${host}:${port}`);
      });
    }).catch(err => {
      console.error('[CRÍTICO] Falha ao inicializar motor do banco:', sanitizarParaLog(err.message, 200));
      process.exit(1);
    });
  } else {
    // Processo Master: Carrega apenas o Gateway Sentinela (sem iniciar cron ou fila de logs duplicados!)
    console.log('[MASTER] Inicializando Gateway Sentinela e supervisor de processos...');
    require('./gateway');
  }
}

module.exports = { app, descarregarFilaLogs };
