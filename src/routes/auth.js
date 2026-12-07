/**
 * Módulo de Autenticação, Sessões e 2FA (TOTP)
 *
 * Arquitetura de Segurança:
 * 1. Login em Duas Fases com Isolamento Criptográfico (SEC-001):
 *    - `preAuthToken` é assinado com chave derivada segregada (`pre-auth`) e `typ: 'pre_auth'` (3 min),
 *      jamais aceito pelo middleware `verificarToken` das rotas autenticadas.
 *    - `device_trust` é assinado com chave derivada segregada (`device-trust`) e vinculado a `token_version`.
 * 2. Proteção em Repouso e Anti-Replay de 2FA (SEC-007):
 *    - `two_factor_secret` criptografado com AES-256-GCM; `recovery_codes` de 64 bits armazenados com HMAC-SHA256
 *      e consumidos atomicamente dentro de transação SQLite.
 * 3. Prevenção de Timing Attack e Revogação Imediata:
 *    - `DUMMY_HASH` equaliza tempo de bcrypt; `token_version` obrigatório invalida sessões no logout/reset/troca.
 */
const express = require('express');
const { eq, sql } = require('drizzle-orm');
const { z } = require('zod');
const { db } = require('../db');
const { usuarios } = require('../db/schema');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const { rateLimit } = require('express-rate-limit');
const speakeasy = require('speakeasy');
const qrcode = require('qrcode');
const { verificarToken, extrairToken, validarAccessToken, parseCookieHeader } = require('../middlewares/auth');
const {
  JWT_ISSUER,
  JWT_AUDIENCE,
  getJwtSecret,
  getPreAuthSecret,
  getDeviceTrustSecret,
  encryptTwoFactorSecret,
  decryptTwoFactorSecret,
  gerarRecoveryCodes,
  findMatchingRecoveryCodeIndex,
  isTotpReplayed,
  markTotpUsed,
  excedeLimiteBcrypt,
  isSenhaFraca
} = require('../utils/security');

const router = express.Router();
const JWT_SECRET = getJwtSecret();
const usarCookieSeguro = process.env.COOKIE_SECURE === 'true';

// Hash fictício constante para mitigação de enumeração de contas via Timing Attack
const DUMMY_HASH = '$2b$10$7EqJtq98hPqEX7fNZaFWoOZh9tZ7VqNq0tZ7VqNq0tZ7VqNq0tZ7V';

const limitadorLoginIP = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip || req.socket?.remoteAddress || '127.0.0.1',
  message: { erro: 'Bloqueio de segurança: Limite de tentativas da rede (IP) excedido. Aguarde 15 minutos.' }
});

// SEC-006: Chave composta IP + conta evita DoS de lockout remoto em contas de terceiros
const limitadorLoginUsuario = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    const ip = req.ip || req.socket?.remoteAddress || '127.0.0.1';
    if (req.body && typeof req.body.usuario === 'string' && req.body.usuario.trim()) {
      return `${ip}:user:${req.body.usuario.trim().toLowerCase()}`;
    }
    if (req.body && req.body.usuarioId) {
      return `${ip}:uid:${Number(req.body.usuarioId) || 0}`;
    }
    return `${ip}:anon`;
  },
  message: { erro: 'Bloqueio de segurança: Muitas tentativas para este usuário. Aguarde 15 minutos.' }
});

// SEC-006: Rate limit dedicado para troca de senha e 2FA
const limitador2FA = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    const ip = req.ip || req.socket?.remoteAddress || '127.0.0.1';
    const uid = Number(req.body?.usuarioId) || 0;
    return `2fa:${ip}:${uid}`;
  },
  message: { erro: 'Bloqueio de segurança: Muitas tentativas de 2FA. Aguarde 15 minutos.' }
});

