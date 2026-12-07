const { db } = require('../db');
const { modo_manutencao } = require('../db/schema');
const { extrairToken, validarAccessToken } = require('./auth');

let ultimoConfigManutencao = {
  ativo: 0,
  mensagem: 'O sistema está passando por manutenção programada para melhorias técnicas. Retornaremos em breve.',
  previsao: '',
  ips_autorizados: '127.0.0.1,::1,::ffff:127.0.0.1'
};

function normalizarIp(ip) {
  if (!ip) return '127.0.0.1';
  if (typeof ip === 'string' && ip.includes(',')) ip = ip.split(',')[0].trim();
  if (ip === '::1' || ip === '::ffff:127.0.0.1') return '127.0.0.1';
  if (typeof ip === 'string' && ip.startsWith('::ffff:')) return ip.replace('::ffff:', '');
  return ip;
}

// SEC-004: Usa estritamente req.ip (respeitando app.set('trust proxy', 'loopback')), jamais XFF cru
function obterIpCliente(req) {
  const ip = req.ip || (req.socket && req.socket.remoteAddress) || '127.0.0.1';
  return normalizarIp(ip);
}

// SEC-013: Valida assinatura, typ, ativo e token_version no banco
async function extrairUsuarioToken(req) {
  try {
    const token = extrairToken(req);
    if (!token) return null;
    return await validarAccessToken(token);
  } catch (e) {
    return null;
  }
}

async function getManutencaoConfig() {
  try {
    const config = await db.select().from(modo_manutencao).limit(1);
    if (config.length > 0) {
      ultimoConfigManutencao = config[0];
      return config[0];
    }
  } catch (e) {
    // SEC-027: Fail-closed preservando o último estado conhecido em vez de resetar para ativo=0
    console.error('[MANUTENÇÃO] Erro ao ler configuração no banco; mantendo último estado conhecido.');
    return ultimoConfigManutencao;
  }
  return ultimoConfigManutencao;
}

function isIpNaAllowlist(ipCliente, ipsAutorizadosStr) {
  const ipNorm = normalizarIp(ipCliente).toLowerCase();
  const isLoopback = ipNorm === '127.0.0.1' || ipNorm === '::1' || ipNorm === 'localhost';
  if (isLoopback) return true;

  const ipsPermitidos = (ipsAutorizadosStr || '')
    .split(',')
    .map(s => normalizarIp(s.trim()).toLowerCase())
    .filter(ip => Boolean(ip) && ip !== '0.0.0.0'); // SEC-004: bloqueia wildcard 0.0.0.0

  return ipsPermitidos.includes(ipNorm);
}

async function middlewareManutencao(req, res, next) {
  const caminho = req.path;

  if (
    caminho.startsWith('/api/status-manutencao') ||
    caminho.startsWith('/api/admin') ||
    caminho.startsWith('/api/login') ||
    caminho === '/api/alterar-minha-senha' ||
    caminho === '/api/logout' ||
    caminho.startsWith('/assets') ||
    caminho === '/ws'
  ) {
    return next();
  }

  if (!caminho.startsWith('/api/')) {
    return next();
  }

  try {
    const config = await getManutencaoConfig();

    if (config.ativo === 1) {
      const usuarioLogado = await extrairUsuarioToken(req);
      if (usuarioLogado && usuarioLogado.tipo === 'admin') {
        return next();
      }

      const ipCliente = obterIpCliente(req);
      if (isIpNaAllowlist(ipCliente, config.ips_autorizados)) {
        return next();
      }

      return res.status(503).json({
        modoManutencao: true,
        erro: 'Sistema em manutenção técnica programada.',
        mensagem: config.mensagem,
        previsao: config.previsao || ''
      });
    }
  } catch (err) {
    console.error('[MANUTENÇÃO] Erro ao checar status:', err.message);
    if (ultimoConfigManutencao.ativo === 1) {
      return res.status(503).json({
        modoManutencao: true,
        erro: 'Sistema em manutenção técnica programada.',
        mensagem: ultimoConfigManutencao.mensagem,
        previsao: ultimoConfigManutencao.previsao || ''
      });
    }
  }

  next();
}

module.exports = {
  middlewareManutencao,
  obterIpCliente,
  normalizarIp,
  isIpNaAllowlist,
  getManutencaoConfig,
  extrairUsuarioToken
};
