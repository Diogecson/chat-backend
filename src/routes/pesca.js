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
    // pesca_grupo_origem: grupo de ORIGEM do disparo — persiste depois de pescar,
    // pra permitir "filtrar o que caiu no grupo X" (histórico).
    await query(`ALTER TABLE chat_conversa_dono ADD COLUMN IF NOT EXISTS pesca_grupo_origem BIGINT`);
    await query(`CREATE INDEX IF NOT EXISTS chat_conv_dono_pesca_origem_idx ON chat_conversa_dono (pesca_grupo_origem) WHERE pesca_grupo_origem IS NOT NULL`);

    // Backfill 1: linhas ainda em pesca → copia pesca_grupo_id → pesca_grupo_origem.
    try {
      const b1 = await query(`
        UPDATE chat_conversa_dono
           SET pesca_grupo_origem = pesca_grupo_id
         WHERE pesca_grupo_origem IS NULL
           AND pesca_grupo_id IS NOT NULL
      `);
      if (b1.rowCount) console.log('[pesca] backfill em-pesca:', b1.rowCount);
    } catch (e) { console.warn('[pesca] backfill-1', e.message); }

    // Backfill 2: cruzar chat_disparos (dono='grupo:X') + chat_disparos_msgs pra
    // recuperar grupo original de conversas JÁ pescadas (pesca_grupo_id=NULL).
    // Pega o disparo mais recente por telefone×conta (DISTINCT ON).
    try {
      const b2 = await query(`
        WITH candidatos AS (
          SELECT DISTINCT ON (c.conta_id, m.telefone)
                 c.conta_id, m.telefone,
                 CAST(SUBSTRING(c.dono FROM 7) AS BIGINT) AS grupo_id
            FROM chat_disparos c
            JOIN chat_disparos_msgs m ON m.campanha_id = c.codigo
           WHERE c.dono LIKE 'grupo:%'
             AND SUBSTRING(c.dono FROM 7) ~ '^[0-9]+$'
           ORDER BY c.conta_id, m.telefone, c.criado_em DESC
        )
        UPDATE chat_conversa_dono cd
           SET pesca_grupo_origem = ca.grupo_id
          FROM candidatos ca
         WHERE cd.conta_id = ca.conta_id
           AND cd.telefone = ca.telefone
           AND cd.pesca_grupo_origem IS NULL
      `);
      if (b2.rowCount) console.log('[pesca] backfill pescadas:', b2.rowCount);
    } catch (e) { console.warn('[pesca] backfill-2', e.message); }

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

  // GET lista conversas que CAÍRAM num grupo específico (histórico + atuais).
  //   ?grupo_id=123
  //   ?conta_id=__all__        (opcional)
  //   ?estado=todas|em_pesca|pescadas  (default: todas)
  //   ?limit=100&offset=0
  //
  // Diferente de /chat-pesca-list (que lista o que o USUÁRIO pode pescar agora),
  // este mostra tudo que o DISPARO marcou como do grupo X — inclui já pescadas.
  fastify.get('/webhook/chat-grupo-conversas', async (req, reply) => {
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'DATABASE_URL não configurado' });
    await ensureSchema();

    const grupoId = Number(req.query?.grupo_id || 0);
    if (!grupoId) return reply.code(400).send({ ok: false, erro: 'grupo_id obrigatorio' });

    const contaFiltro = String(req.query?.conta_id || '__all__');
    const estado = String(req.query?.estado || 'todas').toLowerCase();
    const limit = Math.min(parseInt(req.query?.limit || '100', 10) || 100, 500);
    const offset = parseInt(req.query?.offset || '0', 10) || 0;

    // contas_permitidas: '__all__'/'*'/'' = tudo; '__none__' = zero; csv = whitelist
    const permRaw = String(req.query?.contas_permitidas || '__all__').trim();
    let condPerm = '';
    const permParams = [];
    if (permRaw === '__none__') {
      // retorno vazio sem bater no banco
      return { ok: true, grupo_id: grupoId, total: 0, total_em_pesca: 0, total_pescadas: 0, total_responderam: 0, conversas: [], limit, offset };
    } else if (permRaw && permRaw !== '__all__' && permRaw !== '*') {
      permParams.push(permRaw);
      condPerm = ` AND cd.conta_id = ANY(string_to_array($5, ','))`;
    }

    // Filtro estado:
    //   em_pesca  → ainda não pescada (atendente vazio) e ainda marcada em pesca_grupo_id
    //   pescadas  → já tem dono (atendente <> '')
    //   todas     → ambos
    let condEstado = '';
    if (estado === 'em_pesca') {
      condEstado = ` AND COALESCE(cd.atendente,'') = '' AND cd.pesca_grupo_id = $1`;
    } else if (estado === 'pescadas') {
      condEstado = ` AND COALESCE(cd.atendente,'') <> ''`;
    }

    const sql = `
      WITH base_dono AS (
        SELECT cd.conta_id, cd.telefone, cd.pesca_grupo_id, cd.pesca_grupo_origem,
               cd.atendente, cd.atribuido_em, cd.atribuido_por,
               COALESCE(cd.finalizada,false) AS finalizada
          FROM chat_conversa_dono cd
         WHERE cd.pesca_grupo_origem = $1
           AND ($2 = '__all__' OR cd.conta_id = $2)
           ${condPerm}
           ${condEstado}
      ),
      ultimas AS (
        SELECT DISTINCT ON (m.conta_id, m.telefone)
               m.conta_id, m.telefone, m.nome_contato, m.texto, m.tipo,
               m.timestamp, m.direcao
          FROM chat_mensagens m
          JOIN base_dono b ON b.conta_id = m.conta_id AND b.telefone = m.telefone
         ORDER BY m.conta_id, m.telefone, m.timestamp DESC
      ),
      respondeu AS (
        SELECT DISTINCT b.conta_id, b.telefone
          FROM base_dono b
          JOIN chat_mensagens m
            ON m.conta_id = b.conta_id AND m.telefone = b.telefone
         WHERE m.direcao = 'in' AND m.timestamp > COALESCE(b.atribuido_em, '-infinity'::timestamptz)
      ),
      base AS (
        SELECT b.conta_id, b.telefone, b.pesca_grupo_id, b.pesca_grupo_origem,
               b.atendente, b.finalizada, b.atribuido_por,
               COALESCE(cc.nome, u.nome_contato, '') AS nome_contato,
               COALESCE(NULLIF(u.texto,''), u.tipo, '') AS ultima_msg,
               u.timestamp AS ultima_hora,
               u.direcao AS ultima_direcao,
               (r.conta_id IS NOT NULL) AS respondeu,
               g.nome AS grupo_nome,
               CASE
                 WHEN COALESCE(b.atendente,'') <> '' THEN 'pescada'
                 WHEN b.pesca_grupo_id IS NOT NULL THEN 'em_pesca'
                 ELSE 'livre'
               END AS estado
          FROM base_dono b
          LEFT JOIN ultimas u ON u.conta_id = b.conta_id AND u.telefone = b.telefone
          LEFT JOIN chat_contatos_custom cc ON cc.conta_id = b.conta_id AND cc.telefone = b.telefone
          LEFT JOIN respondeu r ON r.conta_id = b.conta_id AND r.telefone = b.telefone
          LEFT JOIN chat_grupos_atendimento g ON g.id = b.pesca_grupo_origem
      )
      SELECT
        (SELECT COUNT(*) FROM base) AS total,
        (SELECT COUNT(*) FROM base WHERE estado = 'em_pesca') AS total_em_pesca,
        (SELECT COUNT(*) FROM base WHERE estado = 'pescada')  AS total_pescadas,
        (SELECT COUNT(*) FROM base WHERE respondeu)           AS total_responderam,
        COALESCE(
          (SELECT json_agg(row_to_json(x)) FROM (
            SELECT (conta_id || '_' || telefone) AS id, *
              FROM base
             ORDER BY ultima_hora DESC NULLS LAST
             LIMIT $3::int OFFSET $4::int
          ) x),
          '[]'::json
        ) AS conversas
    `;
    try {
      const r = await query(sql, [grupoId, contaFiltro, limit, offset, ...permParams]);
      const row = r.rows[0] || { total: 0, conversas: [] };
      return {
        ok: true,
        grupo_id: grupoId,
        total: Number(row.total) || 0,
        total_em_pesca: Number(row.total_em_pesca) || 0,
        total_pescadas: Number(row.total_pescadas) || 0,
        total_responderam: Number(row.total_responderam) || 0,
        conversas: row.conversas || [],
        limit, offset,
      };
    } catch (err) {
      console.error('[grupo-conversas]', err.message);
      reply.code(500);
      return { ok: false, erro: err.message };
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