const limitadorAlterarSenha = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    const ip = req.ip || req.socket?.remoteAddress || '127.0.0.1';
    const uid = req.usuarioLogado?.id || 0;
    return `pwd:${ip}:${uid}`;
  },
  message: { erro: 'Muitas tentativas de alteração de senha. Aguarde 15 minutos.' }
});

const extrairPreAuthToken = (req) => {
  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const val = authHeader.slice(7).trim();
    if (val && val !== 'undefined' && val !== 'null') return val;
  }
  if (req.body && typeof req.body.preAuthToken === 'string' && req.body.preAuthToken.trim()) {
    return req.body.preAuthToken.trim();
  }
  return null;
};

function emitirAccessToken(userRow, tokenVersion) {
  const isAdmin = userRow.tipo === 'admin';
  const expiresIn = isAdmin ? '10m' : '12h';
  const ttlSec = isAdmin ? 10 * 60 : 12 * 60 * 60;
  const token = jwt.sign(
    {
      id: userRow.id,
      tipo: userRow.tipo,
      usuario: userRow.usuario,
      token_version: tokenVersion,
      typ: 'access'
    },
    JWT_SECRET,
    {
      expiresIn,
      algorithm: 'HS256',
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE
    }
  );
  return { token, maxAge: ttlSec * 1000, expiracao: Math.floor(Date.now() / 1000) + ttlSec };
}

function emitirPreAuthToken(userRow, tokenVersion) {
  return jwt.sign(
    {
      id: userRow.id,
      usuario: userRow.usuario,
      scope: '2fa_pending',
      typ: 'pre_auth',
      token_version: tokenVersion
    },
    getPreAuthSecret(),
    {
      expiresIn: '3m',
      algorithm: 'HS256',
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE
    }
  );
}

function verificarPreAuthToken(preAuthToken, usuarioIdEsperado) {
  const decoded = jwt.verify(preAuthToken, getPreAuthSecret(), {
    algorithms: ['HS256'],
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE
  });
  if (
    !decoded ||
    decoded.typ !== 'pre_auth' ||
    decoded.scope !== '2fa_pending' ||
    decoded.id !== Number(usuarioIdEsperado) ||
    typeof decoded.token_version !== 'number'
  ) {
    return null;
  }
  return decoded;
}

const loginSchema = z.object({
  usuario: z.string().trim().min(1).max(100),
  senha: z.string().min(1).max(200)
});

const twoFaSchema = z.object({
  usuarioId: z.coerce.number().int().positive(),
  token: z.string().trim().min(6).max(64),
  preAuthToken: z.string().min(1).max(2048).optional()
});

const alterarSenhaSchema = z.object({
  senhaAtual: z.string().min(1).max(200),
  novaSenha: z.string().min(8).max(72)
});

