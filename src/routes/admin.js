const express = require('express');
const { eq, desc, sql, and } = require('drizzle-orm');
const { z } = require('zod');
const bcrypt = require('bcrypt');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const speakeasy = require('speakeasy');
const sanitizeHtml = require('sanitize-html');
const { rateLimit } = require('express-rate-limit');
const { db } = require('../db');
const {
  usuarios, presenca_geral, avaliacoes_comida, presenca_restricoes,
  auditoria_lixo, calendario, alunos_especiais, aluno_restricoes,
  reportes_erro, logs_sistema, solicitacoes_almoco, modo_manutencao
} = require('../db/schema');
const { obterIpCliente } = require('../middlewares/manutencao');
const { verificarToken } = require('../middlewares/auth');
const { DIR_BACKUPS, limparBackupsAntigos, obterListaBackups, escaparCaminhoSql } = require('../utils/backup');
const {
  decryptTwoFactorSecret,
  findMatchingRecoveryCodeIndex,
  isTotpReplayed,
  markTotpUsed,
  excedeLimiteBcrypt,
  isSenhaFraca,
  sanitizarParaLog,
  getAgoraFormatadoBRT,
  getDataOffsetBRT
} = require('../utils/security');

const router = express.Router();
const contasProtegidas = [
  'DesenvolvedorAdmin',
  'admin',
  ...(process.env.PROTECTED_USERS
    ? process.env.PROTECTED_USERS.split(',').map(s => s.trim()).filter(Boolean)
    : [])
];

const apenasAdmin = (req, res, next) => {
  if (!req.usuarioLogado || req.usuarioLogado.tipo !== 'admin') {
    return res.status(403).json({ erro: 'Acesso negado: Nível de TI exigido.' });
  }
  next();
};

const limitadorRevalidacao2FA = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `admin2fa:${req.ip || '127.0.0.1'}:${req.usuarioLogado?.id || 0}`,
  message: { erro: 'Muitas tentativas de revalidação 2FA. Aguarde 15 minutos.' }
});

const limitadorOperacaoPesadaAdmin = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `adminheavy:${req.ip || '127.0.0.1'}:${req.usuarioLogado?.id || 0}`,
  message: { erro: 'Limite de operações administrativas pesadas atingido. Aguarde alguns minutos.' }
});

const exigirRevalidacao2FA = async (req, res, next) => {
  const codigoBruto = req.headers['x_2fa_code'] || req.headers['x-2fa-code'];
  if (!codigoBruto || typeof codigoBruto !== 'string' || !codigoBruto.trim()) {
    return res.status(401).json({ erro: 'Ação crítica: Exige código 2FA no cabeçalho.' });
  }
  const codigo = codigoBruto.trim();
  try {
    const user = await db.select().from(usuarios).where(eq(usuarios.id, req.usuarioLogado.id));
    if (user.length === 0 || !user[0].two_factor_secret) {
      return res.status(401).json({ erro: '2FA não configurado na conta.' });
    }

    const secretBase32 = decryptTwoFactorSecret(user[0].two_factor_secret);
    let isValid = false;

    if (secretBase32 && !isTotpReplayed(user[0].id, codigo)) {
      isValid = speakeasy.totp.verify({
        secret: secretBase32,
        encoding: 'base32',
        token: codigo,
        window: 1
      });
      if (isValid) {
        markTotpUsed(user[0].id, codigo);
      }
    }

    if (!isValid && user[0].recovery_codes) {
      isValid = await db.transaction(async (tx) => {
        const fresh = await tx.select({ recovery_codes: usuarios.recovery_codes })
          .from(usuarios)
          .where(eq(usuarios.id, user[0].id));
        if (fresh.length === 0 || !fresh[0].recovery_codes) return false;
        try {
          const codigos = JSON.parse(fresh[0].recovery_codes);
          const index = findMatchingRecoveryCodeIndex(codigos, codigo);
          if (index === -1) return false;
          codigos.splice(index, 1);
          await tx.update(usuarios)
            .set({ recovery_codes: JSON.stringify(codigos) })
            .where(eq(usuarios.id, user[0].id));
          return true;
        } catch {
          return false;
        }
      });
    }

    if (!isValid) {
      return res.status(401).json({ erro: 'Código 2FA inválido para autorização da operação.' });
    }
    next();
  } catch (erro) {
    next(erro);
  }
};

