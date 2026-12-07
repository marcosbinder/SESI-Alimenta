/**
 * Módulo da Coordenação Pedagógica
 *
 * Fluxo Operacional endurecido (SEC-014, SEC-019, SEC-021, SEC-033):
 * 1. Triagem de Pedidos de Almoço com máquina de estados estrita (sem ressuscitar cancelados).
 * 2. Proteção anti-IDOR e anti-TOCTOU no cancelamento pelo docente.
 * 3. Sanitização integral de campos de texto e validação Zod.
 */
const express = require('express');
const { eq, desc, and, inArray } = require('drizzle-orm');
const { z } = require('zod');
const { db } = require('../db');
const { solicitacoes_almoco, usuarios, turmas } = require('../db/schema');
const sanitizeHtml = require('sanitize-html');
const { verificarToken, autorizar } = require('../middlewares/auth');
const { getAgoraIsoBRT } = require('../utils/security');
const router = express.Router();

const limparHtml = (val) => sanitizeHtml(String(val || '').trim(), { allowedTags: [], allowedAttributes: {} });

function extrairDatasIso(datasStr) {
  return String(datasStr || '')
    .split(',')
    .map(d => {
      const s = d.trim();
      const parts = s.split('/');
      if (parts.length === 3 && /^\d{2}$/.test(parts[0]) && /^\d{2}$/.test(parts[1]) && /^\d{4}$/.test(parts[2])) {
        return `${parts[2]}-${parts[1]}-${parts[0]}`;
      }
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
      return null;
    })
    .filter(Boolean);
}

router.post('/solicitacoes', verificarToken, autorizar(['professor', 'coordenacao']), async (req, res, next) => {
  try {
    const schema = z.object({
      aluno_nome: z.string().trim().min(1).max(100),
      aluno_sobrenome: z.string().trim().min(1).max(100),
      chamada: z.string().trim().min(1).max(20),
      turma_id: z.number().int().positive(),
      motivo: z.string().trim().min(1).max(500),
      datas: z.string().trim().min(1).max(300),
      is_dieta: z.boolean().optional()
    }).strict();

    const parse = schema.safeParse(req.body || {});
    if (!parse.success) return res.status(400).json({ erro: 'Preencha todos os campos corretamente.' });

    const datasValidas = extrairDatasIso(parse.data.datas);
    if (datasValidas.length === 0) {
      return res.status(400).json({ erro: 'Formato de data inválido. Use DD/MM/AAAA.' });
    }

    const agora = getAgoraIsoBRT();

    await db.insert(solicitacoes_almoco).values({
      aluno_nome: limparHtml(parse.data.aluno_nome),
      aluno_sobrenome: limparHtml(parse.data.aluno_sobrenome),
      chamada: limparHtml(parse.data.chamada),
      turma_id: parse.data.turma_id,
      motivo: limparHtml(parse.data.motivo),
      datas: limparHtml(parse.data.datas),
      is_dieta: parse.data.is_dieta ? 1 : 0,
      professor_id: req.usuarioLogado.id,
      criado_em: agora
    });

    res.json({ sucesso: true });
  } catch (erro) { next(erro); }
});

router.get('/minhas-solicitacoes', verificarToken, autorizar(['professor', 'coordenacao']), async (req, res, next) => {
  try {
    const dados = await db.select({
      id: solicitacoes_almoco.id,
      aluno_nome: solicitacoes_almoco.aluno_nome,
      aluno_sobrenome: solicitacoes_almoco.aluno_sobrenome,
      chamada: solicitacoes_almoco.chamada,
      motivo: solicitacoes_almoco.motivo,
      is_dieta: solicitacoes_almoco.is_dieta,
      status: solicitacoes_almoco.status,
      justificativa: solicitacoes_almoco.justificativa,
      avaliado_por: solicitacoes_almoco.avaliado_por,
      avaliado_em: solicitacoes_almoco.avaliado_em,
      autor_cancelamento: solicitacoes_almoco.autor_cancelamento,
      motivo_cancelamento: solicitacoes_almoco.motivo_cancelamento,
      datas: solicitacoes_almoco.datas,
      grupo_lote_id: solicitacoes_almoco.grupo_lote_id,
      motivo_lote: solicitacoes_almoco.motivo_lote,
      dieta_sugerida: solicitacoes_almoco.dieta_sugerida,
      turma: turmas.identificador,
      ano: turmas.ano,
      nivel: turmas.nivel
    })
      .from(solicitacoes_almoco)
      .innerJoin(turmas, eq(solicitacoes_almoco.turma_id, turmas.id))
      .where(eq(solicitacoes_almoco.professor_id, req.usuarioLogado.id))
      .orderBy(desc(solicitacoes_almoco.id))
      .limit(100);

    res.json({ sucesso: true, dados });
  } catch (erro) { next(erro); }
});

