// Rotas de "Bases" — listas de leads pra disparo em lote.
//
// Modelo:
//   chat_bases        → a base em si (nome, descricao, dono)
//   chat_bases_leads  → telefones (telefone, nome, extra, consumido_em, consumido_por)
//
// Fluxo:
//   1) Usuário cria base, sobe CSV/lista de telefones.
//   2) Usuário escolhe quantos quer disparar (limite 1000 por lote),
//      escolhe o template e clica Disparar.
//   3) Backend pega N leads não consumidos (FIFO), marca como consumidos
//      pra ele mesmo, e chama handleDisparoCriar com dono=<usuario>.
//      → modo "fechado": o próprio consultor é o dono (pesca_consultor),
//        então quando o lead responder, cron pesca-atribuir atribui a ele.
//   4) Da próxima vez que o consultor pedir, pega o próximo lote.

import { query } from '../services/db.js';
import { hasDb } from '../config.js';
import { handleDisparoCriar } from './disparos.js';

const LIMITE_POR_DISPARO = 1000;

// Admin-only guard — usado em rotas destrutivas (save/delete/reset/sync)
function exigeAdmin(req, reply) {
  const u = String(req.body?.usuario || req.query?.usuario || '').trim().toLowerCase();
  if (u !== 'admin') {
    reply.code(403).send({ ok: false, erro: 'somente admin pode essa acao' });
    return false;
  }
  return true;
}

let _ensured = false;
async function ensureSchema() {
  if (_ensured) return;
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS chat_bases (
        id          BIGSERIAL PRIMARY KEY,
        nome        TEXT NOT NULL,
        descricao   TEXT DEFAULT '',
        conta_id    TEXT,
        criado_por  TEXT,
        criado_em   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS chat_bases_nome_uq ON chat_bases (LOWER(nome))`);
    // Migração: colunas de sincronização automática (ex: Treble finalizados)
    await query(`ALTER TABLE chat_bases ADD COLUMN IF NOT EXISTS auto_sync TEXT DEFAULT ''`).catch(()=>{});
    await query(`ALTER TABLE chat_bases ADD COLUMN IF NOT EXISTS auto_sync_motivos TEXT[] DEFAULT ARRAY[]::text[]`).catch(()=>{});
    await query(`ALTER TABLE chat_bases ADD COLUMN IF NOT EXISTS auto_sync_dias INT DEFAULT 90`).catch(()=>{});
    await query(`ALTER TABLE chat_bases ADD COLUMN IF NOT EXISTS auto_sync_em TIMESTAMPTZ`).catch(()=>{});
    await query(`ALTER TABLE chat_bases ADD COLUMN IF NOT EXISTS auto_sync_total INT DEFAULT 0`).catch(()=>{});
    // Limite por disparo por base (0 = usa o teto global LIMITE_POR_DISPARO = 1000)
    await query(`ALTER TABLE chat_bases ADD COLUMN IF NOT EXISTS limite_por_disparo INT DEFAULT 0`).catch(()=>{});

    await query(`
      CREATE TABLE IF NOT EXISTS chat_bases_leads (
        id             BIGSERIAL PRIMARY KEY,
        base_id        BIGINT NOT NULL REFERENCES chat_bases(id) ON DELETE CASCADE,
        telefone       TEXT NOT NULL,
        nome           TEXT DEFAULT '',
        extra_vars     JSONB DEFAULT '[]'::jsonb,
        criado_em      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        consumido_em   TIMESTAMPTZ,
        consumido_por  TEXT,
        campanha_codigo TEXT
      )
    `);
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS chat_bases_leads_uq ON chat_bases_leads (base_id, telefone)`);
    await query(`CREATE INDEX IF NOT EXISTS chat_bases_leads_consumido_idx ON chat_bases_leads (base_id, consumido_em)`);

    _ensured = true;
  } catch (err) {
    console.error('[bases] ensureSchema', err.message);
  }
}
export { ensureSchema };

function normPhone(raw) {
  let tel = String(raw || '').replace(/\D/g, '');
  if (!tel) return '';
  // Normaliza BR: 55 + DDD + numero
  if (tel.length === 10 || tel.length === 11) tel = '55' + tel;
  if (tel.length < 12 || tel.length > 15) return '';
  return tel;
}