router.use('/admin', verificarToken, apenasAdmin);

router.get('/admin/usuarios', async (req, res, next) => {
  try {
    const rows = await db.select({
      id: usuarios.id,
      usuario: usuarios.usuario,
      tipo: usuarios.tipo,
      ativo: usuarios.ativo
    }).from(usuarios);
    const dados = rows.map(u => ({
      ...u,
      protegida: contasProtegidas.includes(u.usuario)
    }));
    res.json({ sucesso: true, dados });
  } catch (erro) { next(erro); }
});

router.post('/admin/usuarios', async (req, res, next) => {
  try {
    const schema = z.object({
      usuario: z.string().trim().min(3).max(60).regex(/^[a-zA-Z0-9._-]+$/, 'Usuário deve conter apenas letras, números, ponto, hífen ou sublinhado.'),
      tipo: z.enum(['admin', 'professor', 'cozinha', 'coordenacao'])
    }).strict();
    const parse = schema.safeParse(req.body);
    if (!parse.success) return res.status(400).json({ erro: parse.error.errors[0]?.message || 'Dados inválidos.' });

    // SEC-035: Senha temporária com 96 bits de entropia e bcrypt cost 12
    const senhaAleatoria = crypto.randomBytes(12).toString('hex');
    const hashSeguro = await bcrypt.hash(senhaAleatoria, 12);

    await db.insert(usuarios).values({
      usuario: parse.data.usuario,
      senha: hashSeguro,
      tipo: parse.data.tipo
    });
    res.json({ sucesso: true, senhaTemporaria: senhaAleatoria });
  } catch (erro) {
    if (erro.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(400).json({ erro: 'Usuário já existe.' });
    next(erro);
  }
});

router.put('/admin/usuarios/:id/status', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ erro: 'ID de usuário inválido.' });

    const schema = z.object({ ativo: z.union([z.boolean(), z.number().int().min(0).max(1)]) }).strict();
    const parse = schema.safeParse(req.body);
    if (!parse.success) return res.status(400).json({ erro: 'Parâmetro ativo inválido.' });
    const ativoInt = parse.data.ativo ? 1 : 0;

    const resultado = await db.transaction(async (tx) => {
      const usuarioEncontrado = await tx.select().from(usuarios).where(eq(usuarios.id, id));
      if (usuarioEncontrado.length === 0) return { status: 404, erro: 'Usuário não encontrado.' };

      const alvo = usuarioEncontrado[0];
      const contaProtegida = contasProtegidas.includes(alvo.usuario);
      if (contaProtegida && ativoInt === 0) {
        return { status: 403, erro: 'Esta conta é protegida e não pode ser desativada.' };
      }

      // SEC-034: Impede desativar o último administrador ativo
      if (alvo.tipo === 'admin' && ativoInt === 0) {
        const adminsAtivos = await tx.select({ id: usuarios.id })
          .from(usuarios)
          .where(and(eq(usuarios.tipo, 'admin'), eq(usuarios.ativo, 1)));
        if (adminsAtivos.length <= 1) {
          return { status: 403, erro: 'Ação bloqueada: Não é possível desativar o único administrador ativo do sistema.' };
        }
      }

      // SEC-013: Incrementa token_version ao desativar para revogar tokens e device_trust imediatamente
      const updateData = ativoInt === 0
        ? { ativo: 0, token_version: (alvo.token_version || 1) + 1 }
        : { ativo: 1 };

      await tx.update(usuarios).set(updateData).where(eq(usuarios.id, id));
      return { status: 200 };
    });

    if (resultado.status !== 200) {
      return res.status(resultado.status).json({ erro: resultado.erro });
    }
    res.json({ sucesso: true });
  } catch (erro) { next(erro); }
});