router.post('/login', limitadorLoginIP, limitadorLoginUsuario, async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ erro: 'Preencha o usuário e a senha.' });

    const { usuario, senha } = parsed.data;
    if (excedeLimiteBcrypt(senha)) {
      return res.status(400).json({ erro: 'Senha excede o limite máximo permitido (72 bytes).' });
    }

    const user = await db.select().from(usuarios).where(eq(usuarios.usuario, usuario));

    // Equalização de tempo e mensagem única para prevenir enumeração de contas
    if (user.length === 0 || user[0].ativo === 0) {
      await bcrypt.compare(senha, DUMMY_HASH);
      return res.status(401).json({ erro: 'Senha ou usuário incorreto.' });
    }

    const senhaValida = await bcrypt.compare(senha, user[0].senha);
    if (!senhaValida) return res.status(401).json({ erro: 'Senha ou usuário incorreto.' });

    const tokenVersion = user[0].token_version || 1;

    if (user[0].tipo === 'admin') {
      if (!user[0].two_factor_enabled) {
        const secret = speakeasy.generateSecret({ name: `SESI Alimenta (${user[0].usuario})` });
        const secretCriptografado = encryptTwoFactorSecret(secret.base32);

        await db.update(usuarios)
          .set({ two_factor_secret: secretCriptografado })
          .where(eq(usuarios.id, user[0].id));

        const qrCodeImage = await qrcode.toDataURL(secret.otpauth_url);
        const preAuthToken = emitirPreAuthToken(user[0], tokenVersion);

        return res.json({
          sucesso: true,
          exigeSetup2FA: true,
          qrCode: qrCodeImage,
          usuarioId: user[0].id,
          preAuthToken
        });
      } else {
        let deviceTrustPresent = false;
        const cookies = req.cookies || parseCookieHeader(req.headers.cookie);
        const trustVal = cookies.device_trust;
        if (trustVal) {
          try {
            const decodedTrust = jwt.verify(trustVal, getDeviceTrustSecret(), {
              algorithms: ['HS256'],
              issuer: JWT_ISSUER,
              audience: JWT_AUDIENCE
            });
            if (
              decodedTrust &&
              decodedTrust.typ === 'device_trust' &&
              decodedTrust.userId === user[0].id &&
              decodedTrust.isDeviceTrust === true &&
              decodedTrust.token_version === tokenVersion
            ) {
              deviceTrustPresent = true;
            }
          } catch (e) {}
        }

        if (deviceTrustPresent) {
          const { token, maxAge, expiracao } = emitirAccessToken(user[0], tokenVersion);
          res.cookie('token', token, {
            httpOnly: true,
            secure: usarCookieSeguro,
            sameSite: 'Strict',
            path: '/',
            maxAge
          });
          return res.json({ sucesso: true, tipo: user[0].tipo, usuario: user[0].usuario, expiracao });
        }

        const preAuthToken = emitirPreAuthToken(user[0], tokenVersion);
        return res.json({
          sucesso: true,
          exige2FA: true,
          usuarioId: user[0].id,
          preAuthToken
        });
      }
    }

    const { token, maxAge, expiracao } = emitirAccessToken(user[0], tokenVersion);
    res.cookie('token', token, {
      httpOnly: true,
      secure: usarCookieSeguro,
      sameSite: 'Strict',
      path: '/',
      maxAge
    });
    res.json({ sucesso: true, tipo: user[0].tipo, usuario: user[0].usuario, expiracao });
  } catch (erro) {
    next(erro);
  }
});

router.post('/login/ativar-2fa', limitadorLoginIP, limitador2FA, async (req, res, next) => {
  try {
    const parsed = twoFaSchema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ erro: 'Dados incompletos.' });
    const { usuarioId, token } = parsed.data;

    const preAuthToken = extrairPreAuthToken(req);
    if (!preAuthToken) {
      return res.status(401).json({ erro: 'Sessão de autenticação inválida ou expirada. Faça login novamente.' });
    }

    let decodedPre;
    try {
      decodedPre = verificarPreAuthToken(preAuthToken, usuarioId);
      if (!decodedPre) {
        return res.status(401).json({ erro: 'Token de autenticação prévia inválido.' });
      }
    } catch (e) {
      return res.status(401).json({ erro: 'Sessão de autenticação expirada. Faça login novamente.' });
    }

    const user = await db.select().from(usuarios).where(eq(usuarios.id, usuarioId));
    if (user.length === 0 || user[0].ativo === 0) return res.status(401).json({ erro: 'Usuário inválido.' });

    const tokenVersion = user[0].token_version || 1;
    if (decodedPre.token_version !== tokenVersion) {
      return res.status(401).json({ erro: 'Sessão de autenticação revogada. Faça login novamente.' });
    }

    if (user[0].two_factor_enabled === 1) {
      return res.status(409).json({ erro: '2FA já está ativado para esta conta.' });
    }

    const secretBase32 = decryptTwoFactorSecret(user[0].two_factor_secret);
    if (!secretBase32) return res.status(400).json({ erro: 'Setup 2FA não iniciado.' });

    if (isTotpReplayed(user[0].id, token)) {
      return res.status(401).json({ erro: 'Código autenticador já utilizado. Aguarde o próximo código.' });
    }

    const verificado = speakeasy.totp.verify({
      secret: secretBase32,
      encoding: 'base32',
      token,
      window: 1
    });
    if (!verificado) {
      return res.status(401).json({ erro: 'Código autenticador inválido.' });
    }

    markTotpUsed(user[0].id, token);
    const { plainCodes, hashedCodes } = gerarRecoveryCodes(5);

    await db.update(usuarios)
      .set({
        two_factor_enabled: 1,
        two_factor_secret: encryptTwoFactorSecret(secretBase32),
        recovery_codes: JSON.stringify(hashedCodes)
      })
      .where(eq(usuarios.id, usuarioId));

    const sessao = emitirAccessToken(user[0], tokenVersion);
    res.cookie('token', sessao.token, {
      httpOnly: true,
      secure: usarCookieSeguro,
      sameSite: 'Strict',
      path: '/',
      maxAge: sessao.maxAge
    });
    res.json({
      sucesso: true,
      tipo: user[0].tipo,
      usuario: user[0].usuario,
      recoveryCodes: plainCodes,
      expiracao: sessao.expiracao
    });
  } catch (erro) {
    next(erro);
  }
});