router.get('/solicitacoes', verificarToken, autorizar(['coordenacao']), async (req, res, next) => {
  try {
    const dados = await db.select({
      id: solicitacoes_almoco.id,
      aluno_nome: solicitacoes_almoco.aluno_nome,
      aluno_sobrenome: solicitacoes_almoco.aluno_sobrenome,
      chamada: solicitacoes_almoco.chamada,
      motivo: solicitacoes_almoco.motivo,
      datas: solicitacoes_almoco.datas,
      status: solicitacoes_almoco.status,
      justificativa: solicitacoes_almoco.justificativa,
      is_dieta: solicitacoes_almoco.is_dieta,
      criado_em: solicitacoes_almoco.criado_em,
      avaliado_em: solicitacoes_almoco.avaliado_em,
      cancelado_em: solicitacoes_almoco.cancelado_em,
      autor_cancelamento: solicitacoes_almoco.autor_cancelamento,
      motivo_cancelamento: solicitacoes_almoco.motivo_cancelamento,
      grupo_lote_id: solicitacoes_almoco.grupo_lote_id,
      motivo_lote: solicitacoes_almoco.motivo_lote,
      dieta_sugerida: solicitacoes_almoco.dieta_sugerida,
      turma: turmas.identificador,
      ano: turmas.ano,
      nivel: turmas.nivel,
      professor: usuarios.usuario
    })
      .from(solicitacoes_almoco)
      .innerJoin(turmas, eq(solicitacoes_almoco.turma_id, turmas.id))
      .innerJoin(usuarios, eq(solicitacoes_almoco.professor_id, usuarios.id))
      .orderBy(desc(solicitacoes_almoco.id))
      .limit(100);

    res.json({ sucesso: true, dados });
  } catch (erro) { next(erro); }
});

router.put('/solicitacoes/:id/avaliar', verificarToken, autorizar(['coordenacao']), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ erro: 'ID inválido.' });

    const schema = z.object({
      status: z.enum(['Aprovado', 'Negado']),
      justificativa: z.string().max(500).optional().nullable()
    }).strict();

    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ erro: 'Status ou justificativa inválidos.' });

    const { status, justificativa } = parsed.data;
    if (status === 'Negado' && (!justificativa || justificativa.trim() === '')) {
      return res.status(400).json({ erro: 'A justificativa é obrigatória ao negar um pedido.' });
    }

    const justificativaSegura = justificativa ? limparHtml(justificativa) : null;
    const agora = getAgoraIsoBRT();

    // SEC-019: Só permite avaliar solicitações que ainda estejam Pendentes (impede ressuscitar Cancelado)
    const resultado = await db.update(solicitacoes_almoco)
      .set({
        status,
        justificativa: justificativaSegura,
        avaliado_por: req.usuarioLogado.usuario,
        avaliado_em: agora
      })
      .where(and(eq(solicitacoes_almoco.id, id), eq(solicitacoes_almoco.status, 'Pendente')))
      .returning({ id: solicitacoes_almoco.id });

    if (resultado.length === 0) {
      return res.status(409).json({ erro: 'Solicitação não encontrada ou não está mais Pendente.' });
    }
    res.json({ sucesso: true });
  } catch (erro) { next(erro); }
});