router.patch('/admin/usuarios/:id/tipo', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ erro: 'ID de usuário inválido.' });

    const schema = z.object({
      novoTipo: z.enum(['admin', 'professor', 'cozinha', 'coordenacao']).optional(),
      tipo: z.enum(['admin', 'professor', 'cozinha', 'coordenacao']).optional()
    }).strict().refine(data => data.novoTipo || data.tipo, {
      message: 'Perfil inválido. Escolha entre admin, professor, cozinha ou coordenacao.'
    });

    const parse = schema.safeParse(req.body);
    if (!parse.success) return res.status(400).json({ erro: parse.error.errors[0]?.message || 'Dados inválidos.' });

    const novoTipo = parse.data.novoTipo || parse.data.tipo;
    const agora = getAgoraFormatadoBRT();
    const usuarioNome = sanitizarParaLog(req.usuarioLogado ? req.usuarioLogado.usuario : 'Admin', 100);

    const resultado = await db.transaction(async (tx) => {
      const usuarioEncontrado = await tx.select().from(usuarios).where(eq(usuarios.id, id));
      if (usuarioEncontrado.length === 0) return { status: 404, erro: 'Usuário não encontrado.' };

      const usuarioAlvo = usuarioEncontrado[0];
      const tipoAnterior = usuarioAlvo.tipo;

      if (tipoAnterior === novoTipo) {
        return { status: 200, semAlteracao: true };
      }

      if (contasProtegidas.includes(usuarioAlvo.usuario) && novoTipo !== 'admin') {
        return { status: 403, erro: 'Esta conta é protegida e não pode ter o perfil rebaixado.' };
      }

      // Trava transacional: impede rebaixar o único administrador ativo
      if (tipoAnterior === 'admin' && novoTipo !== 'admin') {
        const adminsAtivos = await tx.select({ id: usuarios.id })
          .from(usuarios)
          .where(and(eq(usuarios.tipo, 'admin'), eq(usuarios.ativo, 1)));
        if (adminsAtivos.length <= 1) {
          return { status: 403, erro: 'Ação bloqueada: Não é possível rebaixar o único administrador ativo do sistema.' };
        }
      }

      // SEC-013: Incrementa token_version para revogar sessão antiga imediatamente na troca de papel
      const novaVersao = (usuarioAlvo.token_version || 1) + 1;
      await tx.update(usuarios)
        .set({ tipo: novoTipo, token_version: novaVersao })
        .where(eq(usuarios.id, id));

      await tx.insert(logs_sistema).values({
        nivel: 'INFO',
        rota: '/api/admin/usuarios/tipo',
        mensagem: sanitizarParaLog(`Perfil do usuário '${usuarioAlvo.usuario}' alterado de '${tipoAnterior}' para '${novoTipo}'`),
        detalhes: sanitizarParaLog(`Executado por: ${usuarioNome} | ID Usuário: ${id}`),
        usuario: usuarioNome,
        criado_em: agora
      });

      return { status: 200, usuarioAlvo };
    });

    if (resultado.status !== 200) {
      return res.status(resultado.status).json({ erro: resultado.erro });
    }
    if (resultado.semAlteracao) {
      return res.json({ sucesso: true, mensagem: 'O usuário já possui este perfil.' });
    }

    try {
      const { broadcastEvento } = require('../websocket');
      broadcastEvento('usuario_atualizado', { id, novoTipo }, { apenasAutenticados: true });
    } catch (wsErr) {}

    res.json({ sucesso: true, mensagem: `Perfil alterado para ${novoTipo} com sucesso.` });
  } catch (erro) {
    next(erro);
  }
});

