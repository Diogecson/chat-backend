// Rotas da aba "Pesca": leads que responderam a um disparo com grupo ficam
// disponíveis pra todos os membros do grupo; primeiro que pescar vira dono.
//
// Fluxo:
//  1) Disparo com dono=grupo:ID marca chat_conversa_dono.pesca_grupo_id = ID
//     (feito em disparos.js — não atribui a ninguém individualmente).
//  2) Quando o lead responde (direcao=in), a conversa aparece em /chat-pesca-list
//     pra todo membro do grupo.
//  3) Membro clica em "Pescar" (ou abre o chat) → /chat-pescar atribui pra ele
//     e zera pesca_grupo_id → some pros outros.
//
// Visibilidade: o usuário só vê o que está em grupos onde ele é membro.
import { query } from '../services/db.js';
import { hasDb } from '../config.js';

let _ensured = false;
async function ensureSchema() {
  if (_ensured) return;
  try {
    await query(`ALTER TABLE chat_conversa_dono ADD COLUMN IF NOT EXISTS pesca_grupo_id BIGINT`);
    await query(`CREATE INDEX IF NOT EXISTS chat_conv_dono_pesca_idx ON chat_conversa_dono (pesca_grupo_id) WHERE pesca_grupo_id IS NOT NULL`);
    // pesca_consultor: disparo pra 1 pessoa — vira dono automaticamente quando o lead responder.
    await query(`ALTER TABLE chat_conversa_dono ADD COLUMN IF NOT EXISTS pesca_consultor TEXT`);
    await query(`CREATE INDEX IF NOT EXISTS chat_conv_dono_pesca_con_idx ON chat_conversa_dono (LOWER(pesca_consultor)) WHERE pesca_consultor IS NOT NULL AND pesca_consultor <> ''`);
    _ensured = true;
  } catch (err) {
    console.error('[pesca] ensureSchema', err.message);
  }
}

// Usado também por disparos.js pra garantir a coluna antes do primeiro INSERT.
export { ensureSchema };

