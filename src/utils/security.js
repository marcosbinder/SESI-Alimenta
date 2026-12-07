/**
 * Utilitários centrais de segurança criptográfica, política de senhas,
 * mascaramento de logs e datas oficiais em America/Sao_Paulo.
 */
const crypto = require('crypto');

const JWT_ISSUER = 'sesi-alimenta';
const JWT_AUDIENCE = 'sesi-alimenta-web';
const BCRYPT_MAX_BYTES = 72;
const TOTP_REPLAY_TTL_MS = 95 * 1000;

// Cache em memória anti-replay para códigos TOTP (userId:code -> expiresAt)
const totpUsados = new Map();

function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) {
    console.error('[CRÍTICO] JWT_SECRET ausente ou menor que 32 caracteres no .env. Servidor abortado.');
    process.exit(1);
  }
  return secret;
}

function deriveSecret(purpose) {
  return crypto.createHmac('sha256', getJwtSecret()).update(`sesi-alimenta:${purpose}:v1`).digest('hex');
}

function getPreAuthSecret() {
  return deriveSecret('pre-auth');
}

function getDeviceTrustSecret() {
  return deriveSecret('device-trust');
}

function getTwoFactorKey() {
  const explicitKey = process.env.TWO_FACTOR_ENCRYPTION_KEY;
  const material = explicitKey && explicitKey.length >= 32
    ? explicitKey
    : deriveSecret('2fa-at-rest');
  return crypto.createHash('sha256').update(material).digest();
}

function encryptTwoFactorSecret(plainBase32) {
  if (!plainBase32 || typeof plainBase32 !== 'string') return null;
  if (plainBase32.startsWith('enc:v1:')) return plainBase32;
  const key = getTwoFactorKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plainBase32, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptTwoFactorSecret(stored) {
  if (!stored || typeof stored !== 'string') return null;
  if (!stored.startsWith('enc:v1:')) {
    // Retrocompatibilidade com segredos Base32 legados já existentes no banco de produção
    return stored;
  }
  const parts = stored.split(':');
  if (parts.length !== 5) return null;
  const [, , ivHex, tagHex, ctHex] = parts;
  const key = getTwoFactorKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(ctHex, 'hex')),
    decipher.final()
  ]);
  return decrypted.toString('utf8');
}

function gerarRecoveryCodes(quantidade = 5) {
  const plainCodes = Array.from({ length: quantidade }, () =>
    crypto.randomBytes(8).toString('hex').toUpperCase()
  );
  const hashedCodes = plainCodes.map(hashRecoveryCode);
  return { plainCodes, hashedCodes };
}

function hashRecoveryCode(code) {
  const normalized = String(code || '').trim().toUpperCase();
  const digest = crypto
    .createHmac('sha256', deriveSecret('recovery-codes'))
    .update(normalized)
    .digest('hex');
  return `hmac:v1:${digest}`;
}

function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function findMatchingRecoveryCodeIndex(codigosArmazenados, inputCode) {
  if (!Array.isArray(codigosArmazenados) || !inputCode) return -1;
  const normalized = String(inputCode).trim().toUpperCase();
  if (!normalized) return -1;
  const hashedInput = hashRecoveryCode(normalized);

  for (let i = 0; i < codigosArmazenados.length; i++) {
    const entry = String(codigosArmazenados[i] || '');
    if (entry.startsWith('hmac:v1:')) {
      if (timingSafeStringEqual(entry, hashedInput)) return i;
    } else {
      // Retrocompatibilidade para códigos de recuperação legados em texto claro
      if (timingSafeStringEqual(entry.toUpperCase(), normalized)) return i;
    }
  }
  return -1;
}

function limparTotpExpirados() {
  const agora = Date.now();
  for (const [k, exp] of totpUsados.entries()) {
    if (exp <= agora) totpUsados.delete(k);
  }
}

function isTotpReplayed(userId, code) {
  limparTotpExpirados();
  const chave = `${userId}:${String(code || '').trim()}`;
  const exp = totpUsados.get(chave);
  return Boolean(exp && exp > Date.now());
}

function markTotpUsed(userId, code) {
  limparTotpExpirados();
  const chave = `${userId}:${String(code || '').trim()}`;
  totpUsados.set(chave, Date.now() + TOTP_REPLAY_TTL_MS);
}