router.post('/admin/usuarios/:id/reset', limitadorRevalidacao2FA, exigirRevalidacao2FA, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ erro: 'ID de usuário inválido.' });

    const schema = z.object({ novaSenha: z.string().min(8).max(72) }).strict();
    const parse = schema.safeParse(req.body);
    if (!parse.success) return res.status(400).json({ erro: 'Senha inválida ou fora do tamanho permitido (8 a 72 caracteres).' });
    const { novaSenha } = parse.data;

    if (excedeLimiteBcrypt(novaSenha)) {
      return res.status(400).json({ erro: 'A senha excede o limite máximo permitido (72 bytes).' });
    }

    const user = await db.select().from(usuarios).where(eq(usuarios.id, id));
    if (user.length === 0) return res.status(404).json({ erro: 'Usuário não encontrado.' });

    if (contasProtegidas.includes(user[0].usuario) && user[0].id !== req.usuarioLogado.id) {
      return res.status(403).json({ erro: 'Esta conta é protegida e não pode ser redefinida por outro operador.' });
    }

    if (isSenhaFraca(novaSenha, user[0].usuario)) {
      return res.status(400).json({ erro: 'Senha muito fraca. Use pelo menos 8 caracteres, evite sequências numéricas e não use o nome do usuário.' });
    }

    const hashSeguro = await bcrypt.hash(novaSenha, 12);
    const novaVersao = (user[0].token_version || 1) + 1;
    await db.update(usuarios).set({
      senha: hashSeguro,
      two_factor_enabled: 0,
      two_factor_secret: null,
      recovery_codes: null,
      token_version: novaVersao
    }).where(eq(usuarios.id, id));
    res.json({ sucesso: true, mensagem: 'Senha redefinida, sessões anteriores encerradas e 2FA desativado para a conta.' });
  } catch (erro) { next(erro); }
});

router.get('/admin/backups', (req, res) => {
  const arquivos = obterListaBackups();
  res.json({ sucesso: true, arquivos });
});

router.get('/admin/backups/download/:nome', async (req, res, next) => {
  try {
    const nomeSeguro = path.basename(String(req.params.nome || ''));
    // SEC-037: Bloqueia nomes ocultos, '..' e caracteres fora da allowlist estrita
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*\.db$/.test(nomeSeguro)) {
      return res.status(400).json({ erro: 'Arquivo bloqueado por políticas de segurança.' });
    }
    const arquivo = path.join(DIR_BACKUPS, nomeSeguro);
    if (!fs.existsSync(arquivo)) {
      return res.status(404).json({ erro: 'Arquivo de backup não encontrado no disco.' });
    }
    const stat = fs.lstatSync(arquivo);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return res.status(403).json({ erro: 'Arquivo inválido ou link simbólico bloqueado.' });
    }
    const dirReal = fs.realpathSync(DIR_BACKUPS);
    const arquivoReal = fs.realpathSync(arquivo);
    if (!arquivoReal.startsWith(dirReal + path.sep)) {
      return res.status(403).json({ erro: 'Acesso fora do diretório autorizado.' });
    }

    // SEC-018: Registra auditoria explícita de download de backup
    try {
      await db.insert(logs_sistema).values({
        nivel: 'AVISO',
        rota: '/api/admin/backups/download',
        mensagem: `Download de snapshot de banco realizado: ${nomeSeguro}`,
        detalhes: sanitizarParaLog(`Operador: ${req.usuarioLogado?.usuario || 'Admin'} | IP: ${obterIpCliente(req)}`),
        usuario: sanitizarParaLog(req.usuarioLogado?.usuario || 'Admin', 100),
        criado_em: getAgoraFormatadoBRT()
      });
    } catch {}

    res.download(arquivoReal, nomeSeguro);
  } catch (erro) {
    next(erro);
  }
});

router.post('/admin/backups/forcar', limitadorOperacaoPesadaAdmin, async (req, res, next) => {
  try {
    if (!fs.existsSync(DIR_BACKUPS)) fs.mkdirSync(DIR_BACKUPS, { recursive: true });
    const snapshotName = `backup-manual-${Date.now()}.db`;
    const backupPath = path.join(DIR_BACKUPS, snapshotName);
    const safeBackupPath = escaparCaminhoSql(backupPath);

    await db.run(sql.raw(`VACUUM INTO '${safeBackupPath}'`));
    await limparBackupsAntigos(30);

    res.json({ sucesso: true, arquivo: snapshotName });
  } catch (erro) {
    next(erro);
  }
});

router.post('/admin/backups/limpar', limitadorOperacaoPesadaAdmin, async (req, res, next) => {
  try {
    const resultado = await limparBackupsAntigos(30);
    res.json(resultado);
  } catch (erro) {
    next(erro);
  }
});