export default async function basesRoutes(fastify) {

  // GET /webhook/chat-bases-list → lista bases com contadores
  //   ?usuario=X  (opcional: filtra bases visíveis; admin vê tudo)
  //   ?conta_id=X (opcional: filtra por conta)
  fastify.get('/webhook/chat-bases-list', async (req, reply) => {
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'sem DB' });
    await ensureSchema();
    const conta_id = String(req.query?.conta_id || '').trim();
    const params = [];
    const where = [];
    if (conta_id && conta_id !== '__all__') {
      params.push(conta_id);
      where.push(`(b.conta_id = $${params.length} OR b.conta_id IS NULL OR b.conta_id = '')`);
    }
    const sql = `
      SELECT b.id, b.nome, b.descricao, b.conta_id, b.criado_por, b.criado_em,
             COALESCE(b.auto_sync, '')          AS auto_sync,
             COALESCE(b.auto_sync_motivos, '{}'::text[]) AS auto_sync_motivos,
             COALESCE(b.auto_sync_dias, 90)     AS auto_sync_dias,
             b.auto_sync_em,
             COALESCE(b.auto_sync_total, 0)     AS auto_sync_total,
             COALESCE(b.limite_por_disparo, 0)  AS limite_por_disparo,
             COALESCE(COUNT(l.id)::INT, 0)                                                AS total,
             COALESCE(COUNT(l.id) FILTER (
               WHERE l.consumido_em IS NULL
                 AND NOT EXISTS (SELECT 1 FROM chat_alunos_matriculados am WHERE am.telefone = l.telefone)
             )::INT, 0)                                                                   AS disponiveis,
             COALESCE(COUNT(l.id) FILTER (WHERE l.consumido_em IS NOT NULL)::INT, 0)      AS consumidos,
             COALESCE((
               SELECT COUNT(DISTINCT l2.telefone)
                 FROM chat_bases_leads l2
                 JOIN chat_alunos_matriculados am ON am.telefone = l2.telefone
                WHERE l2.base_id = b.id
             ), 0)::INT AS matriculas
        FROM chat_bases b
   LEFT JOIN chat_bases_leads l ON l.base_id = b.id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    GROUP BY b.id
    ORDER BY LOWER(b.nome)
    `;
    try {
      const r = await query(sql, params);
      return { ok: true, bases: r.rows };
    } catch (err) {
      reply.code(500);
      return { ok: false, erro: err.message };
    }
  });

  // POST /webhook/chat-base-save → cria/renomeia/atualiza base
  fastify.post('/webhook/chat-base-save', async (req, reply) => {
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'sem DB' });
    if (!exigeAdmin(req, reply)) return;
    await ensureSchema();
    const b = req.body || {};
    const id = b.id ? Number(b.id) : null;
    const nome = String(b.nome || '').trim().substring(0, 120);
    const descricao = String(b.descricao || '').trim().substring(0, 500);
    const conta_id = String(b.conta_id || '').trim() || null;
    const criado_por = String(b.usuario || '').trim().toLowerCase() || null;
    // Sync automático (ex: 'treble_finalizados')
    const auto_sync = String(b.auto_sync || '').trim().substring(0, 40);
    const auto_sync_motivos = Array.isArray(b.auto_sync_motivos)
      ? b.auto_sync_motivos.map(x => String(x || '').trim()).filter(Boolean).slice(0, 60)
      : [];
    // 0 = sempre (sem limite temporal); senão clamp 1..3650
    const diasIn = Number(b.auto_sync_dias);
    const auto_sync_dias = (diasIn === 0) ? 0 : Math.max(1, Math.min(3650, diasIn || 90));
    // Limite por disparo da base (0 = usa teto global 1000; senão clamp 1..1000)
    const limIn = Number(b.limite_por_disparo);
    const limite_por_disparo = (!limIn || limIn <= 0) ? 0 : Math.max(1, Math.min(LIMITE_POR_DISPARO, limIn));
    if (!nome) return reply.code(400).send({ ok: false, erro: 'nome obrigatorio' });
    if (auto_sync && !auto_sync_motivos.length) {
      return reply.code(400).send({ ok: false, erro: 'Base automatica precisa de pelo menos 1 motivo' });
    }
    if (id) {
      const upd = await query(
        `UPDATE chat_bases SET nome=$2, descricao=$3, conta_id=$4,
                               auto_sync=$5, auto_sync_motivos=$6, auto_sync_dias=$7,
                               limite_por_disparo=$8
         WHERE id=$1 RETURNING id, nome, descricao, auto_sync, auto_sync_motivos, auto_sync_dias, limite_por_disparo`,
        [id, nome, descricao, conta_id, auto_sync, auto_sync_motivos, auto_sync_dias, limite_por_disparo]
      );
      if (!upd.rowCount) return reply.code(404).send({ ok: false, erro: 'base nao encontrada' });
      return { ok: true, base: upd.rows[0] };
    }
    try {
      const ins = await query(
        `INSERT INTO chat_bases (nome, descricao, conta_id, criado_por,
                                 auto_sync, auto_sync_motivos, auto_sync_dias,
                                 limite_por_disparo)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING id, nome, descricao, conta_id, auto_sync, auto_sync_motivos, auto_sync_dias, limite_por_disparo`,
        [nome, descricao, conta_id, criado_por, auto_sync, auto_sync_motivos, auto_sync_dias, limite_por_disparo]
      );
      return { ok: true, base: ins.rows[0] };
    } catch (e) {
      if (String(e.message || '').includes('duplicate key')) {
        return reply.code(400).send({ ok: false, erro: 'Já existe uma base com esse nome' });
      }
      reply.code(500);
      return { ok: false, erro: e.message };
    }
  });

  // POST /webhook/chat-base-delete → exclui base (cascade nos leads)
  fastify.post('/webhook/chat-base-delete', async (req, reply) => {
    if (!exigeAdmin(req, reply)) return;
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'sem DB' });
    await ensureSchema();
    const id = Number((req.body || {}).id);
    if (!id) return reply.code(400).send({ ok: false, erro: 'id obrigatorio' });
    const r = await query(`DELETE FROM chat_bases WHERE id=$1 RETURNING id`, [id]);
    if (!r.rowCount) return reply.code(404).send({ ok: false, erro: 'nao encontrada' });
    return { ok: true };
  });

  // POST /webhook/chat-base-upload → adiciona leads a uma base
  //   body: { base_id, leads:[{telefone, nome, extra_vars?}] }
  //   ou:   { base_id, texto: "nome;telefone\n..." } (CSV com ; ou ,)
  fastify.post('/webhook/chat-base-upload', async (req, reply) => {
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'sem DB' });
    await ensureSchema();
    const b = req.body || {};
    const base_id = Number(b.base_id);
    if (!base_id) return reply.code(400).send({ ok: false, erro: 'base_id obrigatorio' });
    // Confere que a base existe
    const ok = await query(`SELECT id FROM chat_bases WHERE id=$1`, [base_id]);
    if (!ok.rowCount) return reply.code(404).send({ ok: false, erro: 'base nao encontrada' });

    // Normaliza entrada em array
    let leads = [];
    if (Array.isArray(b.leads)) {
      leads = b.leads;
    } else if (b.texto) {
      const linhas = String(b.texto).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      for (const ln of linhas) {
        // separa por ; , ou tab — detecta se o 1º campo é nome ou telefone
        const partes = ln.split(/[;,\t]/).map(s => s.trim()).filter(Boolean);
        if (!partes.length) continue;
        let tel = '', nome = '';
        // Se só tem 1 campo → é telefone
        if (partes.length === 1) {
          tel = partes[0];
        } else {
          // Dois+ campos: procura o que parece telefone
          const telIdx = partes.findIndex(p => /^\+?\d[\d\s\-()]{7,}$/.test(p));
          if (telIdx >= 0) {
            tel = partes[telIdx];
            nome = partes.filter((_, i) => i !== telIdx).join(' ');
          } else {
            // Formato "nome;telefone" clássico
            nome = partes[0];
            tel = partes[1];
          }
        }
        leads.push({ telefone: tel, nome });
      }
    }

    // Normaliza e dedup
    const seen = new Set();
    const prontos = [];
    for (const l of leads) {
      const tel = normPhone(l?.telefone);
      if (!tel) continue;
      if (seen.has(tel)) continue;
      seen.add(tel);
      prontos.push({
        telefone: tel,
        nome: String(l?.nome || '').substring(0, 120),
        extra_vars: Array.isArray(l?.extra_vars) ? l.extra_vars : [],
      });
    }
    if (!prontos.length) return reply.code(400).send({ ok: false, erro: 'nenhum telefone valido' });

    // Flags de dedup entre bases / contra chat
    const dedup_outras_bases = !!b.dedup_outras_bases; // pula se o telefone já está em qualquer outra base
    const dedup_com_chat     = !!b.dedup_com_chat;     // pula se o telefone já tem msg em chat_mensagens
    const dedup_conta_id     = String(b.dedup_conta_id || '').trim(); // conta p/ checar chat (opcional, '' = todas)

    let filtrados = prontos.slice();
    let pulados_outras_bases = 0;
    let pulados_com_chat = 0;

    if (dedup_outras_bases && filtrados.length) {
      const telsIn = filtrados.map(p => p.telefone);
      const r = await query(
        `SELECT DISTINCT telefone
           FROM chat_bases_leads
          WHERE base_id <> $1
            AND telefone = ANY($2::text[])`,
        [base_id, telsIn]
      );
      const emOutras = new Set(r.rows.map(x => String(x.telefone)));
      const antes = filtrados.length;
      filtrados = filtrados.filter(p => !emOutras.has(p.telefone));
      pulados_outras_bases = antes - filtrados.length;
    }

    if (dedup_com_chat && filtrados.length) {
      const telsIn = filtrados.map(p => p.telefone);
      // chat_mensagens guarda telefone sem o 55 em alguns casos, com 55 em outros.
      // Normaliza ambos os lados: compara os 11 últimos dígitos.
      const sql = dedup_conta_id
        ? `SELECT DISTINCT RIGHT(regexp_replace(telefone,'\\D','','g'), 11) AS t11
             FROM chat_mensagens
            WHERE conta_id = $2
              AND RIGHT(regexp_replace(telefone,'\\D','','g'), 11) = ANY($1::text[])`
        : `SELECT DISTINCT RIGHT(regexp_replace(telefone,'\\D','','g'), 11) AS t11
             FROM chat_mensagens
            WHERE RIGHT(regexp_replace(telefone,'\\D','','g'), 11) = ANY($1::text[])`;
      const telsIn11 = telsIn.map(t => t.slice(-11));
      const params = dedup_conta_id ? [telsIn11, dedup_conta_id] : [telsIn11];
      const r = await query(sql, params);
      const comChat = new Set(r.rows.map(x => String(x.t11)));
      const antes = filtrados.length;
      filtrados = filtrados.filter(p => !comChat.has(p.telefone.slice(-11)));
      pulados_com_chat = antes - filtrados.length;
    }

    if (!filtrados.length) {
      return {
        ok: true,
        adicionados: 0,
        duplicados_ignorados: 0,
        pulados_outras_bases,
        pulados_com_chat,
        recebidos: leads.length,
        invalidos: leads.length - prontos.length,
      };
    }

    // Bulk insert via unnest, ON CONFLICT DO NOTHING pra dedup dentro da base
    const tels = filtrados.map(p => p.telefone);
    const nomes = filtrados.map(p => p.nome);
    const extras = filtrados.map(p => JSON.stringify(p.extra_vars));
    const ins = await query(
      `INSERT INTO chat_bases_leads (base_id, telefone, nome, extra_vars)
       SELECT $1, t, n, e::jsonb
         FROM unnest($2::text[], $3::text[], $4::text[]) AS u(t,n,e)
       ON CONFLICT (base_id, telefone) DO NOTHING
       RETURNING id`,
      [base_id, tels, nomes, extras]
    );
    return {
      ok: true,
      adicionados: ins.rowCount,
      duplicados_ignorados: filtrados.length - ins.rowCount, // já existiam NESSA base
      pulados_outras_bases,
      pulados_com_chat,
      recebidos: leads.length,
      invalidos: leads.length - prontos.length,
    };
  });

  // GET /webhook/chat-base-leads?base_id=X&estado=disponivel|consumido|todos&limit&offset
  fastify.get('/webhook/chat-base-leads', async (req, reply) => {
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'sem DB' });
    await ensureSchema();
    const base_id = Number(req.query?.base_id);
    if (!base_id) return reply.code(400).send({ ok: false, erro: 'base_id obrigatorio' });
    const estado = String(req.query?.estado || 'todos').toLowerCase();
    const limit = Math.min(parseInt(req.query?.limit || '200') || 200, 1000);
    const offset = Math.max(parseInt(req.query?.offset || '0') || 0, 0);
    const where = ['base_id = $1'];
    const params = [base_id];
    if (estado === 'disponivel') where.push('consumido_em IS NULL');
    else if (estado === 'consumido') where.push('consumido_em IS NOT NULL');
    params.push(limit); params.push(offset);
    const r = await query(
      `SELECT id, telefone, nome, extra_vars, criado_em, consumido_em, consumido_por, campanha_codigo
         FROM chat_bases_leads
        WHERE ${where.join(' AND ')}
     ORDER BY consumido_em NULLS FIRST, id ASC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return { ok: true, leads: r.rows };
  });

  // POST /webhook/chat-base-disparar
  //   body: {
  //     base_id, quantidade, usuario, conta_id,
  //     template_name, template_language?, template_body_text?, template_body_vars?,
  //     nome_campanha?, pular_existentes?
  //   }
  //
  //   Modo FECHADO: dono = <usuario> (pesca_consultor). O próprio consultor
  //   que disparou fica como dono da conversa quando o lead responder.
  fastify.post('/webhook/chat-base-disparar', async (req, reply) => {
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'sem DB' });
    await ensureSchema();
    const b = req.body || {};
    const base_id = Number(b.base_id);
    const usuario = String(b.usuario || '').trim().toLowerCase();
    const conta_id = String(b.conta_id || '').trim();
    const template_name = String(b.template_name || '').trim();
    let quantidade = Math.max(parseInt(b.quantidade || '0') || 0, 1);
    quantidade = Math.min(quantidade, LIMITE_POR_DISPARO);

    if (!base_id) return reply.code(400).send({ ok: false, erro: 'base_id obrigatorio' });
    if (!usuario) return reply.code(400).send({ ok: false, erro: 'usuario obrigatorio' });
    if (!conta_id) return reply.code(400).send({ ok: false, erro: 'conta_id obrigatorio' });
    if (!template_name) return reply.code(400).send({ ok: false, erro: 'template_name obrigatorio' });

    // Respeita limite_por_disparo da base (se > 0, sobrepõe o teto global)
    const limBase = await query(
      `SELECT COALESCE(limite_por_disparo, 0) AS lim FROM chat_bases WHERE id=$1`,
      [base_id]
    );
    const limiteBase = limBase.rows[0] ? Number(limBase.rows[0].lim) : 0;
    if (limiteBase > 0 && quantidade > limiteBase) {
      quantidade = limiteBase;
    }

    // 1) Reserva N leads disponíveis — SELECT ... FOR UPDATE SKIP LOCKED
    //    + marca consumido_em pra bloquear outros disparos concorrentes.
    //    Devolve os leads reservados.
    const reserva = await query(
      `WITH alvo AS (
         SELECT l.id FROM chat_bases_leads l
          WHERE l.base_id = $1
            AND l.consumido_em IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM chat_alunos_matriculados am
               WHERE am.telefone = l.telefone
            )
          ORDER BY l.id ASC
          LIMIT $2
          FOR UPDATE SKIP LOCKED
       )
       UPDATE chat_bases_leads
          SET consumido_em = NOW(),
              consumido_por = $3
        WHERE id IN (SELECT id FROM alvo)
       RETURNING id, telefone, nome, extra_vars`,
      [base_id, quantidade, usuario]
    );

    const reservados = reserva.rows || [];
    if (!reservados.length) {
      return reply.code(400).send({ ok: false, erro: 'nao ha leads disponiveis nessa base' });
    }

    // 2) Monta destinatarios e dispara via handleDisparoCriar (reuso total)
    const destinatarios = reservados.map(r => ({
      telefone: String(r.telefone),
      nome: r.nome || '',
      extra_vars: Array.isArray(r.extra_vars) ? r.extra_vars : [],
    }));

    const baseInfo = await query(`SELECT nome FROM chat_bases WHERE id=$1`, [base_id]);
    const baseNome = baseInfo.rows[0]?.nome || ('base_' + base_id);
    const nome_campanha = String(b.nome_campanha || '').trim() ||
      `Base: ${baseNome} — ${new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`;

    // Regra de distribuição:
    //  - admin dispara → pode escolher distribuir_para:
    //      '' (padrão)       → fila round-robin
    //      '<username>'      → consultor específico (fechado nele)
    //      'grupo:<id>'      → grupo de atendimento (pesca)
    //  - consultor dispara → dono=<usuario> (modo FECHADO: ele mesmo vira dono)
    const distribPara = String(b.distribuir_para || '').trim().toLowerCase();
    const donoFinal = (usuario === 'admin') ? distribPara : usuario;

    const fakeReq = {
      body: {
        conta_id,
        nome: nome_campanha.substring(0, 120),
        template_name,
        template_language: String(b.template_language || 'pt_BR'),
        template_body_vars: Array.isArray(b.template_body_vars) ? b.template_body_vars : [],
        template_body_text: String(b.template_body_text || ''),
        quando_agendar: null,
        atendente: usuario,
        usuario,
        dono: donoFinal, // admin → fila padrão; consultor → fechado em si
        pular_existentes: !!b.pular_existentes,
        destinatarios,
      }
    };
    let resposta = null;
    const fakeReply = {
      code: (n) => ({ send: (payload) => { resposta = { _status: n, ...payload }; return fakeReply; } }),
      send: (payload) => { resposta = payload; return fakeReply; },
    };
    try {
      const out = await handleDisparoCriar(fakeReq, fakeReply);
      const r = out || resposta || {};
      if (r.ok === false) {
        // Dispensa reserva — devolve os leads pra base
        await query(
          `UPDATE chat_bases_leads
              SET consumido_em = NULL, consumido_por = NULL, campanha_codigo = NULL
            WHERE id = ANY($1::bigint[])`,
          [reservados.map(x => x.id)]
        );
        reply.code(r._status || 400);
        return { ok: false, erro: r.erro || 'disparo falhou', reservados_devolvidos: reservados.length };
      }
      // 3) Marca o codigo da campanha nos leads reservados
      if (r.campanha_codigo) {
        await query(
          `UPDATE chat_bases_leads SET campanha_codigo = $2 WHERE id = ANY($1::bigint[])`,
          [reservados.map(x => x.id), r.campanha_codigo]
        );
      }
      return {
        ok: true,
        base_id,
        base_nome: baseNome,
        quantidade_reservada: reservados.length,
        campanha_codigo: r.campanha_codigo,
        total_msgs: r.total_msgs,
        dedup_removidos: r.dedup_removidos,
        pulados_existentes: r.pulados_existentes,
        enqueued: r.enqueued,
      };
    } catch (err) {
      // Falha → devolve leads pra base
      await query(
        `UPDATE chat_bases_leads
            SET consumido_em = NULL, consumido_por = NULL, campanha_codigo = NULL
          WHERE id = ANY($1::bigint[])`,
        [reservados.map(x => x.id)]
      ).catch(() => {});
      reply.code(500);
      return { ok: false, erro: err.message, reservados_devolvidos: reservados.length };
    }
  });

  // GET /webhook/chat-base-historico?base_id=X → últimos disparos dessa base
  fastify.get('/webhook/chat-base-historico', async (req, reply) => {
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'sem DB' });
    await ensureSchema();
    const base_id = Number(req.query?.base_id);
    if (!base_id) return reply.code(400).send({ ok: false, erro: 'base_id obrigatorio' });
    const r = await query(
      `SELECT l.campanha_codigo,
              c.nome                                     AS campanha_nome,
              c.conta_id,
              c.template_name,
              c.status,
              c.total_msgs, c.enviadas, c.falharam,
              c.criado_em,
              MIN(l.consumido_por)                       AS disparado_por,
              COUNT(*)::INT                              AS leads_do_lote
         FROM chat_bases_leads l
    LEFT JOIN chat_disparos c ON c.codigo = l.campanha_codigo
        WHERE l.base_id = $1 AND l.campanha_codigo IS NOT NULL
     GROUP BY l.campanha_codigo, c.nome, c.conta_id, c.template_name, c.status,
              c.total_msgs, c.enviadas, c.falharam, c.criado_em
     ORDER BY c.criado_em DESC NULLS LAST
        LIMIT 100`,
      [base_id]
    );
    return { ok: true, disparos: r.rows };
  });

  // GET /webhook/chat-base-performance?base_id=X → leads dessa base que viraram matricula
  //   cruza chat_bases_leads × chat_alunos_matriculados por telefone
  //   devolve nome, telefone, curso, polo, consultor (quem disparou), quando
  fastify.get('/webhook/chat-base-performance', async (req, reply) => {
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'sem DB' });
    await ensureSchema();
    const base_id = Number(req.query?.base_id);
    if (!base_id) return reply.code(400).send({ ok: false, erro: 'base_id obrigatorio' });
    const r = await query(
      `WITH dono AS (
         SELECT DISTINCT ON (telefone) telefone, LOWER(atendente) AS atendente
           FROM chat_conversa_dono
          ORDER BY telefone, atribuido_em DESC NULLS LAST
       )
       SELECT l.telefone,
              COALESCE(NULLIF(am.nome,''), NULLIF(l.nome,''), '') AS nome,
              am.curso,
              am.polo,
              am.atualizado_em,
              -- consultor = dono atual da conversa (fecho); se não, quem disparou
              COALESCE(
                NULLIF(d.atendente, ''),
                NULLIF(LOWER(l.consumido_por), '')
              ) AS consultor,
              l.consumido_por AS disparou,
              l.campanha_codigo,
              l.consumido_em
         FROM chat_bases_leads l
         JOIN chat_alunos_matriculados am ON am.telefone = l.telefone
    LEFT JOIN dono d ON d.telefone = l.telefone
        WHERE l.base_id = $1
     ORDER BY am.atualizado_em DESC NULLS LAST, l.consumido_em DESC NULLS LAST
        LIMIT 2000`,
      [base_id]
    );
    // Ranking de consultores dessa base
    //   Regra: quem FECHOU a conversa (dono atual em chat_conversa_dono),
    //   não quem só disparou. Fallback: consumido_por se não houver dono.
    //   Ignora 'admin' e vazio.
    const rk = await query(
      `WITH dono AS (
         SELECT DISTINCT ON (telefone) telefone, LOWER(atendente) AS atendente
           FROM chat_conversa_dono
          ORDER BY telefone, atribuido_em DESC NULLS LAST
       )
       SELECT COALESCE(
                NULLIF(d.atendente, ''),
                NULLIF(LOWER(l.consumido_por), '')
              ) AS consultor,
              COUNT(DISTINCT l.telefone)::INT AS matriculas
         FROM chat_bases_leads l
         JOIN chat_alunos_matriculados am ON am.telefone = l.telefone
    LEFT JOIN dono d ON d.telefone = l.telefone
        WHERE l.base_id = $1
     GROUP BY COALESCE(NULLIF(d.atendente,''), NULLIF(LOWER(l.consumido_por),''))
       HAVING COALESCE(NULLIF(d.atendente,''), NULLIF(LOWER(l.consumido_por),'')) IS NOT NULL
          AND COALESCE(NULLIF(d.atendente,''), NULLIF(LOWER(l.consumido_por),'')) != 'admin'
     ORDER BY matriculas DESC
        LIMIT 20`,
      [base_id]
    );
    return { ok: true, alunos: r.rows, total: r.rowCount, ranking: rk.rows };
  });

  // GET /webhook/chat-bases-ranking-geral → visão geral de todas bases
  //   devolve: total geral, ranking consultores, lista de bases c/ matriculas
  fastify.get('/webhook/chat-bases-ranking-geral', async (req, reply) => {
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'sem DB' });
    await ensureSchema();
    const usuario = String(req.query?.usuario || '').trim().toLowerCase();
    const ehAdmin = String(req.query?.admin || '') === '1';
    const filtroDono = ehAdmin ? '' : `AND LOWER(COALESCE(b.criado_por,''))=$1`;
    const params = ehAdmin ? [] : [usuario];

    // Regra: dono atual da conversa (quem fechou), não quem disparou.
    // Fallback: consumido_por. Ignora 'admin' e vazio.
    const geral = await query(
      `WITH dono AS (
         SELECT DISTINCT ON (telefone) telefone, LOWER(atendente) AS atendente
           FROM chat_conversa_dono
          ORDER BY telefone, atribuido_em DESC NULLS LAST
       )
       SELECT COALESCE(
                NULLIF(d.atendente, ''),
                NULLIF(LOWER(l.consumido_por), '')
              ) AS consultor,
              COUNT(DISTINCT l.telefone)::INT AS matriculas
         FROM chat_bases_leads l
         JOIN chat_alunos_matriculados am ON am.telefone = l.telefone
         JOIN chat_bases b ON b.id = l.base_id
    LEFT JOIN dono d ON d.telefone = l.telefone
        WHERE 1=1 ${filtroDono}
     GROUP BY COALESCE(NULLIF(d.atendente,''), NULLIF(LOWER(l.consumido_por),''))
       HAVING COALESCE(NULLIF(d.atendente,''), NULLIF(LOWER(l.consumido_por),'')) IS NOT NULL
          AND COALESCE(NULLIF(d.atendente,''), NULLIF(LOWER(l.consumido_por),'')) != 'admin'
     ORDER BY matriculas DESC
        LIMIT 30`,
      params
    );

    const bases = await query(
      `SELECT b.id, b.nome, b.criado_por AS dono,
              (SELECT COUNT(*)::INT FROM chat_bases_leads WHERE base_id=b.id) AS total,
              COALESCE((
                SELECT COUNT(DISTINCT l2.telefone)
                  FROM chat_bases_leads l2
                  JOIN chat_alunos_matriculados am ON am.telefone = l2.telefone
                 WHERE l2.base_id = b.id
              ), 0)::INT AS matriculas
         FROM chat_bases b
        WHERE 1=1 ${filtroDono}
     ORDER BY matriculas DESC, b.id DESC
        LIMIT 500`,
      params
    );

    const totalMatriculas = (geral.rows || []).reduce((s, r) => s + (r.matriculas || 0), 0);
    return {
      ok: true,
      total_matriculas: totalMatriculas,
      ranking: geral.rows,
      bases: bases.rows
    };
  });

  // POST /webhook/chat-base-resetar-consumidos
  //   body: { base_id, usuario? } → libera TODOS os consumidos (admin)
  //   ou {base_id, campanha_codigo} → libera só os de uma campanha
  fastify.post('/webhook/chat-base-resetar-consumidos', async (req, reply) => {
    if (!exigeAdmin(req, reply)) return;
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'sem DB' });
    await ensureSchema();
    const b = req.body || {};
    const base_id = Number(b.base_id);
    if (!base_id) return reply.code(400).send({ ok: false, erro: 'base_id obrigatorio' });
    const campanha = String(b.campanha_codigo || '').trim();
    let r;
    if (campanha) {
      r = await query(
        `UPDATE chat_bases_leads
            SET consumido_em=NULL, consumido_por=NULL, campanha_codigo=NULL
          WHERE base_id=$1 AND campanha_codigo=$2
       RETURNING id`,
        [base_id, campanha]
      );
    } else {
      r = await query(
        `UPDATE chat_bases_leads
            SET consumido_em=NULL, consumido_por=NULL, campanha_codigo=NULL
          WHERE base_id=$1 AND consumido_em IS NOT NULL
       RETURNING id`,
        [base_id]
      );
    }
    return { ok: true, liberados: r.rowCount };
  });

  // POST /webhook/chat-base-leads-remover — tira leads específicos da base
  fastify.post('/webhook/chat-base-leads-remover', async (req, reply) => {
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'sem DB' });
    await ensureSchema();
    const b = req.body || {};
    const base_id = Number(b.base_id);
    const ids = Array.isArray(b.ids) ? b.ids.map(Number).filter(Boolean) : [];
    if (!base_id || !ids.length) return reply.code(400).send({ ok: false, erro: 'base_id e ids obrigatorios' });
    const r = await query(
      `DELETE FROM chat_bases_leads WHERE base_id=$1 AND id = ANY($2::bigint[]) RETURNING id`,
      [base_id, ids]
    );
    return { ok: true, removidos: r.rowCount };
  });

  // POST /webhook/chat-base-sync-now → força sync da base automática
  fastify.post('/webhook/chat-base-sync-now', async (req, reply) => {
    if (!exigeAdmin(req, reply)) return;
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'sem DB' });
    await ensureSchema();
    const base_id = Number((req.body || {}).id);
    if (!base_id) return reply.code(400).send({ ok: false, erro: 'id obrigatorio' });
    const r = await query(
      `SELECT id, nome, auto_sync, auto_sync_motivos, auto_sync_dias FROM chat_bases WHERE id=$1`,
      [base_id]
    );
    if (!r.rowCount) return reply.code(404).send({ ok: false, erro: 'base nao encontrada' });
    const base = r.rows[0];
    if (!base.auto_sync) return reply.code(400).send({ ok: false, erro: 'Essa base nao e automatica' });
    try {
      const n = await syncBaseAutomatica(base);
      return { ok: true, adicionados: n };
    } catch (e) {
      reply.code(500);
      return { ok: false, erro: e.message };
    }
  });

  // GET /webhook/chat-finalizados-por-motivo
  // Conta conversas finalizadas por motivo (útil pra decidir quais ativar na base auto)
  fastify.get('/webhook/chat-finalizados-por-motivo', async (req, reply) => {
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'sem DB' });
    try {
      const r = await query(`
        SELECT COALESCE(cd.motivo_fechamento,'') AS codigo,
               COALESCE(mf.nome, cd.motivo_fechamento, '(sem motivo)') AS nome,
               COUNT(*)::INT AS total,
               COUNT(*) FILTER (WHERE cd.finalizada_em >= NOW() - INTERVAL '90 days')::INT  AS ultimos_90,
               COUNT(*) FILTER (WHERE cd.finalizada_em >= NOW() - INTERVAL '30 days')::INT  AS ultimos_30,
               COUNT(*) FILTER (WHERE cd.finalizada_em >= NOW() - INTERVAL '7 days')::INT   AS ultimos_7,
               COUNT(*) FILTER (WHERE cd.finalizada_em >= NOW() - INTERVAL '1 day')::INT    AS ultimas_24h
          FROM chat_conversa_dono cd
     LEFT JOIN chat_motivos_fechamento mf ON mf.codigo = cd.motivo_fechamento
         WHERE cd.finalizada = true
      GROUP BY cd.motivo_fechamento, mf.nome
      ORDER BY total DESC
      `);
      const total_geral = r.rows.reduce((s,x) => s + (x.total||0), 0);
      return { ok: true, total_geral, motivos: r.rows };
    } catch (e) {
      reply.code(500);
      return { ok: false, erro: e.message };
    }
  });

  // POST /webhook/chat-base-sync-externo
  // Recebe lista de telefones de uma fonte externa (ex: n8n puxando da Treble)
  // e insere na base com ON CONFLICT DO NOTHING.
  // Body: { base_id, telefones: ["5511...", ...], token?: "X" }
  // Se BASE_SYNC_TOKEN estiver setado no env, exige token igual.
  fastify.post('/webhook/chat-base-sync-externo', async (req, reply) => {
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'sem DB' });
    await ensureSchema();
    const b = req.body || {};
    const tokenEsperado = String(process.env.BASE_SYNC_TOKEN || '').trim();
    if (tokenEsperado && String(b.token||'').trim() !== tokenEsperado) {
      return reply.code(401).send({ ok: false, erro: 'token invalido' });
    }
    const base_id = Number(b.base_id);
    if (!base_id) return reply.code(400).send({ ok: false, erro: 'base_id obrigatorio' });
    // Confere base
    const ok = await query(`SELECT id FROM chat_bases WHERE id=$1`, [base_id]);
    if (!ok.rowCount) return reply.code(404).send({ ok: false, erro: 'base nao encontrada' });
    const raw = Array.isArray(b.telefones) ? b.telefones : [];
    if (!raw.length) return reply.code(400).send({ ok: false, erro: 'nenhum telefone' });
    // Normaliza (55+DDD+numero)
    const tels = [];
    const seen = new Set();
    for (const t of raw) {
      let d = String(t||'').replace(/\D/g,'');
      if (!d) continue;
      if (d.length === 10 || d.length === 11) d = '55' + d;
      if (d.length < 12 || d.length > 15) continue;
      if (seen.has(d)) continue;
      seen.add(d);
      tels.push(d);
    }
    if (!tels.length) return reply.code(400).send({ ok: false, erro: 'nenhum telefone valido' });
    // INSERT em lotes de 5000
    const BATCH = 5000;
    let add = 0;
    for (let i = 0; i < tels.length; i += BATCH) {
      const ins = await query(
        `INSERT INTO chat_bases_leads (base_id, telefone, nome)
         SELECT $1, UNNEST($2::text[]), ''
         ON CONFLICT (base_id, telefone) DO NOTHING
         RETURNING id`,
        [base_id, tels.slice(i, i + BATCH)]
      );
      add += ins.rowCount || 0;
    }
    await query(
      `UPDATE chat_bases SET auto_sync_em = NOW(),
                             auto_sync_total = COALESCE(auto_sync_total,0) + $2
       WHERE id = $1`,
      [base_id, add]
    ).catch(() => {});
    return { ok: true, recebidos: raw.length, validos: tels.length, adicionados: add };
  });

  // GET /webhook/chat-treble-tags-list
  // Lista tags da Treble com contagem de chats finalizados (via ClickHouse)
  fastify.get('/webhook/chat-treble-tags-list', async (req, reply) => {
    if (!trebleConfigurada()) {
      reply.code(503);
      return { ok: false, erro: 'Credencial Treble nao configurada no backend (TREBLE_HOST/USER/KEY)' };
    }
    try {
      const tags = await trebleListarTags();
      const total_geral = tags.reduce((s,x) => s + (x.total||0), 0);
      return { ok: true, total_geral, tags };
    } catch (e) {
      reply.code(500);
      return { ok: false, erro: e.message };
    }
  });
}

// ===================================================================
// Treble ClickHouse — credenciais (env) + helper de POST
// ===================================================================
const TREBLE = {
  host: process.env.TREBLE_HOST || '',
  user: process.env.TREBLE_USER || '',
  key:  process.env.TREBLE_KEY  || '',
  db:   process.env.TREBLE_DB   || 'treble_client_analytics',
};

export function trebleConfigurada() {
  return !!(TREBLE.host && TREBLE.user && TREBLE.key);
}

async function trebleQuery(sql) {
  if (!trebleConfigurada()) {
    throw new Error('Credencial Treble nao configurada (env TREBLE_HOST/USER/KEY)');
  }
  const url = `https://${TREBLE.host}:8443/?database=${encodeURIComponent(TREBLE.db)}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'X-ClickHouse-User': TREBLE.user,
      'X-ClickHouse-Key':  TREBLE.key,
      'Content-Type':      'text/plain',
    },
    body: sql,
  });
  const txt = await resp.text();
  if (!resp.ok) throw new Error('Treble HTTP ' + resp.status + ': ' + txt.slice(0, 300));
  let j; try { j = JSON.parse(txt); } catch (_) { throw new Error('Treble resposta nao-JSON: ' + txt.slice(0, 200)); }
  return j;
}

