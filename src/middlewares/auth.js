const jwt = require('jsonwebtoken');
const { eq } = require('drizzle-orm');
const { db } = require('../db');
const { usuarios } = require('../db/schema');
const { getJwtSecret, JWT_ISSUER, JWT_AUDIENCE } = require('../utils/security');

const JWT_SECRET = getJwtSecret();

function parseCookieHeader(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

const extrairToken = (req) => {
  let token = null;
  const authHeader = req.headers['authorization'];

  if (authHeader && authHeader.startsWith('Bearer ')) {
    const candidate = authHeader.slice(7).trim();
    if (candidate && candidate !== 'undefined' && candidate !== 'null') {
      token = candidate;
    }
  } else if (req.cookies && req.cookies.token) {
    token = req.cookies.token;
  } else if (req.headers.cookie) {
    const cookies = parseCookieHeader(req.headers.cookie);
    if (cookies.token) token = cookies.token;
  }
  return token;
};

async function validarAccessToken(token) {
  if (!token || typeof token !== 'string') return null;

  const decoded = jwt.verify(token, JWT_SECRET, {
    algorithms: ['HS256'],
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE
  });

  // SEC-001: Bloqueia qualquer token que não seja estritamente de acesso pleno
  if (!decoded || !decoded.id || decoded.scope === '2fa_pending' || decoded.typ !== 'access') {
    return null;
  }

  // SEC-001 / SEC-013: Exige token_version obrigatório (fail-closed)
  if (typeof decoded.token_version !== 'number') {
    return null;
  }

  const user = await db.select().from(usuarios).where(eq(usuarios.id, decoded.id));
  if (user.length === 0 || user[0].ativo === 0) {
    return null;
  }

  const currentVersion = user[0].token_version || 1;
  if (decoded.token_version !== currentVersion) {
    return null;
  }

  // SEC-013: Papel e username sempre autoritativos do banco, nunca stale do JWT
  return {
    id: user[0].id,
    usuario: user[0].usuario,
    tipo: user[0].tipo,
    token_version: currentVersion
  };
}

const verificarToken = async (req, res, next) => {
  // Evita reexecução redundante no mesmo ciclo de requisição (SEC-033)
  if (req.usuarioLogado && req._tokenVerificado) {
    return next();
  }

  const token = extrairToken(req);
  if (!token) {
    return res.status(401).json({ erro: 'Sessão revogada: Token ausente na requisição.' });
  }

  try {
    const usuarioValido = await validarAccessToken(token);
    if (!usuarioValido) {
      return res.status(401).json({ erro: 'Sessão revogada, inválida ou desatualizada.' });
    }

    req.usuarioLogado = usuarioValido;
    req._tokenVerificado = true;
    next();
  } catch (error) {
    return res.status(401).json({ erro: 'Sessão forjada ou expirada.' });
  }
};

const autorizar = (perfis) => (req, res, next) => {
  if (!req.usuarioLogado || (!perfis.includes(req.usuarioLogado.tipo) && req.usuarioLogado.tipo !== 'admin')) {
    return res.status(403).json({ erro: 'Acesso negado: Perfil sem permissão para esta ação.' });
  }
  next();
};

module.exports = {
  parseCookieHeader,
  extrairToken,
  validarAccessToken,
  verificarToken,
  autorizar
};