router.get('/admin/erros', async (req, res, next) => {
  try {
    const dados = await db.select().from(reportes_erro).where(eq(reportes_erro.resolvido, 0)).limit(200);
    res.json({ sucesso: true, dados });
  } catch (erro) {
    next(erro);
  }
});

router.put('/admin/erros/:id/resolver', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ erro: 'ID de reporte inválido.' });
    const result = await db.update(reportes_erro)
      .set({ resolvido: 1 })
      .where(eq(reportes_erro.id, id))
      .returning({ id: reportes_erro.id });
    if (result.length === 0) return res.status(404).json({ erro: 'Reporte não encontrado.' });
    res.json({ sucesso: true });
  } catch (erro) {
    next(erro);
  }
});

router.post('/admin/purge', limitadorOperacaoPesadaAdmin, limitadorRevalidacao2FA, exigirRevalidacao2FA, async (req, res, next) => {
  try {
    const schema = z.object({ confirmacao_seguranca: z.string().min(1).max(120) }).strict();
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success || parsed.data.confirmacao_seguranca !== 'CONFIRMO_EXCLUSAO_TOTAL_DO_ANO_LETIVO') {
      return res.status(403).json({ erro: 'Bloqueio de Segurança: Código de confirmação inválido ou ausente.' });
    }

    if (!fs.existsSync(DIR_BACKUPS)) fs.mkdirSync(DIR_BACKUPS, { recursive: true });
    const safeBackupPath = escaparCaminhoSql(path.join(DIR_BACKUPS, `backup-pre-purge-${Date.now()}.db`));
    await db.run(sql.raw(`VACUUM INTO '${safeBackupPath}'`));

    const dataCorteBRT = getDataOffsetBRT(-30);
    await db.transaction(async (tx) => {
      await tx.delete(presenca_geral);
      await tx.delete(presenca_restricoes);
      await tx.delete(avaliacoes_comida);
      await tx.delete(auditoria_lixo);
      await tx.delete(calendario);
      await tx.delete(aluno_restricoes);
      await tx.delete(alunos_especiais);
      await tx.delete(reportes_erro);
      await tx.delete(solicitacoes_almoco);
      await tx.delete(logs_sistema).where(sql`substr(criado_em, 7, 4) || '-' || substr(criado_em, 4, 2) || '-' || substr(criado_em, 1, 2) < ${dataCorteBRT}`);
    });
    res.json({ sucesso: true, mensagem: 'Expurgo concluído com sucesso. Base pronta para o novo ano letivo.' });
  } catch (erro) {
    next(erro);
  }
});

router.get('/admin/logs', async (req, res, next) => {
  try {
    const dados = await db.select().from(logs_sistema).orderBy(desc(logs_sistema.id)).limit(200);
    res.json({ sucesso: true, dados });
  } catch (erro) {
    next(erro);
  }
});

router.get('/admin/manutencao', async (req, res, next) => {
  try {
    const config = await db.select().from(modo_manutencao).limit(1);
    const meuIp = obterIpCliente(req);
    const dados = config.length > 0 ? config[0] : {
      ativo: 0,
      mensagem: 'O sistema está passando por manutenção programada para melhorias técnicas. Retornaremos em breve.',
      previsao: '',
      ips_autorizados: '127.0.0.1,::1,::ffff:127.0.0.1'
    };
    res.json({ sucesso: true, dados: { ...dados, meuIp } });
  } catch (erro) {
    next(erro);
  }
});

const REGEX_IP_PERMITIDO = /^(localhost|::1|::ffff:\d{1,3}(\.\d{1,3}){3}|\d{1,3}(\.\d{1,3}){3}|[a-fA-F0-9:]+)$/;