router.post('/login/validar-2fa', limitadorLoginIP, limitador2FA, async (req, res, next) => {
  try {
    const parsed = twoFaSchema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ erro: 'Dados incompletos.' });
    const { usuarioId, token } = parsed.data;

    const preAuthToken = extrairPreAuthToken(req);
    if (!preAuthToken) {
      return res.status(401).json({ erro: 'Sessão de autenticação inválida ou expirada. Faça login novamente.' });
    }

    let decodedPre;
    try {
      decodedPre = verificarPreAuthToken(preAuthToken, usuarioId);
      if (!decodedPre) {
        return res.status(401).json({ erro: 'Token de autenticação prévia inválido.' });
      }
    } catch (e) {
      return res.status(401).json({ erro: 'Sessão de autenticação expirada. Faça login novamente.' });
    }

    const user = await db.select().from(usuarios).where(eq(usuarios.id, usuarioId));
    if (user.length === 0 || user[0].ativo === 0) return res.status(401).json({ erro: 'Usuário inválido.' });

    const tokenVersion = user[0].token_version || 1;
    if (decodedPre.token_version !== tokenVersion) {
      return res.status(401).json({ erro: 'Sessão de autenticação revogada. Faça login novamente.' });
    }

    const secretBase32 = decryptTwoFactorSecret(user[0].two_factor_secret);
    let validado = false;

    if (secretBase32 && !isTotpReplayed(user[0].id, token)) {
      validado = speakeasy.totp.verify({
        secret: secretBase32,
        encoding: 'base32',
        token,
        window: 1
      });
      if (validado) {
        markTotpUsed(user[0].id, token);
      }
    }

    // Consumo atômico de código de recuperação dentro de transação (mitiga TOCTOU SEC-007)
    if (!validado && user[0].recovery_codes) {
      validado = await db.transaction(async (tx) => {
        const fresh = await tx.select({ recovery_codes: usuarios.recovery_codes })
          .from(usuarios)
          .where(eq(usuarios.id, usuarioId));
        if (fresh.length === 0 || !fresh[0].recovery_codes) return false;
        try {
          const codigos = JSON.parse(fresh[0].recovery_codes);
          const index = findMatchingRecoveryCodeIndex(codigos, token);
          if (index === -1) return false;
          codigos.splice(index, 1);
          await tx.update(usuarios)
            .set({ recovery_codes: JSON.stringify(codigos) })
            .where(eq(usuarios.id, usuarioId));
          return true;
        } catch {
          return false;
        }
      });
    }

    if (!validado) {
      return res.status(401).json({ erro: 'Código inválido ou expirado.' });
    }

    const deviceTrustToken = jwt.sign(
      { userId: user[0].id, isDeviceTrust: true, typ: 'device_trust', token_version: tokenVersion },
      getDeviceTrustSecret(),
      { expiresIn: '5m', algorithm: 'HS256', issuer: JWT_ISSUER, audience: JWT_AUDIENCE }
    );
    res.cookie('device_trust', deviceTrustToken, {
      httpOnly: true,
      secure: usarCookieSeguro,
      sameSite: 'Strict',
      path: '/',
      maxAge: 5 * 60 * 1000
    });

    const sessao = emitirAccessToken(user[0], tokenVersion);
    res.cookie('token', sessao.token, {
      httpOnly: true,
      secure: usarCookieSeguro,
      sameSite: 'Strict',
      path: '/',
      maxAge: sessao.maxAge
    });

    res.json({ sucesso: true, tipo: user[0].tipo, usuario: user[0].usuario, expiracao: sessao.expiracao });
  } catch (erro) {
    next(erro);
  }
});

