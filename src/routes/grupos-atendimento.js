// Rotas CRUD de grupos de atendimento (usados em disparos pra round-robin).
// Tabela criada on-demand no primeiro hit; membros ficam como text[] de usernames (lowercase).
import { query } from '../services/db.js';

async function ensureTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS chat_grupos_atendimento (
      id         BIGSERIAL PRIMARY KEY,
      nome       TEXT NOT NULL,
      membros    TEXT[] NOT NULL DEFAULT '{}',
      criado_em  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      criado_por TEXT
    )
  `);
  await query(`CREATE UNIQUE INDEX IF NOT EXISTS chat_grupos_nome_uq ON chat_grupos_atendimento (LOWER(nome))`);
}

export default async function routes(fastify) {

  // GET lista todos
  fastify.get('/webhook/chat-grupos-list', async () => {
    await ensureTable();
    const r = await query(
      `SELECT id, nome, membros, criado_em, criado_por
         FROM chat_grupos_atendimento
        ORDER BY LOWER(nome)`
    );
    return { ok: true, grupos: r.rows };
  });

  // POST cria/atualiza
  fastify.post('/webhook/chat-grupo-save', async (req, reply) => {
    await ensureTable();
    const b = req.body || {};
    const id = b.id ? Number(b.id) : null;
    const nome = String(b.nome || '').trim().substring(0, 80);
    const criado_por = String(b.usuario || '').trim().toLowerCase() || null;

    if (!nome) return reply.code(400).send({ ok: false, erro: 'nome obrigatorio' });

    // Normaliza membros em lowercase e dedupe
    const membrosRaw = Array.isArray(b.membros) ? b.membros : [];
    const membros = Array.from(new Set(
      membrosRaw.map(x => String(x || '').trim().toLowerCase()).filter(Boolean)
    ));
    if (!membros.length) {
      return reply.code(400).send({ ok: false, erro: 'escolha pelo menos 1 membro' });
    }

    if (id) {
      const upd = await query(
        `UPDATE chat_grupos_atendimento
            SET nome = $2, membros = $3::text[]
          WHERE id = $1
        RETURNING id, nome, membros`,
        [id, nome, membros]
      );
      if (!upd.rowCount) return reply.code(404).send({ ok: false, erro: 'grupo nao encontrado' });
      return { ok: true, grupo: upd.rows[0] };
    }

    // Insert com upsert por nome (case-insensitive)
    try {
      const ins = await query(
        `INSERT INTO chat_grupos_atendimento (nome, membros, criado_por)
         VALUES ($1, $2::text[], $3)
         RETURNING id, nome, membros`,
        [nome, membros, criado_por]
      );
      return { ok: true, grupo: ins.rows[0] };
    } catch (e) {
      if (String(e.message || '').includes('duplicate key')) {
        return reply.code(400).send({ ok: false, erro: 'Já existe um grupo com esse nome' });
      }
      throw e;
    }
  });

  // POST deleta
  fastify.post('/webhook/chat-grupo-delete', async (req, reply) => {
    await ensureTable();
    const id = Number((req.body || {}).id);
    if (!id) return reply.code(400).send({ ok: false, erro: 'id obrigatorio' });
    const r = await query(`DELETE FROM chat_grupos_atendimento WHERE id=$1 RETURNING id`, [id]);
    if (!r.rowCount) return reply.code(404).send({ ok: false, erro: 'nao encontrado' });
    return { ok: true };
  });

  // Util usada por disparos.js: busca os membros de 1 grupo pra round-robin.
  // Devolve todos os membros salvos. Não bloqueia por "ativo" / "online":
  // "ativo" em chat_atendentes = pode logar (não é presença), e bloquear por
  // isso trava o disparo quando todos estão offline. Se existir pelo menos 1
  // marcado como inativo (false) explicitamente, ele é tirado — mas se isso
  // zerasse o grupo, voltamos pros membros originais.
  fastify.decorate('getGrupoMembrosAtivos', async (grupoId) => {
    await ensureTable();
    const r = await query(
      `SELECT g.membros
         FROM chat_grupos_atendimento g
        WHERE g.id = $1`,
      [grupoId]
    );
    if (!r.rowCount) return [];
    const membros = (r.rows[0].membros || []).map(m => String(m).toLowerCase());
    if (!membros.length) return [];
    // Tira só quem está EXPLICITAMENTE ativo=false em chat_atendentes.
    // Usuário que não existe na tabela OU tem ativo IS NULL continua valendo.
    try {
      const inat = await query(
        `SELECT LOWER(usuario) AS usuario
           FROM chat_atendentes
          WHERE ativo = false AND LOWER(usuario) = ANY($1::text[])`,
        [membros]
      );
      const inativos = new Set(inat.rows.map(x => x.usuario));
      const filtrado = membros.filter(m => !inativos.has(m));
      return filtrado.length ? filtrado : membros; // fallback: mantém todos
    } catch (_) {
      return membros;
    }
  });
}