router.post('/admin/manutencao', async (req, res, next) => {
  try {
    const schema = z.object({
      ativo: z.union([z.number().int().min(0).max(1), z.boolean()]).transform(v => v ? 1 : 0),
      mensagem: z.string().trim().min(1, 'A mensagem é obrigatória.').max(500),
      previsao: z.string().max(100).optional().default(''),
      ips_autorizados: z.string().max(500).default('127.0.0.1,::1')
    }).strict();

    const parse = schema.safeParse(req.body);
    if (!parse.success) return res.status(400).json({ erro: 'Dados inválidos.' });

    const { ativo, mensagem, previsao, ips_autorizados } = parse.data;
    const ipsValidados = ips_autorizados
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);

    // Bloqueia wildcard 0.0.0.0 e entradas malformadas na allowlist de manutenção
    for (const ipItem of ipsValidados) {
      if (ipItem === '0.0.0.0' || !REGEX_IP_PERMITIDO.test(ipItem)) {
        return res.status(400).json({ erro: `Endereço IP inválido ou não permitido na allowlist: ${ipItem}` });
      }
    }
    const ipsLimpos = ipsValidados.length > 0 ? ipsValidados.join(',') : '127.0.0.1,::1';

    const mensagemLimpa = sanitizeHtml(mensagem.trim(), { allowedTags: [], allowedAttributes: {} });
    const previsaoLimpa = sanitizeHtml((previsao || '').trim(), { allowedTags: [], allowedAttributes: {} });
    const agora = getAgoraFormatadoBRT();
    const usuarioNome = sanitizarParaLog(req.usuarioLogado ? req.usuarioLogado.usuario : 'Admin TI', 100);

    const config = await db.select().from(modo_manutencao).limit(1);
    if (config.length > 0) {
      await db.update(modo_manutencao).set({
        ativo,
        mensagem: mensagemLimpa,
        previsao: previsaoLimpa,
        ips_autorizados: ipsLimpos,
        atualizado_em: agora,
        atualizado_por: usuarioNome
      }).where(eq(modo_manutencao.id, config[0].id));
    } else {
      await db.insert(modo_manutencao).values({
        ativo,
        mensagem: mensagemLimpa,
        previsao: previsaoLimpa,
        ips_autorizados: ipsLimpos,
        atualizado_em: agora,
        atualizado_por: usuarioNome
      });
    }

    await db.insert(logs_sistema).values({
      nivel: ativo ? 'AVISO' : 'INFO',
      rota: '/api/admin/manutencao',
      mensagem: sanitizarParaLog(`Modo de manutenção ${ativo ? 'ATIVADO' : 'DESATIVADO'} por ${usuarioNome}`),
      detalhes: sanitizarParaLog(`IPs: ${ipsLimpos} | Previsão: ${previsaoLimpa || 'N/A'}`),
      usuario: usuarioNome,
      criado_em: agora
    });

    // SEC-021: Emite exclusivamente os campos sanitizados no broadcast WS
    try {
      const { broadcastEvento } = require('../websocket');
      broadcastEvento('manutencao_status', { ativo, mensagem: mensagemLimpa, previsao: previsaoLimpa });
    } catch (wsErr) {}

    res.json({ sucesso: true, mensagem: `Modo de manutenção ${ativo ? 'ativado' : 'desativado'} com sucesso.` });
  } catch (erro) {
    next(erro);
  }
});

router.post('/admin/reiniciar-servidor', limitadorOperacaoPesadaAdmin, async (req, res, next) => {
  try {
    const agora = getAgoraFormatadoBRT();
    const usuarioNome = sanitizarParaLog(req.usuarioLogado ? req.usuarioLogado.usuario : 'Admin TI', 100);

    await db.insert(logs_sistema).values({
      nivel: 'AVISO',
      rota: '/api/admin/reiniciar-servidor',
      mensagem: sanitizarParaLog(`Comando de reinício do Servidor Principal disparado por ${usuarioNome}`),
      detalhes: 'O processo Node.js será reciclado e reiniciado automaticamente pelo supervisor.',
      usuario: usuarioNome,
      criado_em: agora
    });

    res.json({ sucesso: true, mensagem: 'Comando de reinício enviado. O servidor retornará em instantes.' });

    setTimeout(() => {
      console.log('[SISTEMA] Reiniciando processo por solicitação do Admin TI...');
      process.exit(0);
    }, 500);
  } catch (erro) {
    next(erro);
  }
});

module.exports = router;
