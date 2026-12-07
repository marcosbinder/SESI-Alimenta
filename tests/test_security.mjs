import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import bcrypt from 'bcrypt';
import speakeasy from 'speakeasy';

// === 1. Verificações Estáticas de Contrato e Higiene ===
const serverCode = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const authRouteCode = readFileSync(new URL('../src/routes/auth.js', import.meta.url), 'utf8');
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

assert.match(
  serverCode,
  /express\.json\(\{\s*limit:\s*['"]100kb['"]\s*}\)/,
  'JSON request bodies must have a size limit.'
);

assert.doesNotMatch(
  serverCode,
  /res\.status\(500\)\.json\(\{\s*erro:[^}]*causa:/,
  'Internal exception details must not be returned to API clients.'
);

assert.equal(
  manifest.dependencies.bcrypt,
  '^6.0.0',
  'The vulnerable bcrypt 5 dependency chain must not be used.'
);

assert.match(
  authRouteCode,
  /secure:\s*usarCookieSeguro/,
  'Authentication cookies must use the cookie security configuration variable.'
);

assert.equal(
  fs.existsSync(new URL('../src/scripts/vincularSenaiPersonaliza.js', import.meta.url)),
  false,
  'SEC-003: Script com PII real de alunos menores não pode existir no repositório.'
);

assert.equal(
  fs.existsSync(new URL('../site/dist/teste.html', import.meta.url)),
  false,
  'SEC-032: Arquivos residuais de teste não podem existir em site/dist.'
);

console.log('[PASS] 1. Verificações estáticas de contrato e higiene');

// === 2. Verificações Unitárias de Primitivas Criptográficas e Sanitização ===
process.env.JWT_SECRET = process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32
  ? process.env.JWT_SECRET
  : 'a'.repeat(64);

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sesi-sec-test-'));
const tempDbPath = path.join(tempDir, 'sec-test.db');
process.env.DATABASE_URL = `file:${tempDbPath.replace(/\\/g, '/')}`;
process.env.CORS_ORIGINS = 'http://localhost:3000,http://127.0.0.1';

const {
  encryptTwoFactorSecret,
  decryptTwoFactorSecret,
  gerarRecoveryCodes,
  findMatchingRecoveryCodeIndex,
  isTotpReplayed,
  markTotpUsed,
  mascararObjetoSensivel,
  sanitizarParaLog
} = await import('../src/utils/security.js');

const { isOriginPermitida } = await import('../src/websocket.js');
const { db, initDB, client } = await import('../src/db/index.js');
const { usuarios } = await import('../src/db/schema.js');
const { eq } = await import('drizzle-orm');

// SEC-007: Criptografia 2FA em repouso + compatibilidade legada + recovery codes 64-bit + anti-replay
{
  const secretBase32 = 'JBSWY3DPEHPK3PXP';
  const enc = encryptTwoFactorSecret(secretBase32);
  assert.ok(enc.startsWith('enc:v1:'), 'Segredo 2FA deve ser armazenado criptografado com AES-256-GCM');
  assert.notEqual(enc, secretBase32);
  assert.equal(decryptTwoFactorSecret(enc), secretBase32);
  assert.equal(decryptTwoFactorSecret(secretBase32), secretBase32, 'Retrocompatibilidade com Base32 legado');

  const { plainCodes, hashedCodes } = gerarRecoveryCodes(5);
  assert.equal(plainCodes.length, 5);
  assert.equal(plainCodes[0].length, 16, 'Recovery codes devem ter 64 bits (16 chars hex)');
  assert.ok(hashedCodes[0].startsWith('hmac:v1:'), 'Recovery codes devem ser armazenados com hash HMAC');
  assert.equal(findMatchingRecoveryCodeIndex(hashedCodes, plainCodes[2]), 2);
  assert.equal(findMatchingRecoveryCodeIndex(hashedCodes, 'INVALIDO'), -1);

  assert.equal(isTotpReplayed(999, '123456'), false);
  markTotpUsed(999, '123456');
  assert.equal(isTotpReplayed(999, '123456'), true, 'TOTP já utilizado deve ser rejeitado contra replay');
  console.log('[PASS] 2. Primitivas 2FA (AES-256-GCM, recovery codes 64-bit HMAC, anti-replay)');
}

// SEC-015 / SEC-018: Mascaramento de senhaAtual/PII e sanitização anti-log-injection
{
  const masked = mascararObjetoSensivel({
    senhaAtual: 'Segredo123',
    novaSenha: 'OutroSegredo456',
    aluno_nome: 'Aluno Teste',
    turma_id: 3
  });
  assert.equal(masked.senhaAtual, '[MASCARADO]');
  assert.equal(masked.novaSenha, '[MASCARADO]');
  assert.equal(masked.aluno_nome, '[PII_OMITIDO]');
  assert.equal(masked.turma_id, 3);
  assert.equal(sanitizarParaLog('linha1\r\nlinha2\t\x00fim'), 'linha1 linha2 fim');
  console.log('[PASS] 3. Mascaramento de senhaAtual/PII e proteção contra Log Injection');
}

// SEC-005: Validação de Origin no WebSocket (anti-CSWSH)
{
  assert.equal(isOriginPermitida({ headers: { origin: 'https://evil.example', host: 'localhost:3000' } }), false);
  assert.equal(isOriginPermitida({ headers: { host: 'localhost:3000' } }), false);
  assert.equal(isOriginPermitida({ headers: { origin: 'http://localhost:3000', host: 'localhost:3000' } }), true);
  console.log('[PASS] 4. Validação de Origin no WebSocket (anti-CSWSH)');
}

// === 3. Testes de Integração HTTP em Banco Isolado ===
await client.execute(`
  CREATE TABLE IF NOT EXISTS usuarios (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    usuario TEXT NOT NULL UNIQUE,
    senha TEXT NOT NULL,
    tipo TEXT NOT NULL,
    ativo INTEGER NOT NULL DEFAULT 1,
    two_factor_secret TEXT,
    two_factor_enabled INTEGER NOT NULL DEFAULT 0,
    recovery_codes TEXT,
    token_version INTEGER NOT NULL DEFAULT 1
  );
`);
await client.execute(`
  CREATE TABLE IF NOT EXISTS turmas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nivel TEXT NOT NULL,
    ano INTEGER NOT NULL,
    identificador TEXT NOT NULL
  );
`);
await client.execute(`
  CREATE TABLE IF NOT EXISTS receitas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nome TEXT NOT NULL UNIQUE
  );
`);
await client.execute(`
  CREATE TABLE IF NOT EXISTS calendario (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    data TEXT NOT NULL,
    turma_id INTEGER NOT NULL,
    tipo_refeicao TEXT NOT NULL,
    lanche_padrao TEXT NOT NULL,
    lanche_dieta TEXT
  );
`);
await client.execute(`
  CREATE TABLE IF NOT EXISTS aluno_turmas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    aluno_id INTEGER NOT NULL,
    turma_id INTEGER NOT NULL,
    tipo_vinculo TEXT NOT NULL DEFAULT 'Base'
  );
`);
await client.execute(`
  CREATE TABLE IF NOT EXISTS presenca_geral (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    data TEXT NOT NULL,
    turma_id INTEGER NOT NULL,
    tipo_refeicao TEXT NOT NULL DEFAULT 'Geral',
    quantidade INTEGER NOT NULL,
    criado_por TEXT,
    alterado_por TEXT
  );
`);
await client.execute(`
  CREATE TABLE IF NOT EXISTS avaliacoes_comida (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    data TEXT NOT NULL,
    turma_id INTEGER NOT NULL,
    tipo_refeicao TEXT NOT NULL DEFAULT 'Geral',
    gostaram INTEGER NOT NULL DEFAULT 0,
    nao_gostaram INTEGER NOT NULL DEFAULT 0,
    observacao TEXT,
    criado_por TEXT,
    alterado_por TEXT
  );
`);
await client.execute(`
  CREATE TABLE IF NOT EXISTS auditoria_lixo (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    data TEXT NOT NULL,
    tipo_refeicao TEXT NOT NULL,
    lixo_limpo_kg REAL NOT NULL DEFAULT 0,
    lixo_sujo_kg REAL NOT NULL DEFAULT 0
  );
`);
await client.execute(`
  CREATE TABLE IF NOT EXISTS presenca_restricoes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    data TEXT NOT NULL,
    aluno_id INTEGER NOT NULL,
    presente INTEGER NOT NULL,
    tipo_refeicao TEXT NOT NULL DEFAULT 'Geral'
  );
`);
await client.execute(`
  CREATE TABLE IF NOT EXISTS solicitacoes_almoco (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    professor_id INTEGER NOT NULL,
    aluno_nome TEXT NOT NULL,
    aluno_sobrenome TEXT NOT NULL,
    chamada TEXT NOT NULL,
    turma_id INTEGER NOT NULL,
    motivo TEXT NOT NULL,
    datas TEXT NOT NULL,
    is_dieta INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'Pendente',
    justificativa TEXT,
    avaliado_por TEXT,
    avaliado_em TEXT,
    cancelado_em TEXT,
    autor_cancelamento TEXT,
    motivo_cancelamento TEXT,
    criado_em TEXT NOT NULL,
    grupo_lote_id TEXT,
    motivo_lote TEXT,
    dieta_sugerida TEXT
  );
`);
await client.execute(`
  CREATE TABLE IF NOT EXISTS logs_sistema (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nivel TEXT NOT NULL DEFAULT 'INFO',
    rota TEXT,
    mensagem TEXT NOT NULL,
    detalhes TEXT,
    usuario TEXT,
    criado_em TEXT NOT NULL
  );
`);
await client.execute(`
  CREATE TABLE IF NOT EXISTS notificacoes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    titulo TEXT NOT NULL,
    mensagem TEXT NOT NULL,
    autor TEXT NOT NULL,
    criado_em TEXT NOT NULL,
    alvo_tipo TEXT NOT NULL DEFAULT 'GLOBAL',
    alvo_usuario_id INTEGER
  );
`);
await client.execute(`
  CREATE TABLE IF NOT EXISTS notificacoes_lidas (
    usuario_id INTEGER NOT NULL,
    notificacao_id INTEGER NOT NULL,
    lida_em TEXT NOT NULL,
    UNIQUE(usuario_id, notificacao_id)
  );
`);
await initDB();

const adminSecret = speakeasy.generateSecret({ length: 20 });
const adminPass = 'AdminForte2026!';
const cozPass = 'CozinhaForte2026!';
const profPass = 'ProfForte2026!';

await db.insert(usuarios).values([
  {
    usuario: 'admin.teste',
    senha: await bcrypt.hash(adminPass, 10),
    tipo: 'admin',
    ativo: 1,
    two_factor_secret: encryptTwoFactorSecret(adminSecret.base32),
    two_factor_enabled: 1,
    token_version: 1
  },
  {
    usuario: 'cozinha.teste',
    senha: await bcrypt.hash(cozPass, 10),
    tipo: 'cozinha',
    ativo: 1,
    token_version: 1
  },
  {
    usuario: 'prof.teste',
    senha: await bcrypt.hash(profPass, 10),
    tipo: 'professor',
    ativo: 1,
    token_version: 1
  }
]);

const { app } = await import('../src/server.js');
const server = http.createServer(app);
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

try {
  // SEC-001: preAuthToken NÃO pode acessar /api/alterar-minha-senha nem /api/notificacoes
  {
    const resLogin = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usuario: 'admin.teste', senha: adminPass })
    });
    assert.equal(resLogin.status, 200);
    const dataLogin = await resLogin.json();
    assert.equal(dataLogin.exige2FA, true);
    assert.ok(dataLogin.preAuthToken, 'Admin com 2FA deve receber preAuthToken');

    const resBypass = await fetch(`${baseUrl}/api/alterar-minha-senha`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${dataLogin.preAuthToken}`
      },
      body: JSON.stringify({ senhaAtual: adminPass, novaSenha: 'NovaSenhaAdmin99!' })
    });
    assert.equal(resBypass.status, 401, 'SEC-001: preAuthToken deve ser rejeitado em /api/alterar-minha-senha');
    assert.equal(resBypass.headers.get('set-cookie'), null, 'SEC-001: Nenhum cookie de sessão pode ser emitido');

    const resNotif = await fetch(`${baseUrl}/api/notificacoes`, {
      headers: { 'Authorization': `Bearer ${dataLogin.preAuthToken}` }
    });
    assert.equal(resNotif.status, 401, 'SEC-001: preAuthToken deve ser rejeitado em /api/notificacoes');
    console.log('[PASS] 5. SEC-001: Bypass de 2FA via preAuthToken completamente bloqueado');
  }

  // SEC-004 / SEC-025 / SEC-026 / SEC-033: status-manutencao sem ips_autorizados, headers, CORS 403, 404 sem cascata
  {
    const resManut = await fetch(`${baseUrl}/api/status-manutencao`);
    assert.equal(resManut.status, 200);
    const bodyManut = await resManut.json();
    assert.equal('ips_autorizados' in bodyManut, false, 'SEC-004: ips_autorizados não deve vazar publicamente');
    assert.equal('meuIp' in bodyManut, false, 'SEC-004: meuIp não deve vazar publicamente');
    assert.ok(resManut.headers.get('content-security-policy'), 'SEC-025: CSP deve estar ativa');
    assert.ok(resManut.headers.get('permissions-policy'), 'SEC-025: Permissions-Policy deve estar ativa');
    assert.match(resManut.headers.get('cache-control') || '', /no-store/, 'SEC-025: APIs devem enviar Cache-Control: no-store');

    const resCors = await fetch(`${baseUrl}/api/status-manutencao`, {
      headers: { Origin: 'https://origem-nao-autorizada.example' }
    });
    assert.equal(resCors.status, 403, 'SEC-026: Origem não autorizada deve retornar 403 (não 500)');

    const res404 = await fetch(`${baseUrl}/api/endpoint-inexistente-teste`);
    assert.equal(res404.status, 404, 'SEC-033: Endpoint /api/* inexistente deve retornar 404 sem cascata 401');
    console.log('[PASS] 6. SEC-004/025/026/033: Status sem vazamento, CSP/Cache-Control, CORS 403 e 404 limpo');
  }

  // SEC-035 / SEC-027: Senha >72 bytes e JSON malformado -> 400 (não 500)
  {
    const resLong = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usuario: 'prof.teste', senha: 'A'.repeat(80) })
    });
    assert.equal(resLong.status, 400, 'SEC-035: Senha >72 bytes deve retornar 400');

    const resBadJson = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{json_quebrado'
    });
    assert.equal(resBadJson.status, 400, 'SEC-027: JSON malformado deve retornar 400 (não 500)');
    console.log('[PASS] 7. SEC-035/027: Limite 72B bcrypt e tratamento limpo de JSON inválido');
  }

  // SEC-013: Logout revoga token_version no servidor
  {
    const resLogin = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usuario: 'prof.teste', senha: profPass })
    });
    assert.equal(resLogin.status, 200);
    const cookieHeader = (resLogin.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookieHeader.startsWith('token='), 'Cookie token deve ser emitido');

    const resAntes = await fetch(`${baseUrl}/api/turmas`, { headers: { Cookie: cookieHeader } });
    assert.equal(resAntes.status, 200);

    const resLogout = await fetch(`${baseUrl}/api/logout`, {
      method: 'POST',
      headers: { Cookie: cookieHeader }
    });
    assert.equal(resLogout.status, 200);

    const resDepois = await fetch(`${baseUrl}/api/turmas`, { headers: { Cookie: cookieHeader } });
    assert.equal(resDepois.status, 401, 'SEC-013: Token antigo deve ser rejeitado após /api/logout');
    console.log('[PASS] 8. SEC-013: Revogação imediata de sessão via /api/logout');
  }

  // SEC-022 / SEC-031: CSV Formula Injection (RFC 4180) e bloqueio de wildcards LIKE
  {
    const resLogin = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usuario: 'cozinha.teste', senha: cozPass })
    });
    const cookieHeader = (resLogin.headers.get('set-cookie') || '').split(';')[0];

    const resLike = await fetch(`${baseUrl}/api/painel-cozinha/relatorio-mensal/20%25/01`, {
      headers: { Cookie: cookieHeader }
    });
    assert.equal(resLike.status, 400, 'SEC-031: Wildcards LIKE em :ano/:mes devem retornar 400');

    const resCsv = await fetch(`${baseUrl}/api/painel-cozinha/exportar-csv`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({
        dados: [{
          data: '2026-12-07',
          turno: 'A',
          lanche_padrao: '=SUM(A1:A2)',
          lixo_limpo: 1,
          lixo_sujo: 2,
          taxaAprovacao: 90
        }]
      })
    });
    assert.equal(resCsv.status, 200);
    const csvText = await resCsv.text();
    assert.ok(csvText.includes('"\'=SUM(A1:A2)"'), 'SEC-022: Aspa simples anti-fórmula deve ficar DENTRO das aspas duplas RFC 4180');
    console.log('[PASS] 9. SEC-022/031: Proteção CSV Formula Injection e bloqueio de wildcard LIKE');
  }
} finally {
  await new Promise(resolve => server.close(resolve));
  client.close();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
}

console.log('✅ Todos os testes de segurança do backend passaram com sucesso!');