export default async function pescaRoutes(fastify) {

  // GET lista conversas pescáveis pelo usuário
  //   ?usuario=diogecson.santos
  //   ?conta_id=... (opcional; __all__ pra tudo)
  //   ?limit=50&offset=0
  //   ?somente_respondidas=true  (default true — só mostra quem já mandou msg)
  fastify.get('/webhook/chat-pesca-list', async (req, reply) => {
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'DATABASE_URL não configurado' });
    await ensureSchema();

    const usuario = String(req.query?.usuario || '').toLowerCase().trim();
    if (!usuario) return reply.code(400).send({ ok: false, erro: 'usuario obrigatorio' });

    const contaFiltro = String(req.query?.conta_id || '__all__');
    const limit = Math.min(parseInt(req.query?.limit || '50', 10) || 50, 200);
    const offset = parseInt(req.query?.offset || '0', 10) || 0;
    const somenteRespondidas = String(req.query?.somente_respondidas || 'true').toLowerCase() !== 'false';

    const sql = `
      WITH grupos_do_user AS (
        SELECT id FROM chat_grupos_atendimento
         WHERE LOWER($1) = ANY(membros)
      ),
      pescaveis AS (
        SELECT cd.conta_id, cd.telefone, cd.pesca_grupo_id, cd.atribuido_em
          FROM chat_conversa_dono cd
          JOIN grupos_do_user g ON g.id = cd.pesca_grupo_id
         WHERE cd.pesca_grupo_id IS NOT NULL
           AND COALESCE(cd.atendente,'') = ''
           AND COALESCE(cd.finalizada, false) = false
           AND ($2 = '__all__' OR cd.conta_id = $2)
      ),
      ultimas AS (
        SELECT DISTINCT ON (m.conta_id, m.telefone)
               m.conta_id, m.telefone, m.nome_contato, m.texto, m.tipo,
               m.timestamp, m.direcao
          FROM chat_mensagens m
          JOIN pescaveis p ON p.conta_id = m.conta_id AND p.telefone = m.telefone
         ORDER BY m.conta_id, m.telefone, m.timestamp DESC
      ),
      respondeu AS (
        SELECT DISTINCT p.conta_id, p.telefone
          FROM pescaveis p
          JOIN chat_mensagens m
            ON m.conta_id = p.conta_id AND m.telefone = p.telefone
         WHERE m.direcao = 'in' AND m.timestamp > COALESCE(p.atribuido_em, '-infinity'::timestamptz)
      ),
      base AS (
        SELECT p.conta_id, p.telefone, p.pesca_grupo_id,
               COALESCE(cc.nome, u.nome_contato, '') AS nome_contato,
               COALESCE(NULLIF(u.texto,''), u.tipo, '') AS ultima_msg,
               u.timestamp AS ultima_hora,
               u.direcao AS ultima_direcao,
               (r.conta_id IS NOT NULL) AS respondeu,
               g.nome AS grupo_nome
          FROM pescaveis p
          LEFT JOIN ultimas u ON u.conta_id = p.conta_id AND u.telefone = p.telefone
          LEFT JOIN chat_contatos_custom cc ON cc.conta_id = p.conta_id AND cc.telefone = p.telefone
          LEFT JOIN respondeu r ON r.conta_id = p.conta_id AND r.telefone = p.telefone
          LEFT JOIN chat_grupos_atendimento g ON g.id = p.pesca_grupo_id
         WHERE ($3::bool = false OR r.conta_id IS NOT NULL)
      )
      SELECT
        (SELECT COUNT(*) FROM base) AS total,
        COALESCE(
          (SELECT json_agg(row_to_json(x)) FROM (
            SELECT (conta_id || '_' || telefone) AS id, *
              FROM base
             ORDER BY ultima_hora DESC NULLS LAST
             LIMIT $4::int OFFSET $5::int
          ) x),
          '[]'::json
        ) AS conversas
    `;
    try {
      const r = await query(sql, [usuario, contaFiltro, somenteRespondidas, limit, offset]);
      const row = r.rows[0] || { total: 0, conversas: [] };
      return { ok: true, total: Number(row.total) || 0, conversas: row.conversas || [], limit, offset };
    } catch (err) {
      console.error('[pesca-list]', err.message);
      reply.code(500);
      return { ok: false, erro: err.message };
    }
  });

  // GET contador rápido pra badge da aba
  //   ?usuario=diogecson.santos&conta_id=__all__
  fastify.get('/webhook/chat-pesca-contador', async (req, reply) => {
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'DATABASE_URL não configurado' });
    await ensureSchema();
    const usuario = String(req.query?.usuario || '').toLowerCase().trim();
    if (!usuario) return { ok: true, total: 0 };
    const contaFiltro = String(req.query?.conta_id || '__all__');
    try {
      const r = await query(
        `WITH grupos_do_user AS (
           SELECT id FROM chat_grupos_atendimento WHERE LOWER($1) = ANY(membros)
         )
         SELECT COUNT(*) AS total
           FROM chat_conversa_dono cd
           JOIN grupos_do_user g ON g.id = cd.pesca_grupo_id
          WHERE cd.pesca_grupo_id IS NOT NULL
            AND COALESCE(cd.atendente,'') = ''
            AND COALESCE(cd.finalizada, false) = false
            AND ($2 = '__all__' OR cd.conta_id = $2)
            AND EXISTS (
              SELECT 1 FROM chat_mensagens m
               WHERE m.conta_id = cd.conta_id AND m.telefone = cd.telefone
                 AND m.direcao = 'in' AND m.timestamp > COALESCE(cd.atribuido_em,'-infinity'::timestamptz)
            )`,
        [usuario, contaFiltro]
      );
      return { ok: true, total: Number(r.rows[0]?.total) || 0 };
    } catch (err) {
      console.error('[pesca-contador]', err.message);
      return { ok: true, total: 0 };
    }
  });

  // POST pescar: atribui a conversa ao usuário se ele for membro do grupo
  //   body: { conta_id, telefone, usuario }
  fastify.post('/webhook/chat-pescar', async (req, reply) => {
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'DATABASE_URL não configurado' });
    await ensureSchema();
    const b = req.body || {};
    const conta_id = String(b.conta_id || '').trim();
    const telefone = String(b.telefone || '').replace(/\D/g, '');
    const usuario = String(b.usuario || '').toLowerCase().trim();
    if (!conta_id || !telefone || !usuario) {
      return reply.code(400).send({ ok: false, erro: 'conta_id, telefone e usuario obrigatorios' });
    }
    try {
      // 1. Pega o grupo da pesca
      const atual = await query(
        `SELECT pesca_grupo_id, COALESCE(atendente,'') AS atendente, COALESCE(finalizada,false) AS finalizada
           FROM chat_conversa_dono WHERE conta_id=$1 AND telefone=$2`,
        [conta_id, telefone]
      );
      if (!atual.rowCount || !atual.rows[0].pesca_grupo_id) {
        return reply.code(404).send({ ok: false, erro: 'Conversa não está em pesca' });
      }
      const row = atual.rows[0];
      if (row.atendente && row.atendente !== '' && !row.finalizada) {
        return reply.code(409).send({ ok: false, erro: 'Alguém pescou primeiro', atendente: row.atendente });
      }
      const grupoId = row.pesca_grupo_id;

      // 2. Confere se o usuário está no grupo
      const g = await query(
        `SELECT 1 FROM chat_grupos_atendimento
          WHERE id=$1 AND LOWER($2) = ANY(membros)`,
        [grupoId, usuario]
      );
      if (!g.rowCount) {
        return reply.code(403).send({ ok: false, erro: 'Você não é membro desse grupo' });
      }

      // 3. Atribui e limpa pesca (condicional pra evitar race)
      const upd = await query(
        `UPDATE chat_conversa_dono
            SET atendente=$3, atribuido_em=NOW(), atribuido_por=$4,
                pesca_grupo_id=NULL,
                finalizada=false, finalizada_em=NULL, motivo_fechamento=''
          WHERE conta_id=$1 AND telefone=$2
            AND pesca_grupo_id=$5
            AND COALESCE(atendente,'') = ''`,
        [conta_id, telefone, usuario, 'pescou:' + usuario, grupoId]
      );
      if (!upd.rowCount) {
        return reply.code(409).send({ ok: false, erro: 'Alguém pescou antes de você' });
      }
      return { ok: true, atendente: usuario };
    } catch (err) {
      console.error('[pescar]', err.message);
      reply.code(500);
      return { ok: false, erro: err.message };
    }
  });
}