// Puxa lista de tags da Treble (com contagem), ordenada por volume
export async function trebleListarTags() {
  const sql = `
    SELECT tag_name AS nome,
           count(*) AS total,
           countIf(finished_at >= now() - INTERVAL 90 DAY) AS ultimos_90,
           countIf(finished_at >= now() - INTERVAL 30 DAY) AS ultimos_30,
           countIf(finished_at >= now() - INTERVAL 7  DAY) AS ultimos_7,
           countIf(finished_at >= now() - INTERVAL 1  DAY) AS ultimas_24h
    FROM fact_agent_conversations
    WHERE status = 'finished'
      AND tag_name <> ''
      AND tag_name IS NOT NULL
    GROUP BY tag_name
    ORDER BY total DESC
    FORMAT JSON
  `;
  const r = await trebleQuery(sql);
  const linhas = Array.isArray(r.data) ? r.data : [];
  return linhas.map(x => ({
    nome: String(x.nome || ''),
    total: Number(x.total || 0),
    ultimos_90: Number(x.ultimos_90 || 0),
    ultimos_30: Number(x.ultimos_30 || 0),
    ultimos_7: Number(x.ultimos_7 || 0),
    ultimas_24h: Number(x.ultimas_24h || 0),
  }));
}

// Puxa telefones de chats finalizados com tag em ANY(tags) na janela de dias (0 = sempre)
export async function syncBaseTreble(base) {
  const tags = Array.isArray(base.auto_sync_motivos) ? base.auto_sync_motivos.filter(Boolean) : [];
  if (!tags.length) return 0;
  const diasRaw = Number(base.auto_sync_dias);
  const semLimite = !diasRaw || diasRaw <= 0;
  const dias = semLimite ? 0 : Math.max(1, Math.min(3650, diasRaw));
  // Escapa aspas simples nas tags
  const tagsSql = tags.map(t => "'" + String(t).replace(/'/g, "''") + "'").join(',');
  const filtroData = semLimite ? '' : `AND finished_at >= now() - INTERVAL ${dias} DAY`;
  const sql = `
    SELECT DISTINCT toString(contact_wa_id) AS telefone
    FROM fact_agent_conversations
    WHERE status = 'finished'
      AND tag_name IN (${tagsSql})
      AND contact_wa_id IS NOT NULL
      ${filtroData}
    FORMAT JSON
  `;
  const r = await trebleQuery(sql);
  const linhas = Array.isArray(r.data) ? r.data : [];
  // Normaliza telefone igual normPhone (55+DDD+numero)
  const telefones = [];
  for (const x of linhas) {
    let tel = String(x.telefone || '').replace(/\D/g, '');
    if (!tel) continue;
    if (tel.length === 10 || tel.length === 11) tel = '55' + tel;
    if (tel.length < 12 || tel.length > 15) continue;
    telefones.push(tel);
  }
  if (!telefones.length) return 0;
  // INSERT em lotes de 5000, com ON CONFLICT DO NOTHING
  const BATCH = 5000;
  let add = 0;
  for (let i = 0; i < telefones.length; i += BATCH) {
    const slice = telefones.slice(i, i + BATCH);
    const ins = await query(
      `INSERT INTO chat_bases_leads (base_id, telefone, nome)
       SELECT $1, UNNEST($2::text[]), ''
       ON CONFLICT (base_id, telefone) DO NOTHING
       RETURNING id`,
      [Number(base.id), slice]
    );
    add += ins.rowCount || 0;
  }
  // marca última sync
  await query(
    `UPDATE chat_bases SET auto_sync_em = NOW(),
                           auto_sync_total = COALESCE(auto_sync_total,0) + $2
     WHERE id = $1`,
    [Number(base.id), add]
  ).catch(() => {});
  return add;
}

// ===================================================================
// Sync automático — chamado por cron e por /chat-base-sync-now
// Puxa conversas finalizadas com motivos escolhidos e insere na base.
// ===================================================================
export async function syncBaseAutomatica(base) {
  if (!base || !base.auto_sync) return 0;
  // Roteia por fonte: treble_* vai pro Treble, resto segue lógica interna
  if (base.auto_sync === 'treble_finalizados' || base.auto_sync === 'treble_tags') {
    return await syncBaseTreble(base);
  }
  const motivos = Array.isArray(base.auto_sync_motivos) ? base.auto_sync_motivos.filter(Boolean) : [];
  if (!motivos.length) return 0;
  const diasRaw = Number(base.auto_sync_dias);
  // 0 (ou negativo) = SEMPRE, sem limite temporal
  const semLimite = !diasRaw || diasRaw <= 0;
  const dias = semLimite ? 0 : Math.max(1, Math.min(3650, diasRaw));
  // Pega telefones das conversas finalizadas com os motivos escolhidos, na janela.
  // Normaliza pra 55+DDD+numero (igual normPhone), aceitando casos onde o banco guarda sem 55.
  const filtroData = semLimite
    ? ''
    : `AND cd.finalizada_em >= NOW() - ($2 || ' days')::interval`;
  const sql = `
    WITH cands AS (
      SELECT DISTINCT
        CASE
          WHEN length(regexp_replace(cd.telefone,'\\D','','g')) BETWEEN 10 AND 11
            THEN '55' || regexp_replace(cd.telefone,'\\D','','g')
          ELSE regexp_replace(cd.telefone,'\\D','','g')
        END AS telefone
      FROM chat_conversa_dono cd
      WHERE cd.finalizada = true
        AND cd.motivo_fechamento = ANY($1::text[])
        ${filtroData}
    )
    INSERT INTO chat_bases_leads (base_id, telefone, nome)
    SELECT ${semLimite ? '$2' : '$3'}, c.telefone, ''
    FROM cands c
    WHERE length(c.telefone) BETWEEN 12 AND 15
    ON CONFLICT (base_id, telefone) DO NOTHING
    RETURNING id
  `;
  const params = semLimite
    ? [motivos, Number(base.id)]
    : [motivos, String(dias), Number(base.id)];
  const r = await query(sql, params);
  const add = r.rowCount || 0;
  // marca última sync
  await query(
    `UPDATE chat_bases SET auto_sync_em = NOW(),
                           auto_sync_total = COALESCE(auto_sync_total,0) + $2
     WHERE id = $1`,
    [Number(base.id), add]
  ).catch(() => {});
  return add;
}

// Cron tick: processa todas as bases automáticas ativas
export async function syncTodasBasesAutomaticas() {
  if (!hasDb()) return { ok: false, erro: 'sem DB' };
  await ensureSchema();
  const r = await query(
    `SELECT id, nome, auto_sync, auto_sync_motivos, auto_sync_dias
       FROM chat_bases
      WHERE COALESCE(auto_sync,'') <> ''`
  );
  let total = 0;
  for (const base of r.rows) {
    try {
      const n = await syncBaseAutomatica(base);
      total += n;
      if (n > 0) console.log('[bases/sync] base "' + base.nome + '" ganhou ' + n + ' lead(s)');
    } catch (err) {
      console.error('[bases/sync] falha base', base.id, err.message);
    }
  }
  return { ok: true, bases: r.rowCount, adicionados: total };
}