router.put('/solicitacoes/:id/desfazer', verificarToken, autorizar(['coordenacao']), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ erro: 'ID inválido.' });

    const solic = await db.select({ status: solicitacoes_almoco.status, datas: solicitacoes_almoco.datas })
      .from(solicitacoes_almoco)
      .where(eq(solicitacoes_almoco.id, id));

    if (solic.length === 0) return res.status(404).json({ erro: 'Solicitação não encontrada.' });
    if (!['Aprovado', 'Negado'].includes(solic[0].status)) {
      return res.status(409).json({ erro: 'Apenas solicitações Aprovadas ou Negadas podem voltar para Pendente.' });
    }

    const dataAtual = getAgoraIsoBRT().split(' ')[0];
    const datasArr = extrairDatasIso(solic[0].datas);
    if (datasArr.length > 0 && !datasArr.some(d => d >= dataAtual)) {
      return res.status(400).json({ erro: 'Não é possível desfazer a avaliação de solicitações cujas datas já passaram.' });
    }

    const resultado = await db.update(solicitacoes_almoco)
      .set({
        status: 'Pendente',
        justificativa: null,
        avaliado_por: null,
        avaliado_em: null
      })
      .where(and(eq(solicitacoes_almoco.id, id), inArray(solicitacoes_almoco.status, ['Aprovado', 'Negado'])))
      .returning({ id: solicitacoes_almoco.id });

    if (resultado.length === 0) return res.status(409).json({ erro: 'Solicitação não pode ser desfeita no estado atual.' });
    res.json({ sucesso: true });
  } catch (erro) { next(erro); }
});

router.put('/solicitacoes/:id/cancelar', verificarToken, autorizar(['professor', 'coordenacao']), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ erro: 'ID inválido.' });

    const schema = z.object({ motivo: z.string().max(500).optional().nullable() }).strict();
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ erro: 'Motivo de cancelamento inválido.' });

    const motivo = parsed.data.motivo;
    const agora = getAgoraIsoBRT();

    // SEC-014: Filtra autoria ANTES de inspecionar status/datas para evitar oráculo IDOR entre docentes
    let condicaoBase = eq(solicitacoes_almoco.id, id);
    if (req.usuarioLogado.tipo === 'professor') {
      condicaoBase = and(condicaoBase, eq(solicitacoes_almoco.professor_id, req.usuarioLogado.id));
    }

    const solic = await db.select({ datas: solicitacoes_almoco.datas, status: solicitacoes_almoco.status })
      .from(solicitacoes_almoco)
      .where(condicaoBase);

    if (solic.length === 0) return res.status(404).json({ erro: 'Solicitação não encontrada.' });

    if (solic[0].status !== 'Pendente') {
      return res.status(400).json({ erro: 'Apenas solicitações com status Pendente podem ser canceladas.' });
    }

    const dataAtual = agora.split(' ')[0];
    const datasArr = extrairDatasIso(solic[0].datas);
    const podeCancelar = datasArr.some(d => d >= dataAtual);
    if (!podeCancelar) {
      return res.status(400).json({ erro: 'Não é possível cancelar uma solicitação cujos dias já passaram.' });
    }

    // SEC-019: Update atômico condicionado a status='Pendente' elimina janela TOCTOU
    const resultado = await db.update(solicitacoes_almoco)
      .set({
        status: 'Cancelado',
        cancelado_em: agora,
        autor_cancelamento: req.usuarioLogado.usuario,
        motivo_cancelamento: motivo ? limparHtml(motivo) : null
      })
      .where(and(condicaoBase, eq(solicitacoes_almoco.status, 'Pendente')))
      .returning({ id: solicitacoes_almoco.id });

    if (resultado.length === 0) {
      return res.status(409).json({ erro: 'Solicitação não pôde ser cancelada (status alterado simultaneamente).' });
    }
    res.json({ sucesso: true });
  } catch (erro) { next(erro); }
});

router.put('/lote/:grupo_lote_id/aprovar', verificarToken, autorizar(['coordenacao']), async (req, res, next) => {
  try {
    const grupo_lote_id = String(req.params.grupo_lote_id || '').trim();
    if (!grupo_lote_id || grupo_lote_id.length > 80) {
      return res.status(400).json({ erro: 'Identificador de lote inválido.' });
    }
    const agora = getAgoraIsoBRT();

    const resultado = await db.update(solicitacoes_almoco)
      .set({
        status: 'Aprovado',
        avaliado_por: req.usuarioLogado.usuario,
        avaliado_em: agora
      })
      .where(and(
        eq(solicitacoes_almoco.grupo_lote_id, grupo_lote_id),
        eq(solicitacoes_almoco.status, 'Pendente')
      ))
      .returning({ id: solicitacoes_almoco.id });

    res.json({ sucesso: true, atualizados: resultado.length });
  } catch (erro) { next(erro); }
});

module.exports = router;
