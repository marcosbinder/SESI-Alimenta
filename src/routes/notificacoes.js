const express = require('express');
const { z } = require('zod');
const { db } = require('../db');
const { notificacoes, notificacoes_lidas, usuarios } = require('../db/schema');
const { eq, and, desc, or } = require('drizzle-orm');
const sanitizeHtml = require('sanitize-html');
const { verificarToken } = require('../middlewares/auth');

const router = express.Router();

router.use(verificarToken);

// GET /api/notificacoes (Todos os usuários logados)
router.get('/', async (req, res, next) => {
  try {
    const usuarioId = req.usuarioLogado.id;

    const queryBase = db.select({
      id: notificacoes.id,
      titulo: notificacoes.titulo,
      mensagem: notificacoes.mensagem,
      autor: notificacoes.autor,
      criado_em: notificacoes.criado_em,
      alvo_tipo: notificacoes.alvo_tipo,
      alvo_usuario_id: notificacoes.alvo_usuario_id,
      alvo_usuario_nome: usuarios.usuario,
      lida_em: notificacoes_lidas.lida_em
    })
      .from(notificacoes)
      .leftJoin(
        notificacoes_lidas,
        and(
          eq(notificacoes.id, notificacoes_lidas.notificacao_id),
          eq(notificacoes_lidas.usuario_id, usuarioId)
        )
      )
      .leftJoin(
        usuarios,
        eq(notificacoes.alvo_usuario_id, usuarios.id)
      );

    if (req.query.todas !== 'true' || req.usuarioLogado.tipo !== 'admin') {
      queryBase.where(
        or(
          eq(notificacoes.alvo_tipo, 'GLOBAL'),
          eq(notificacoes.alvo_usuario_id, usuarioId)
        )
      );
    }

    const formatadas = await queryBase.orderBy(desc(notificacoes.id)).limit(100);

    const dados = formatadas.map(n => ({
      ...n,
      lida: Boolean(n.lida_em)
    }));

    res.json({ sucesso: true, dados });
  } catch (error) {
    next(error);
  }
});

// POST /api/notificacoes (Apenas Admin)
router.post('/', async (req, res, next) => {
  try {
    if (req.usuarioLogado.tipo !== 'admin') {
      return res.status(403).json({ erro: 'Acesso negado. Apenas administradores.' });
    }

    const schema = z.object({
      titulo: z.string().trim().min(1, 'Título é obrigatório.').max(200),
      mensagem: z.string().trim().min(1, 'Mensagem é obrigatória.').max(5000),
      alvo_tipo: z.enum(['GLOBAL', 'INDIVIDUAL']).optional().default('GLOBAL'),
      alvo_usuario_id: z.array(z.coerce.number().int().positive()).max(200).optional().nullable()
    }).strict();

    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ erro: parsed.error.errors[0]?.message || 'Título e mensagem são obrigatórios.' });
    }

    const { titulo, mensagem, alvo_tipo, alvo_usuario_id } = parsed.data;

    const tituloLimpo = sanitizeHtml(titulo, { allowedTags: [], allowedAttributes: {} });
    const mensagemLimpa = sanitizeHtml(mensagem, { allowedTags: [], allowedAttributes: {} });

    const novaNotificacao = {
      titulo: tituloLimpo,
      mensagem: mensagemLimpa,
      autor: req.usuarioLogado.usuario,
      criado_em: new Date().toISOString(),
      alvo_tipo
    };

    if (alvo_tipo === 'INDIVIDUAL' && Array.isArray(alvo_usuario_id) && alvo_usuario_id.length > 0) {
      await db.transaction(async (tx) => {
        for (const id of alvo_usuario_id) {
          await tx.insert(notificacoes).values({ ...novaNotificacao, alvo_usuario_id: id });
        }
      });
    } else {
      await db.insert(notificacoes).values({ ...novaNotificacao, alvo_tipo: 'GLOBAL', alvo_usuario_id: null });
    }

    res.json({ sucesso: true, mensagem: 'Notificação criada com sucesso.' });
  } catch (error) {
    next(error);
  }
});

// POST /api/notificacoes/:id/ler (Marcar como lida — com checagem de acesso anti-IDOR SEC-014)
router.post('/:id/ler', async (req, res, next) => {
  try {
    const usuarioId = req.usuarioLogado.id;
    const notificacaoId = Number(req.params.id);

    if (!Number.isInteger(notificacaoId) || notificacaoId <= 0) {
      return res.status(400).json({ erro: 'ID inválido.' });
    }

    const condicaoAcesso = req.usuarioLogado.tipo === 'admin'
      ? eq(notificacoes.id, notificacaoId)
      : and(
          eq(notificacoes.id, notificacaoId),
          or(eq(notificacoes.alvo_tipo, 'GLOBAL'), eq(notificacoes.alvo_usuario_id, usuarioId))
        );

    const encontrada = await db.select({ id: notificacoes.id }).from(notificacoes).where(condicaoAcesso);
    if (encontrada.length === 0) {
      return res.status(404).json({ erro: 'Notificação não encontrada.' });
    }

    await db.insert(notificacoes_lidas).values({
      usuario_id: usuarioId,
      notificacao_id: notificacaoId,
      lida_em: new Date().toISOString()
    }).onConflictDoNothing();

    res.json({ sucesso: true });
  } catch (error) {
    next(error);
  }
});

// DELETE /api/notificacoes/:id (Apenas Admin)
router.delete('/:id', async (req, res, next) => {
  try {
    if (req.usuarioLogado.tipo !== 'admin') {
      return res.status(403).json({ erro: 'Acesso negado. Apenas administradores.' });
    }

    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ erro: 'ID inválido.' });

    await db.delete(notificacoes_lidas).where(eq(notificacoes_lidas.notificacao_id, id));
    const result = await db.delete(notificacoes).where(eq(notificacoes.id, id)).returning({ id: notificacoes.id });

    if (result.length === 0) {
      return res.status(404).json({ erro: 'Notificação não encontrada.' });
    }

    res.json({ sucesso: true, mensagem: 'Aviso deletado permanentemente.' });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
