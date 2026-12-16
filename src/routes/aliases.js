// Aliases /webhook/chat-* pra interceptar antes do proxy pro n8n
// Cada rota aqui substitui 1 workflow n8n equivalente, direto no pg pool (muito mais rápido)
import { query } from '../services/db.js';
import { hasDb, config } from '../config.js';
import { handleDisparoCriar, handleDisparoReenfileirar, handleDisparoCancelar, handleDisparoPausar } from './disparos.js';

function p(req, name, def = '') {
  const v = (req.body && req.body[name]) ?? req.query?.[name];
  if (v == null || v === '') return def;
  return String(v);
}

// Força conta_id se CONTA_FIXA setada (modo instância dedicada)
function forceConta(contaIdReq) {
  return config.contaFixa || contaIdReq || '';
}

// Splita conversa_id no formato "<conta_id>_<telefone>".
// conta_id pode conter underscores (meta_123456), telefone é só dígitos no final.
// GOTCHA: algumas contas tem conta_id terminando em "_" no banco, então o
// SQL (conta_id || '_' || telefone) gera "meta_..._" + "_" + "5511..." = "__5511...".
// Detecta "__" primeiro e divide por ele; cai pro _ simples no caso padrao.
function splitConversaId(req) {
  const convId = p(req, 'conversa_id');
  if (!convId) return { conta_id: null, telefone: null };
  const idxDouble = convId.lastIndexOf('__');
  if (idxDouble > 0) {
    return { conta_id: convId.substring(0, idxDouble), telefone: convId.substring(idxDouble + 2) };
  }
  const idx = convId.lastIndexOf('_');
  if (idx < 0) return { conta_id: null, telefone: null };
  return { conta_id: convId.substring(0, idx), telefone: convId.substring(idx + 1) };
}

async function withDb(reply, fn) {
  if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'sem DB' });
  try { return await fn(); }
  catch (err) { reply.code(500); return { ok: false, erro: err.message }; }
}