router.post('/alterar-minha-senha', verificarToken, limitadorAlterarSenha, async (req, res, next) => {
  try {
    const parsed = alterarSenhaSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ erro: 'Informe a senha atual e uma nova senha válida (8 a 72 caracteres).' });
    }
    const { senhaAtual, novaSenha } = parsed.data;

    if (excedeLimiteBcrypt(senhaAtual) || excedeLimiteBcrypt(novaSenha)) {
      return res.status(400).json({ erro: 'A senha excede o limite máximo permitido (72 bytes).' });
    }

    if (senhaAtual === novaSenha) {
      return res.status(400).json({ erro: 'A nova senha deve ser diferente da senha atual.' });
    }

    if (isSenhaFraca(novaSenha, req.usuarioLogado.usuario)) {
      return res.status(400).json({ erro: 'Senha fraca. Use pelo menos 8 caracteres contendo letras e números, evitando repetições ou palavras comuns.' });
    }

    const user = await db.select().from(usuarios).where(eq(usuarios.id, req.usuarioLogado.id));
    if (user.length === 0) return res.status(401).json({ erro: 'Usuário inválido.' });

    const senhaValida = await bcrypt.compare(senhaAtual, user[0].senha);
    if (!senhaValida) return res.status(401).json({ erro: 'Sua senha atual está incorreta.' });

    const hashSeguro = await bcrypt.hash(novaSenha, 12);
    const novaVersao = (user[0].token_version || 1) + 1;

    await db.update(usuarios)
      .set({ senha: hashSeguro, token_version: novaVersao })
      .where(eq(usuarios.id, req.usuarioLogado.id));

    const sessao = emitirAccessToken(user[0], novaVersao);
    res.cookie('token', sessao.token, {
      httpOnly: true,
      secure: usarCookieSeguro,
      sameSite: 'Strict',
      path: '/',
      maxAge: sessao.maxAge
    });

    res.json({ sucesso: true, mensagem: 'Senha alterada com sucesso.' });
  } catch (erro) {
    next(erro);
  }
});

router.post('/logout', async (req, res) => {
  // SEC-013: Só incrementa token_version se o token fornecido ainda for válido e ativo
  const token = extrairToken(req);
  if (token) {
    try {
      const usuarioValido = await validarAccessToken(token);
      if (usuarioValido && usuarioValido.id) {
        await db.update(usuarios)
          .set({ token_version: sql`token_version + 1` })
          .where(eq(usuarios.id, usuarioValido.id));
      }
    } catch (e) {}
  }

  res.clearCookie('token', {
    httpOnly: true,
    secure: usarCookieSeguro,
    sameSite: 'Strict',
    path: '/'
  });
  res.clearCookie('device_trust', {
    httpOnly: true,
    secure: usarCookieSeguro,
    sameSite: 'Strict',
    path: '/'
  });
  res.json({ sucesso: true, mensagem: 'Sessão encerrada com sucesso.' });
});

module.exports = router;