function excedeLimiteBcrypt(senha) {
  return typeof senha !== 'string' || Buffer.byteLength(senha, 'utf8') > BCRYPT_MAX_BYTES;
}

function isSenhaFraca(senha, nomeUsuario) {
  if (!senha || typeof senha !== 'string' || senha.length < 8) return true;
  if (excedeLimiteBcrypt(senha)) return true;
  if (/^(.)\1+$/.test(senha)) return true;
  if ('0123456789 9876543210'.includes(senha)) return true;

  const temLetra = /[a-zA-Z]/.test(senha);
  const temNumero = /[0-9]/.test(senha);
  if (!temLetra || !temNumero) return true;

  const trivial = [
    'abcdefgh', 'senha123', 'admin123', 'mudar123', 'sesi1234', 'qwertyui',
    '12345678', 'password', 'welcome1', 'letmein1', '12341234', 'sesialimenta'
  ];
  if (trivial.includes(senha.toLowerCase())) return true;
  if (nomeUsuario && senha.toLowerCase().includes(String(nomeUsuario).toLowerCase())) return true;
  return false;
}

function sanitizarParaLog(valor, maxLen = 500) {
  if (valor === null || valor === undefined) return '';
  return String(valor)
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .substring(0, maxLen);
}

const REGEX_CHAVE_SECRETA = /senha|password|secret|token|cookie|auth|2fa|recovery|confirmacao/i;
const REGEX_CHAVE_PII = /^(aluno_nome|aluno_sobrenome|nome|sobrenome|chamada|restricao|restricoes|dieta_sugerida)$/i;

function mascararObjetoSensivel(obj, depth = 0) {
  if (depth > 4 || obj === null || obj === undefined) return obj;
  if (Array.isArray(obj)) {
    if (obj.length > 10) return `[ARRAY:${obj.length}]`;
    return obj.map(item => mascararObjetoSensivel(item, depth + 1));
  }
  if (typeof obj !== 'object') return obj;

  const clone = {};
  for (const [k, v] of Object.entries(obj)) {
    if (REGEX_CHAVE_SECRETA.test(k)) {
      clone[k] = '[MASCARADO]';
    } else if (REGEX_CHAVE_PII.test(k)) {
      clone[k] = '[PII_OMITIDO]';
    } else if (k === 'alunos' && Array.isArray(v)) {
      clone[k] = `[PII_LOTE:${v.length}]`;
    } else if (v && typeof v === 'object') {
      clone[k] = mascararObjetoSensivel(v, depth + 1);
    } else {
      clone[k] = v;
    }
  }
  return clone;
}

function getPartesDataBRT(dateObj = new Date()) {
  const partes = new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(dateObj);
  const map = {};
  partes.forEach(({ type, value }) => { map[type] = value; });
  return map;
}

function getDataHojeBRT(dateObj = new Date()) {
  const m = getPartesDataBRT(dateObj);
  return `${m.year}-${m.month}-${m.day}`;
}

function getAgoraIsoBRT(dateObj = new Date()) {
  const m = getPartesDataBRT(dateObj);
  return `${m.year}-${m.month}-${m.day} ${m.hour}:${m.minute}:${m.second}`;
}

function getAgoraFormatadoBRT(dateObj = new Date()) {
  return dateObj.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
}

function getDataOffsetBRT(diasOffset = 0, mesesOffset = 0) {
  const hoje = getDataHojeBRT();
  const base = new Date(`${hoje}T12:00:00-03:00`);
  if (mesesOffset !== 0) base.setMonth(base.getMonth() + mesesOffset);
  if (diasOffset !== 0) base.setDate(base.getDate() + diasOffset);
  return getDataHojeBRT(base);
}

module.exports = {
  JWT_ISSUER,
  JWT_AUDIENCE,
  BCRYPT_MAX_BYTES,
  getJwtSecret,
  getPreAuthSecret,
  getDeviceTrustSecret,
  encryptTwoFactorSecret,
  decryptTwoFactorSecret,
  gerarRecoveryCodes,
  hashRecoveryCode,
  findMatchingRecoveryCodeIndex,
  isTotpReplayed,
  markTotpUsed,
  excedeLimiteBcrypt,
  isSenhaFraca,
  sanitizarParaLog,
  mascararObjetoSensivel,
  getDataHojeBRT,
  getAgoraIsoBRT,
  getAgoraFormatadoBRT,
  getDataOffsetBRT
};