export default async function aliasRoutes(fastify) {
  // === chat-ping ===
  const ping = async (req, reply) => {
    return withDb(reply, async () => {
      const usuario = p(req, 'usuario');
      if (usuario) {
        await query(`UPDATE chat_atendentes SET ultimo_ping=NOW() WHERE LOWER(usuario)=LOWER($1)`, [usuario]).catch(() => {});
      }
      return { ok: true, pong: Date.now() };
    });
  };
  fastify.get('/webhook/chat-ping', ping);
  fastify.post('/webhook/chat-ping', ping);

  // === chat-link-versao-get ===
  // Retorna link forçado (empurrão de atualização). Vazio = sem empurrão.
  const linkVersaoGet = async (req, reply) => withDb(reply, async () => {
    const r = await query(
      `SELECT codigo, link, mensagem, atualizado_em FROM chat_link_versao ORDER BY atualizado_em DESC NULLS LAST LIMIT 1`
    ).catch(() => ({ rows: [] }));
    const row = r.rows[0] || {};
    return { ok: true, link: row.link || '', mensagem: row.mensagem || '', codigo: row.codigo || '' };
  });
  fastify.get('/webhook/chat-link-versao-get', linkVersaoGet);
  fastify.post('/webhook/chat-link-versao-get', linkVersaoGet);

  // === chat-contas-list ===
  // Se CONTA_FIXA setada, retorna só essa conta (modo dedicado)
  // Retorna codigo E id (alias) porque o front usa c.id
  const contasList = async (req, reply) => withDb(reply, async () => {
    const sql = config.contaFixa
      ? `SELECT codigo, codigo AS id, nome, tipo, status, config FROM chat_contas WHERE codigo=$1`
      : `SELECT codigo, codigo AS id, nome, tipo, status, config FROM chat_contas ORDER BY nome`;
    const r = await query(sql, config.contaFixa ? [config.contaFixa] : []);
    return { ok: true, contas: r.rows };
  });
  fastify.get('/webhook/chat-contas-list', contasList);
  fastify.post('/webhook/chat-contas-list', contasList);

  // === chat-atendentes-list ===
  // Retorna papel E role (alias) porque o front usa a.role mas a coluna é papel
  const atendentesList = async (req, reply) => withDb(reply, async () => {
    const r = await query(
      `SELECT usuario, nome, papel, papel AS role, ativo, contas_permitidas, foto_url, na_fila, ultimo_ping
       FROM chat_atendentes ORDER BY nome, usuario`
    );
    return { ok: true, atendentes: r.rows };
  });
  fastify.get('/webhook/chat-atendentes-list', atendentesList);
  fastify.post('/webhook/chat-atendentes-list', atendentesList);

  // === chat-motivos-list ===
  const motivosList = async (req, reply) => withDb(reply, async () => {
    const r = await query(`SELECT codigo, nome, tipo, cor, ordem FROM chat_motivos_fechamento ORDER BY ordem, nome`).catch(() => ({ rows: [] }));
    return { ok: true, motivos: r.rows };
  });
  fastify.get('/webhook/chat-motivos-list', motivosList);
  fastify.post('/webhook/chat-motivos-list', motivosList);

  // === chat-etiquetas-list ===
  const etiquetasList = async (req, reply) => withDb(reply, async () => {
    const conta_id = forceConta(p(req, 'conta_id'));
    const sql = conta_id && conta_id !== '__all__'
      ? `SELECT DISTINCT etiqueta FROM chat_conversa_etiquetas WHERE conta_id=$1 ORDER BY etiqueta`
      : `SELECT DISTINCT etiqueta FROM chat_conversa_etiquetas ORDER BY etiqueta`;
    const r = await query(sql, conta_id && conta_id !== '__all__' ? [conta_id] : []);
    return { ok: true, etiquetas: r.rows.map(x => x.etiqueta) };
  });
  fastify.get('/webhook/chat-etiquetas-list', etiquetasList);
  fastify.post('/webhook/chat-etiquetas-list', etiquetasList);

  // === chat-respostas-list ===
  // Filtra: usuário SUPER (contas_permitidas=['*']) vê tudo;
  // demais veem só as próprias + de quem compartilha conta (interseção de contas_permitidas).
  const respostasList = async (req, reply) => withDb(reply, async () => {
    const usuario = p(req, 'usuario').toLowerCase();
    if (!usuario) {
      const r = await query(`SELECT * FROM chat_respostas_rapidas WHERE ativo=true ORDER BY atalho`).catch(() => ({ rows: [] }));
      return { ok: true, respostas: r.rows };
    }
    const meRes = await query(
      `SELECT papel, contas_permitidas FROM chat_atendentes WHERE LOWER(usuario)=LOWER($1) LIMIT 1`,
      [usuario]
    );
    const me = meRes.rows[0];
    const minhasContas = Array.isArray(me?.contas_permitidas) ? me.contas_permitidas : [];
    const isSuper = minhasContas.includes('*');
    if (isSuper) {
      const r = await query(`SELECT * FROM chat_respostas_rapidas WHERE ativo=true ORDER BY atalho`);
      return { ok: true, respostas: r.rows };
    }
    const r = await query(
      `SELECT r.* FROM chat_respostas_rapidas r
       LEFT JOIN chat_atendentes a ON LOWER(a.usuario)=LOWER(r.atendente)
       WHERE r.ativo=true
         AND (
           LOWER(r.atendente)=LOWER($1)
           OR '*' = ANY(COALESCE(a.contas_permitidas, ARRAY[]::text[]))
           OR a.contas_permitidas && $2::text[]
         )
       ORDER BY r.atalho`,
      [usuario, minhasContas]
    );
    return { ok: true, respostas: r.rows };
  });
  fastify.get('/webhook/chat-respostas-list', respostasList);
  fastify.post('/webhook/chat-respostas-list', respostasList);

  // === chat-retorno-list ===
  // Retorna com nomes que o front espera: codigo, quando, observacao, venceu.
  // Autodetect: tabela pode ter colunas 'quando'/'observacao' OU 'agendado_para'/'nota'.
  let _retornosCols = null;
  async function detectarColsRetornos() {
    if (_retornosCols) return _retornosCols;
    const r = await query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name='chat_retornos_agendados'
    `).catch(() => ({ rows: [] }));
    const cols = new Set(r.rows.map(x => x.column_name));
    _retornosCols = {
      data: cols.has('quando') ? 'quando' : (cols.has('agendado_para') ? 'agendado_para' : null),
      nota: cols.has('observacao') ? 'observacao' : (cols.has('nota') ? 'nota' : null),
      codigo: cols.has('codigo'),
    };
    return _retornosCols;
  }
  const retornoList = async (req, reply) => withDb(reply, async () => {
    const usuario = p(req, 'usuario');
    const sc = await detectarColsRetornos();
    if (!sc.data) return { ok: true, retornos: [] };
    // Usa codigo direto se existir; se nao, tenta id (tabela pode ter um ou outro)
    const codExpr = sc.codigo ? `codigo` : `id::text`;
    const notaExpr = sc.nota ? sc.nota : `''`;
    const sql = usuario
      ? `SELECT ${codExpr} AS codigo, conta_id, telefone, atendente,
               ${sc.data} AS quando, ${notaExpr} AS observacao,
               (${sc.data} < NOW()) AS venceu, status
         FROM chat_retornos_agendados
         WHERE (LOWER(COALESCE(atendente,''))=LOWER($1) OR COALESCE(atendente,'')='')
           AND status='pendente'
         ORDER BY ${sc.data}`
      : `SELECT ${codExpr} AS codigo, conta_id, telefone, atendente,
               ${sc.data} AS quando, ${notaExpr} AS observacao,
               (${sc.data} < NOW()) AS venceu, status
         FROM chat_retornos_agendados
         WHERE status='pendente'
         ORDER BY ${sc.data}`;
    const r = await query(sql, usuario ? [usuario] : []).catch(() => ({ rows: [] }));
    return { ok: true, retornos: r.rows };
  });
  fastify.get('/webhook/chat-retorno-list', retornoList);
  fastify.post('/webhook/chat-retorno-list', retornoList);

  // DEBUG: últimos 20 retornos (sem filtro) + schema
  fastify.get('/webhook/chat-retorno-debug', async () => {
    try {
      const cols = await query(`
        SELECT column_name, data_type FROM information_schema.columns
        WHERE table_name='chat_retornos_agendados' ORDER BY ordinal_position
      `).catch(() => ({ rows: [] }));
      const total = await query(`SELECT COUNT(*)::int AS t FROM chat_retornos_agendados`).catch(() => ({ rows: [{t:0}] }));
      // Tenta ordenar por criado_em, se nao existir cai pra codigo
      const ultimos = await query(`SELECT * FROM chat_retornos_agendados ORDER BY criado_em DESC NULLS LAST LIMIT 20`).catch(() =>
        query(`SELECT * FROM chat_retornos_agendados ORDER BY codigo DESC LIMIT 20`).catch(err => ({ rows: [], err: err.message }))
      );
      return { ok: true, schema: cols.rows, total: total.rows[0]?.t, ultimos: ultimos.rows, erro: ultimos.err };
    } catch (err) {
      return { ok: false, erro: err.message };
    }
  });

  // === chat-triagem-ativas ===
  const triagemAtivas = async (req, reply) => withDb(reply, async () => {
    const r = await query(`SELECT conta_id, telefone, status, passo_atual, atualizado_em FROM chat_triagem_sessoes WHERE status='ativa' LIMIT 1000`).catch(() => ({ rows: [] }));
    return { ok: true, sessoes: r.rows };
  });
  fastify.get('/webhook/chat-triagem-ativas', triagemAtivas);
  fastify.post('/webhook/chat-triagem-ativas', triagemAtivas);

  // chat-triagem-config-list migrado pra src/routes/triagem.js

  // === chat-manual-nos-list ===
  const manualNosList = async (req, reply) => withDb(reply, async () => {
    const r = await query(`SELECT * FROM chat_manual_nos ORDER BY ordem, titulo`).catch(() => ({ rows: [] }));
    return { ok: true, nos: r.rows };
  });
  fastify.get('/webhook/chat-manual-nos-list', manualNosList);
  fastify.post('/webhook/chat-manual-nos-list', manualNosList);

  // === chat-manual-estado-get ===
  const manualEstadoGet = async (req, reply) => withDb(reply, async () => {
    const usuario = p(req, 'usuario');
    const r = await query(`SELECT * FROM chat_manual_estado WHERE LOWER(usuario)=LOWER($1) LIMIT 1`, [usuario]).catch(() => ({ rows: [] }));
    return { ok: true, estado: r.rows[0] || null };
  });
  fastify.get('/webhook/chat-manual-estado-get', manualEstadoGet);
  fastify.post('/webhook/chat-manual-estado-get', manualEstadoGet);

  // === chat-permissoes-list/save ===
  // Schema: chat_permissoes_config(chave PK, valor jsonb) — chave='features_user' = global
  //         chat_user_permissoes(usuario PK, permissoes jsonb) — override por usuario
  let _permTablesOk = false;
  async function garantirTabelasPerm() {
    if (_permTablesOk) return;
    await query(`
      CREATE TABLE IF NOT EXISTS chat_permissoes_config (
        chave TEXT PRIMARY KEY,
        valor JSONB DEFAULT '{}'::jsonb,
        atualizado_em TIMESTAMPTZ DEFAULT NOW()
      )
    `).catch(() => {});
    await query(`
      CREATE TABLE IF NOT EXISTS chat_user_permissoes (
        usuario TEXT PRIMARY KEY,
        permissoes JSONB DEFAULT '{}'::jsonb,
        atualizado_em TIMESTAMPTZ DEFAULT NOW()
      )
    `).catch(() => {});
    _permTablesOk = true;
  }

  function parseJson(v) {
    if (v == null) return null;
    if (typeof v === 'object') return v;
    try { return JSON.parse(v); } catch (_) { return null; }
  }

  const permissoesList = async (req, reply) => withDb(reply, async () => {
    await garantirTabelasPerm();
    const usuario = String(req.query?.usuario || req.body?.usuario || '').toLowerCase().trim();
    const g = await query(`SELECT valor FROM chat_permissoes_config WHERE chave='features_user' LIMIT 1`).catch(() => ({ rows: [] }));
    const global_ = parseJson(g.rows[0]?.valor) || {};
    let override = null;
    if (usuario) {
      const u = await query(`SELECT permissoes FROM chat_user_permissoes WHERE LOWER(usuario)=LOWER($1) LIMIT 1`, [usuario]).catch(() => ({ rows: [] }));
      override = parseJson(u.rows[0]?.permissoes);
    }
    const effective = override ? { ...global_, ...override } : global_;
    return { ok: true, permissoes: effective, global: global_, override };
  });
  fastify.get('/webhook/chat-permissoes-list', permissoesList);
  fastify.post('/webhook/chat-permissoes-list', permissoesList);

  const permissoesSave = async (req, reply) => withDb(reply, async () => {
    await garantirTabelasPerm();
    const b = req.body || {};
    const perms = b.permissoes && typeof b.permissoes === 'object' ? b.permissoes : null;
    if (!perms && b._reset !== true) {
      return reply.code(400).send({ ok: false, erro: 'permissoes obrigatorio (objeto)' });
    }
    const usuario = String(b.usuario || '').toLowerCase().trim();
    // Sanitiza: so booleans + keys alfanumericas
    const limpo = {};
    if (perms) {
      for (const k of Object.keys(perms)) {
        if (/^[a-z0-9_]+$/i.test(k)) limpo[k] = !!perms[k];
      }
    }
    const jsonStr = JSON.stringify(limpo);
    const reset = b._reset === true;

    if (usuario && usuario !== 'default') {
      if (reset) {
        await query(`DELETE FROM chat_user_permissoes WHERE LOWER(usuario)=LOWER($1)`, [usuario]);
      } else {
        await query(
          `INSERT INTO chat_user_permissoes (usuario, permissoes, atualizado_em)
           VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT (usuario) DO UPDATE SET permissoes=EXCLUDED.permissoes, atualizado_em=NOW()`,
          [usuario, jsonStr]
        );
      }
    } else {
      await query(
        `INSERT INTO chat_permissoes_config (chave, valor, atualizado_em)
         VALUES ('features_user', $1::jsonb, NOW())
         ON CONFLICT (chave) DO UPDATE SET valor=EXCLUDED.valor, atualizado_em=NOW()`,
        [jsonStr]
      );
    }
    return { ok: true, escopo: usuario && usuario !== 'default' ? 'user' : 'global', reset };
  });
  fastify.post('/webhook/chat-permissoes-save', permissoesSave);

  // === chat-stickers-list ===
  const stickersList = async (req, reply) => withDb(reply, async () => {
    const r = await query(`SELECT * FROM chat_stickers ORDER BY favorito DESC, usos DESC, id DESC LIMIT 200`).catch(() => ({ rows: [] }));
    return { ok: true, stickers: r.rows };
  });
  fastify.get('/webhook/chat-stickers-list', stickersList);
  fastify.post('/webhook/chat-stickers-list', stickersList);

  // === chat-eventos-list ===
  const eventosList = async (req, reply) => withDb(reply, async () => {
    const conta_id = forceConta(p(req, 'conta_id'));
    const telefone = p(req, 'telefone');
    if (!conta_id || !telefone) return { ok: true, eventos: [] };
    const r = await query(
      `SELECT * FROM chat_conversa_eventos WHERE conta_id=$1 AND telefone=$2 ORDER BY criado_em DESC LIMIT 200`,
      [conta_id, telefone]
    ).catch(() => ({ rows: [] }));
    return { ok: true, eventos: r.rows };
  });
  fastify.get('/webhook/chat-eventos-list', eventosList);
  fastify.post('/webhook/chat-eventos-list', eventosList);

  // === chat-tarefas-get ===
  const tarefasGet = async (req, reply) => withDb(reply, async () => {
    const conta_id = forceConta(p(req, 'conta_id'));
    const telefone = p(req, 'telefone');
    if (!conta_id || !telefone) return { ok: true, tarefas: [] };
    const r = await query(
      `SELECT * FROM chat_tarefas_conversa WHERE conta_id=$1 AND telefone=$2 ORDER BY id`,
      [conta_id, telefone]
    ).catch(() => ({ rows: [] }));
    return { ok: true, tarefas: r.rows };
  });
  fastify.get('/webhook/chat-tarefas-get', tarefasGet);
  fastify.post('/webhook/chat-tarefas-get', tarefasGet);

  // === chat-mensagens ===
  // Aceita conta_id+telefone OU conversa_id no formato "<conta_id>_<telefone>"
  // (chat.html manda ?conversa_id=meta_123_5511999... — splitConversaId no topo)
  const mensagens = async (req, reply) => withDb(reply, async () => {
    let conta_id = p(req, 'conta_id');
    let telefone = p(req, 'telefone');
    if (!conta_id || !telefone) {
      const parsed = splitConversaId(req);
      conta_id = parsed.conta_id;
      telefone = parsed.telefone;
    }
    conta_id = forceConta(conta_id);
    const limit = parseInt(p(req, 'limit', '200')) || 200;
    if (!conta_id || !telefone) return { ok: true, mensagens: [] };
    const r = await query(
      `SELECT m.id, m.codigo, m.conta_id, m.telefone, m.nome_contato, m.direcao, m.tipo, m.texto,
              m.midia_url, NULL::text AS midia_mimetype, m.timestamp, m.status, m.external_id, m.atendente,
              m.reply_to_id, m.editado_em,
              COALESCE(
                NULLIF(m.reply_to_texto,''),
                NULLIF(LEFT(q.texto, 140),''),
                CASE q.tipo
                  WHEN 'audio' THEN '🎙️ Áudio'
                  WHEN 'image' THEN '🖼️ Imagem'
                  WHEN 'video' THEN '🎬 Vídeo'
                  WHEN 'document' THEN '📎 Documento'
                  WHEN 'sticker' THEN '🏷️ Figurinha'
                  ELSE ''
                END,
                ''
              ) AS reply_to_texto,
              q.direcao AS reply_to_direcao
       FROM chat_mensagens m
       LEFT JOIN chat_mensagens q
              ON q.conta_id = m.conta_id
             AND q.telefone = m.telefone
             AND m.reply_to_id <> ''
             AND (q.external_id = m.reply_to_id OR q.codigo = m.reply_to_id)
       WHERE m.conta_id=$1 AND m.telefone=$2
       ORDER BY m.timestamp DESC
       LIMIT $3`,
      [conta_id, telefone, limit]
    );
    return { ok: true, mensagens: r.rows.reverse() };
  });
  fastify.get('/webhook/chat-mensagens', mensagens);
  fastify.post('/webhook/chat-mensagens', mensagens);

  // DEBUG: busca os formatos exatos de conta_id+telefone no banco por nome
  // ou por parte do telefone. Devolve ate 20 pares.
  // GET /webhook/chat-debug-tel?nome=soares OU ?tel=930826066
  fastify.get('/webhook/chat-debug-tel', async (req, reply) => withDb(reply, async () => {
    const nome = String(req.query?.nome || '').trim();
    const tel = String(req.query?.tel || '').replace(/\D/g, '');
    if (!nome && !tel) return { ok: false, erro: 'nome OU tel obrigatorio' };
    let where = '';
    const params = [];
    if (nome) { where = `nome_contato ILIKE $1`; params.push('%' + nome + '%'); }
    else      { where = `telefone LIKE $1`; params.push('%' + tel + '%'); }
    const r = await query(
      `SELECT DISTINCT conta_id, telefone, nome_contato,
              (SELECT COUNT(*) FROM chat_mensagens x WHERE x.conta_id=m.conta_id AND x.telefone=m.telefone) AS msgs,
              (SELECT MAX(timestamp) FROM chat_mensagens x WHERE x.conta_id=m.conta_id AND x.telefone=m.telefone) AS ultima
       FROM chat_mensagens m
       WHERE ${where}
       ORDER BY nome_contato
       LIMIT 20`,
      params
    );
    return { ok: true, rows: r.rows };
  }));

  // === chat-mensagens-delta ===
  // Aceita conta_id+telefone OU conversa_id "<conta_id>_<telefone>", e desde_ts OU since
  const mensagensDelta = async (req, reply) => withDb(reply, async () => {
    let conta_id = p(req, 'conta_id');
    let telefone = p(req, 'telefone');
    if (!conta_id || !telefone) {
      const parsed = splitConversaId(req);
      conta_id = parsed.conta_id;
      telefone = parsed.telefone;
    }
    conta_id = forceConta(conta_id);
    const since = p(req, 'since') || p(req, 'desde_ts');
    if (!conta_id || !telefone) return { ok: true, mensagens: [] };
    // Date inválida → fallback pra 60s atrás (evita erro de cast no PG)
    let sinceDate = since ? new Date(since) : new Date(Date.now() - 60000);
    if (isNaN(sinceDate.getTime())) sinceDate = new Date(Date.now() - 60000);
    const r = await query(
      `SELECT m.id, m.codigo, m.conta_id, m.telefone, m.nome_contato, m.direcao, m.tipo, m.texto,
              m.midia_url, NULL::text AS midia_mimetype, m.timestamp, m.status, m.external_id, m.atendente,
              m.reply_to_id, m.editado_em,
              COALESCE(
                NULLIF(m.reply_to_texto,''),
                NULLIF(LEFT(q.texto, 140),''),
                CASE q.tipo
                  WHEN 'audio' THEN '🎙️ Áudio'
                  WHEN 'image' THEN '🖼️ Imagem'
                  WHEN 'video' THEN '🎬 Vídeo'
                  WHEN 'document' THEN '📎 Documento'
                  WHEN 'sticker' THEN '🏷️ Figurinha'
                  ELSE ''
                END,
                ''
              ) AS reply_to_texto,
              q.direcao AS reply_to_direcao
       FROM chat_mensagens m
       LEFT JOIN chat_mensagens q
              ON q.conta_id = m.conta_id
             AND q.telefone = m.telefone
             AND m.reply_to_id <> ''
             AND (q.external_id = m.reply_to_id OR q.codigo = m.reply_to_id)
       WHERE m.conta_id=$1 AND m.telefone=$2 AND m.timestamp > $3
       ORDER BY m.timestamp ASC LIMIT 200`,
      [conta_id, telefone, sinceDate]
    );
    return { ok: true, mensagens: r.rows };
  });
  fastify.get('/webhook/chat-mensagens-delta', mensagensDelta);
  fastify.post('/webhook/chat-mensagens-delta', mensagensDelta);

  // === chat-login (mesma logica do /api/auth/login mas no webhook antigo) ===
  const chatLogin = async (req, reply) => withDb(reply, async () => {
    const usuario = p(req, 'usuario').trim();
    const senha = p(req, 'senha');
    if (!usuario || !senha) return { ok: false, erro: 'usuario e senha obrigatórios' };
    const r = await query(
      `SELECT usuario, nome, senha, papel, ativo, contas_permitidas, foto_url
       FROM chat_atendentes WHERE LOWER(usuario)=LOWER($1) LIMIT 1`,
      [usuario]
    );
    if (!r.rows.length) return { ok: false, erro: 'Usuário ou senha incorretos' };
    const u = r.rows[0];
    if (u.senha !== senha) return { ok: false, erro: 'Usuário ou senha incorretos' };
    if (u.ativo === false) return { ok: false, erro: 'Usuário desativado' };
    // Modo instância dedicada: força contas_permitidas pra conta fixa
    const contasPermitidas = config.contaFixa ? [config.contaFixa] : u.contas_permitidas;
    // Normaliza papel pro vocabulário do front: USER/ADM/SUPER
    const papelRaw = String(u.papel || 'USER').toUpperCase();
    const papel = (papelRaw === 'CONSULTOR' || papelRaw === 'CONSULTANT' || papelRaw === 'AGENT')
      ? 'USER'
      : (papelRaw === 'ADMIN' ? 'ADM' : papelRaw);
    return {
      ok: true,
      token: `session-${u.usuario}-${Date.now()}`,
      usuario: u.usuario,
      nome: u.nome,
      papel,
      role: papel,  // alias pro front que usa a.role
      contas_permitidas: contasPermitidas,
      foto_url: u.foto_url,
    };
  });
  fastify.post('/webhook/chat-login', chatLogin);
  fastify.post('/webhook/chat-auth', chatLogin);  // login.html chama 'chat-auth', não 'chat-login'

  // === chat-conversas-finalizadas (lista de finalizadas paginada) ===
  const conversasFinalizadas = async (req, reply) => withDb(reply, async () => {
    const conta_id = forceConta(p(req, 'conta_id', '__all__')) || '__all__';
    const limit = parseInt(p(req, 'limit', '100')) || 100;
    const offset = parseInt(p(req, 'offset', '0')) || 0;
    const r = await query(
      `SELECT cd.conta_id, cd.telefone, cd.atendente, cd.finalizada_em, cd.motivo_fechamento,
              mf.nome AS motivo_nome, mf.tipo AS motivo_tipo, mf.cor AS motivo_cor
       FROM chat_conversa_dono cd
       LEFT JOIN chat_motivos_fechamento mf ON mf.codigo = cd.motivo_fechamento
       WHERE cd.finalizada = true
         AND ($1 = '__all__' OR cd.conta_id = $1)
       ORDER BY cd.finalizada_em DESC
       LIMIT $2 OFFSET $3`,
      [conta_id, limit, offset]
    );
    return { ok: true, conversas: r.rows };
  });
  fastify.get('/webhook/chat-conversas-finalizadas', conversasFinalizadas);
  fastify.post('/webhook/chat-conversas-finalizadas', conversasFinalizadas);

  // === chat-buscar-mensagens (busca profunda por texto da msg OU telefone OU nome) ===
  // Compat c/ workflow n8n original: aceita `q` ou `termo`, retorna {ok, termo, total, conversas}
  // onde cada conversa tem shape igual ao /chat-conversas pra merge no front.
  const buscarMensagens = async (req, reply) => withDb(reply, async () => {
    const conta_id = forceConta(p(req, 'conta_id', '')) || '';
    const termo = String(p(req, 'q', p(req, 'termo', ''))).trim().substring(0, 200);
    const actor = String(p(req, 'actor', '')).toLowerCase();
    const role = String(p(req, 'role', 'USER')).toUpperCase();
    if (!termo || termo.length < 3) return { ok: false, erro: 'termo minimo 3 chars', total: 0, conversas: [] };

    // Casa texto ILIKE, telefone contendo digitos, nome_contato ILIKE, OU nome custom ILIKE
    const termoDigits = termo.replace(/\D/g, '');
    const like = '%' + termo + '%';
    const likeDigits = termoDigits ? '%' + termoDigits + '%' : null;

    const sql = `
WITH matches AS (
  SELECT DISTINCT m.conta_id, m.telefone,
    (SELECT MAX(timestamp) FROM chat_mensagens m2
      WHERE m2.conta_id=m.conta_id AND m2.telefone=m.telefone
        AND (m2.texto ILIKE $1 OR m2.nome_contato ILIKE $1)
    ) AS match_ts,
    (SELECT texto FROM chat_mensagens m2
      WHERE m2.conta_id=m.conta_id AND m2.telefone=m.telefone
        AND m2.texto ILIKE $1
      ORDER BY m2.timestamp DESC LIMIT 1) AS trecho
  FROM chat_mensagens m
  WHERE (m.texto ILIKE $1
         OR m.nome_contato ILIKE $1
         OR ($2::text IS NOT NULL AND m.telefone ILIKE $2))
    AND ($3::text = '' OR m.conta_id = $3)
  LIMIT 500
),
matches_custom AS (
  -- Pega tb conversas cujo nome custom casa (mesmo sem msg com o termo)
  SELECT DISTINCT cc.conta_id, cc.telefone,
    NULL::timestamptz AS match_ts, NULL::text AS trecho
  FROM chat_contatos_custom cc
  WHERE cc.nome ILIKE $1
    AND ($3::text = '' OR cc.conta_id = $3)
    AND NOT EXISTS (SELECT 1 FROM matches mm WHERE mm.conta_id=cc.conta_id AND mm.telefone=cc.telefone)
  LIMIT 100
),
todos AS (
  SELECT * FROM matches UNION ALL SELECT * FROM matches_custom
),
nomes AS (
  SELECT DISTINCT ON (m.conta_id, m.telefone) m.conta_id, m.telefone, m.nome_contato
  FROM chat_mensagens m
  JOIN todos mt ON mt.conta_id=m.conta_id AND mt.telefone=m.telefone
  WHERE m.nome_contato IS NOT NULL AND m.nome_contato <> ''
  ORDER BY m.conta_id, m.telefone, m.timestamp DESC
),
ultimas AS (
  SELECT DISTINCT ON (m.conta_id, m.telefone) m.conta_id, m.telefone,
    COALESCE(NULLIF(m.texto,''), m.tipo, '') AS ultima_msg,
    m.timestamp AS ultima_hora,
    m.direcao AS ultima_direcao
  FROM chat_mensagens m
  JOIN todos mt ON mt.conta_id=m.conta_id AND mt.telefone=m.telefone
  ORDER BY m.conta_id, m.telefone, m.timestamp DESC
)
SELECT
  mt.conta_id, mt.telefone,
  COALESCE(cc.nome, n.nome_contato, mt.telefone) AS nome,
  COALESCE(cd.atendente, '') AS dono,
  COALESCE(cd.finalizada, false) AS finalizada,
  cd.finalizada_em,
  cd.motivo_fechamento,
  mf.tipo AS motivo_tipo,
  mf.nome AS motivo_nome,
  mf.cor AS motivo_cor,
  u.ultima_msg,
  u.ultima_hora,
  u.ultima_direcao,
  mt.trecho AS trecho_match,
  COALESCE(mt.match_ts, u.ultima_hora) AS match_ts,
  (SELECT string_agg(etiqueta, ',' ORDER BY etiqueta) FROM chat_conversa_etiquetas ce
   WHERE ce.conta_id=mt.conta_id AND ce.telefone=mt.telefone) AS etiquetas_csv
FROM todos mt
LEFT JOIN chat_contatos_custom cc ON cc.conta_id=mt.conta_id AND cc.telefone=mt.telefone
LEFT JOIN nomes n ON n.conta_id=mt.conta_id AND n.telefone=mt.telefone
LEFT JOIN ultimas u ON u.conta_id=mt.conta_id AND u.telefone=mt.telefone
LEFT JOIN chat_conversa_dono cd ON cd.conta_id=mt.conta_id AND cd.telefone=mt.telefone
LEFT JOIN chat_motivos_fechamento mf ON mf.codigo=cd.motivo_fechamento
WHERE ($4::text = 'ADM' OR $4::text = 'ADMIN' OR $4::text = 'SUPER'
       OR cd.atendente IS NULL OR cd.atendente = ''
       OR LOWER(cd.atendente) = $5::text)
ORDER BY COALESCE(mt.match_ts, u.ultima_hora) DESC NULLS LAST
LIMIT 500`;
    const r = await query(sql, [like, likeDigits, conta_id, role, actor]);
    const conversas = r.rows.map(m => {
      const conta = String(m.conta_id || '');
      const tel = String(m.telefone || '');
      const etiquetas = m.etiquetas_csv ? String(m.etiquetas_csv).split(',').filter(Boolean) : [];
      return {
        id: conta + '__' + tel,
        conta_id: conta, telefone: tel,
        nome: m.nome || tel,
        ultima_msg: String(m.ultima_msg || '').substring(0, 160),
        ultima_hora: m.ultima_hora || '',
        ultima_direcao: m.ultima_direcao || 'in',
        nao_lidas: 0, janela_expira: null,
        dono: String(m.dono || ''),
        finalizada: !!m.finalizada,
        finalizada_em: m.finalizada_em || '',
        motivo_fechamento: m.motivo_fechamento || '',
        motivo_tipo: m.motivo_tipo || '',
        motivo_nome: m.motivo_nome || '',
        motivo_cor: m.motivo_cor || '',
        etiquetas,
        trecho_match: String(m.trecho_match || '').substring(0, 200),
        match_ts: m.match_ts || '',
      };
    });
    return { ok: true, termo, total: conversas.length, conversas };
  });
  fastify.get('/webhook/chat-buscar-mensagens', buscarMensagens);
  fastify.post('/webhook/chat-buscar-mensagens', buscarMensagens);

  // === chat-disparos-criar (criar campanha pelo painel de disparos.html) ===
  // Vai pro backend novo em vez do n8n → zero duplicação via pg-boss worker
  fastify.post('/webhook/chat-disparos-criar', handleDisparoCriar);

  // === chat-disparos-reenfileirar (botao "tentar novamente" no painel) ===
  // Resseta msgs em_envio->pendente e processa em-processo (sem pg-boss)
  fastify.post('/webhook/chat-disparos-reenfileirar', handleDisparoReenfileirar);

  // === chat-disparos-cancelar (botao X no painel) ===
  fastify.post('/webhook/chat-disparos-cancelar', handleDisparoCancelar);

  // === chat-disparos-pausar (botao pausa/retomar no painel) ===
  fastify.post('/webhook/chat-disparos-pausar', handleDisparoPausar);

  // === chat-disparos-list (lista campanhas) ===
  // Recalcula status/contadores antes de retornar — garante dados frescos.
  const disparosList = async (req, reply) => {
    try {
      // Recalcula primeiro (nao-bloqueante — se falhar segue a vida)
      try {
        await query(`
          WITH stats AS (
            SELECT campanha_id,
                   COUNT(*) FILTER (WHERE status='enviado') AS e,
                   COUNT(*) FILTER (WHERE status IN ('erro','cancelado')) AS f
            FROM chat_disparos_msgs
            WHERE campanha_id IN (SELECT codigo FROM chat_disparos WHERE status IN ('em_andamento','agendado'))
            GROUP BY campanha_id
          )
          UPDATE chat_disparos c
          SET enviadas = s.e, falharam = s.f, atualizado_em = NOW(),
              status = CASE WHEN s.e + s.f >= c.total_msgs THEN 'concluido' ELSE 'em_andamento' END
          FROM stats s
          WHERE c.codigo = s.campanha_id AND c.status IN ('em_andamento','agendado')
        `);
      } catch (_) {}

      const conta_id = req.query?.conta_id || req.body?.conta_id;
      // Subqueries:
      //  - respondeu       = DISTINCT telefones com inbound depois do disparo
      //  - matriculas_count = conversas finalizadas com motivo tipo='ganho' apos o disparo
      //  - perdas_count     = conversas finalizadas com motivo tipo='perdido' apos o disparo
      //  - pulados_count    = jsonb_array_length do pulados_json (telefones ignorados por ja ter chat)
      const baseSql = `
        SELECT c.codigo, c.nome, c.conta_id, c.total_msgs, c.enviadas, c.falharam,
               c.status, c.criado_em, c.atendente, c.dono,
               c.template_name, c.template_language,
               c.pulados_json,
               COALESCE(jsonb_array_length(c.pulados_json), 0)::INT AS pulados_count,
               COALESCE((
                 SELECT COUNT(DISTINCT dm.telefone)
                   FROM chat_disparos_msgs dm
                   JOIN chat_mensagens m
                     ON m.conta_id = c.conta_id
                    AND m.telefone = dm.telefone
                    AND m.direcao  = 'in'
                    AND m.timestamp > c.criado_em
                  WHERE dm.campanha_id = c.codigo
                    AND dm.status = 'enviado'
               ), 0)::INT AS respondeu,
               COALESCE((
                 SELECT COUNT(DISTINCT dm.telefone)
                   FROM chat_disparos_msgs dm
                   JOIN chat_conversa_dono cd
                     ON cd.conta_id = c.conta_id AND cd.telefone = dm.telefone
                   JOIN chat_motivos_fechamento mf
                     ON mf.codigo = cd.motivo_fechamento
                  WHERE dm.campanha_id = c.codigo
                    AND dm.status = 'enviado'
                    AND cd.finalizada = true
                    AND mf.tipo = 'ganho'
                    AND COALESCE(cd.finalizada_em, cd.atualizado_em) >= c.criado_em
               ), 0)::INT AS matriculas_count,
               COALESCE((
                 SELECT COUNT(DISTINCT dm.telefone)
                   FROM chat_disparos_msgs dm
                   JOIN chat_conversa_dono cd
                     ON cd.conta_id = c.conta_id AND cd.telefone = dm.telefone
                   JOIN chat_motivos_fechamento mf
                     ON mf.codigo = cd.motivo_fechamento
                  WHERE dm.campanha_id = c.codigo
                    AND dm.status = 'enviado'
                    AND cd.finalizada = true
                    AND mf.tipo = 'perdido'
                    AND COALESCE(cd.finalizada_em, cd.atualizado_em) >= c.criado_em
               ), 0)::INT AS perdas_count
          FROM chat_disparos c`;
      const sql = conta_id
        ? `${baseSql} WHERE c.conta_id = $1 ORDER BY c.criado_em DESC LIMIT 100`
        : `${baseSql} ORDER BY c.criado_em DESC LIMIT 100`;
      const res = await query(sql, conta_id ? [conta_id] : []);
      return { ok: true, campanhas: res.rows };
    } catch (err) {
      reply.code(500);
      return { ok: false, error: err.message };
    }
  };
  fastify.get('/webhook/chat-disparos-list', disparosList);
  fastify.post('/webhook/chat-disparos-list', disparosList);
}
