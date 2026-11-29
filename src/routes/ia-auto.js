// IA Automatica: telefones em que a IA Black Friday responde sozinha pelo WhatsApp.
// - Lista por telefone (chat_ia_auto)
// - Quando chega msg inbound, inbound.js chama processarInboundIa() que:
//    1. Verifica se telefone esta na lista ativo
//    2. Chama fluxo n8n ia-black-friday-chat com {chatInput, sessionId}
//    3. Recebe resposta, detecta [ENCAMINHAR_CONSULTOR]:
//         SIM: desliga auto + distribui pra fila + envia texto limpo
//         NAO: envia texto normal
//    4. Envia via /webhook/chat-enviar interno
// - Quando consultor HUMANO manda msg, enviar.js chama desligarSeHumano() que desliga auto.

import { query } from '../services/db.js';
import { hasDb } from '../config.js';

const USUARIO_IA = 'ia_blackfriday';
// V2 usa usuario separado pra aparecer no painel qual IA respondeu
// (ia_blackfriday = V1 / ia_blackfriday_v2 = V2 - API Matricula).
const USUARIO_IA_V2 = 'ia_blackfriday_v2';
// Funcoes dinamicas: le env TODA VEZ (nao cacheia no boot).
// Previne problema de env setada DEPOIS do container iniciar — a
// proxima chamada ja pega a nova URL sem precisar restart.
function getN8NUpstream() {
  return process.env.N8N_UPSTREAM || 'https://plano-acao-high-performace-n8n.szlqqi.easypanel.host';
}
function getIaWebhook() {
  return process.env.IA_BLACKFRIDAY_WEBHOOK || `${getN8NUpstream()}/webhook/ia-black-friday-chat`;
}
function getIaWebhookV2() {
  return process.env.IA_BLACKFRIDAY_WEBHOOK_V2 || `${getN8NUpstream()}/webhook/ia-black-friday-chat-v2`;
}

export async function ensureTable() {
  if (!hasDb()) return;
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS chat_ia_auto (
        telefone     text NOT NULL,
        conta_id     text NOT NULL,
        ativo        boolean NOT NULL DEFAULT true,
        criado_em    timestamptz NOT NULL DEFAULT NOW(),
        criado_por   text,
        observacao   text,
        ultima_resp  timestamptz,
        PRIMARY KEY (conta_id, telefone)
      )
    `);
    // dados_enviados: flag ligado quando a IA encaminha o lead via tag
    // (significa que o cliente mandou os dados do formulario)
    await query(`ALTER TABLE chat_ia_auto ADD COLUMN IF NOT EXISTS dados_enviados boolean NOT NULL DEFAULT false`);
    await query(`ALTER TABLE chat_ia_auto ADD COLUMN IF NOT EXISTS dados_enviados_em timestamptz`);
    // fluxo_v2: quando true, chama o webhook da IA V2 (API de matricula, gera
    // link de matricula e fecha sem consultor). Default false = V1 antigo.
    await query(`ALTER TABLE chat_ia_auto ADD COLUMN IF NOT EXISTS fluxo_v2 boolean NOT NULL DEFAULT false`);
    // Upsert do atendente IA V2 pra aparecer com nome bonito no painel
    // (mesmo esquema do V1, que ja eh registrado via chat-ia-fila-toggle).
    try {
      await query(
        `INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, foto_url, contas_permitidas)
         VALUES ($1, $2, '!ia_nao_loga!', 'USER', true, '', ARRAY['*']::text[])
         ON CONFLICT (usuario) DO UPDATE SET nome=EXCLUDED.nome, ativo=true`,
        [USUARIO_IA_V2, '🪄 IA V2 (Matricula)']
      );
    } catch (_) {}
    await query(`
      CREATE TABLE IF NOT EXISTS chat_ia_auto_log (
        id            BIGSERIAL PRIMARY KEY,
        conta_id      text,
        telefone      text,
        direcao       text, -- 'in' | 'out' | 'encaminhado' | 'erro'
        texto         text,
        duracao_ms    integer,
        criado_em     timestamptz NOT NULL DEFAULT NOW()
      )
    `);
    await query(`CREATE INDEX IF NOT EXISTS ix_ia_auto_log_tel ON chat_ia_auto_log(conta_id, telefone, criado_em DESC)`);
    // Tabela de claim (uma linha por msg ja processada) — compartilhada com o cron de polling.
    // Garantida aqui tbm porque chat-ia-auto-add usa pra reivindicar a ultima msg.
    await query(`
      CREATE TABLE IF NOT EXISTS chat_ia_auto_processadas (
        mensagem_id BIGINT PRIMARY KEY,
        processado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
  } catch (err) {
    console.error('[ia-auto] ensureTable', err.message);
  }
}

// Verifica rapido se tel esta ativo
export async function isAtivo(conta_id, telefone) {
  if (!hasDb()) return false;
  try {
    const r = await query(
      `SELECT ativo FROM chat_ia_auto WHERE conta_id=$1 AND telefone=$2 LIMIT 1`,
      [conta_id, telefone]
    );
    return r.rows.length > 0 && r.rows[0].ativo === true;
  } catch (err) {
    console.error('[ia-auto] isAtivo', err.message);
    return false;
  }
}

// Busca state completo (ativo + fluxo_v2) numa unica query. Devolve
// { ativo: bool, fluxo_v2: bool } ou null se telefone nao esta na lista.
export async function getState(conta_id, telefone) {
  if (!hasDb()) return null;
  try {
    const r = await query(
      `SELECT ativo, COALESCE(fluxo_v2,false) AS fluxo_v2
       FROM chat_ia_auto WHERE conta_id=$1 AND telefone=$2 LIMIT 1`,
      [conta_id, telefone]
    );
    if (!r.rows.length) return null;
    return { ativo: r.rows[0].ativo === true, fluxo_v2: r.rows[0].fluxo_v2 === true };
  } catch (err) {
    console.error('[ia-auto] getState', err.message);
    return null;
  }
}

// Desliga auto se o usuario que mandou NAO eh a IA (humano ou sistema assumiu)
export async function desligarSeHumano(conta_id, telefone, usuario) {
  if (!hasDb()) return;
  const u = String(usuario || '').toLowerCase();
  if (u === USUARIO_IA || u === 'sistema' || u.startsWith('disparo') || u.startsWith('ia_followup') || u.startsWith('ia_')) return;
  try {
    const r = await query(
      `UPDATE chat_ia_auto SET ativo=false WHERE conta_id=$1 AND telefone=$2 AND ativo=true RETURNING telefone`,
      [conta_id, telefone]
    );
    if (r.rows.length) {
      await query(
        `INSERT INTO chat_ia_auto_log (conta_id, telefone, direcao, texto) VALUES ($1,$2,'encaminhado',$3)`,
        [conta_id, telefone, `desligada: humano assumiu (${usuario})`]
      );
      console.log(`[ia-auto] ${conta_id}/${telefone} desligada — humano ${usuario} assumiu`);
    }
  } catch (err) {
    console.error('[ia-auto] desligarSeHumano', err.message);
  }
}

// Heuristica: o texto do cliente parece ter preenchido o formulario?
// A IA pede: Nome, CPF, RG, Estado civil, Data de nascimento, Endereco,
// No da casa, Bairro, Cidade, CEP, Telefone, E-mail, Curso, Vencimento.
// Se vier 4+ marcadores no texto, consideramos "dados enviados".
export function pareceFormulario(texto) {
  if (!texto) return false;
  const t = String(texto).toLowerCase();
  const marks = [
    'cpf', 'rg', 'cep', 'estado civil', 'endereço', 'endereco',
    'bairro', 'nascimento', 'vencimento', 'e-mail', 'email',
    'curso', 'nº da casa', 'numero da casa', 'n° da casa',
  ];
  let count = 0;
  for (const m of marks) if (t.includes(m)) count++;
  return count >= 4;
}

// Marca dados_enviados=true no chat_ia_auto se o texto parecer o
// formulario preenchido. Idempotente. Nao insere linha nova — so
// atualiza se a linha existir (telefone ja esta na lista da IA).
export async function marcarDadosSePareceFormulario(conta_id, telefone, texto) {
  if (!hasDb() || !conta_id || !telefone) return false;
  if (!pareceFormulario(texto)) return false;
  try {
    const r = await query(
      `UPDATE chat_ia_auto
       SET dados_enviados=true,
           dados_enviados_em=COALESCE(dados_enviados_em, NOW())
       WHERE conta_id=$1 AND telefone=$2 AND dados_enviados=false
       RETURNING telefone`,
      [conta_id, telefone]
    );
    if (r.rows.length) {
      console.log(`[ia-auto] ${conta_id}/${telefone} dados_enviados=true (heuristica formulario)`);
      return true;
    }
  } catch (err) {
    console.error('[ia-auto] marcarDadosSePareceFormulario', err.message);
  }
  return false;
}

// Chamado pelo inbound depois de inserir a msg no banco.
// Aceita texto OU audio_base64. Quando vier audio, o fluxo n8n
// transcreve com Whisper, usa a transcricao como chatInput, e
// devolve tambem o campo `transcricao` na resposta — a gente usa
// pra atualizar o chat_mensagens.texto (prefixo 🎙️) e logar.
export async function processarInboundIa(fastify, { conta_id, telefone, texto, tipo, audio_base64, mime_type, media_codigo }) {
  if (!hasDb()) return;
  if (!telefone) return;
  if (!texto && !audio_base64) return;
  if (tipo && tipo !== 'text' && tipo !== 'audio') return;
  const state = await getState(conta_id, telefone);
  if (!state || !state.ativo) return;
  const usarV2 = !!state.fluxo_v2;
  const webhookURL = usarV2 ? getIaWebhookV2() : getIaWebhook();
  console.log(`[ia-auto] ${conta_id}/${telefone} -> ${usarV2 ? 'V2' : 'V1'} webhook: ${webhookURL}`);

  const t0 = Date.now();
  let saida = '';
  let transcricao = '';
  let audio_resposta_base64 = '';
  let audio_resposta_mime = '';
  try {
    // Loga a entrada (pra audio ainda sem transcricao, poe placeholder)
    const prefixo = usarV2 ? '[V2] ' : '';
    await query(
      `INSERT INTO chat_ia_auto_log (conta_id, telefone, direcao, texto) VALUES ($1,$2,'in',$3)`,
      [conta_id, telefone, (prefixo + (texto ? texto : '[audio pendente transcricao]')).substring(0, 2000)]
    );

    // Chama o fluxo n8n. Payload leva audio_base64 se for audio.
    const sessionId = `${conta_id}__${telefone}`;
    const payload = { chatInput: texto || '', sessionId, action: 'sendMessage' };
    if (audio_base64) {
      payload.audio_base64 = audio_base64;
      payload.mime_type = mime_type || 'audio/ogg';
    }
    const r = await fetch(webhookURL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!r.ok) {
      throw new Error(`webhook n8n HTTP ${r.status}`);
    }
    const ct = r.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      const j = await r.json();
      saida = j.output || j.text || j.message || j.response || '';
      transcricao = (j.transcricao || '').trim();
      // Se fluxo gerou TTS da resposta (opcao A: espelha canal), pega base64
      audio_resposta_base64 = (j.audio_resposta_base64 || '').trim();
      audio_resposta_mime = (j.audio_resposta_mime || 'audio/mpeg').trim();
    } else {
      saida = await r.text();
    }
    if (!saida || !saida.trim()) throw new Error('resposta vazia da IA');

    // Se o fluxo transcreveu audio, atualiza o chat_mensagens.texto
    // (humano ve 🎙️+texto no painel) e loga a transcricao como entrada.
    if (transcricao && media_codigo) {
      await query(
        `UPDATE chat_mensagens SET texto=$1 WHERE codigo=$2`,
        ['🎙️ ' + transcricao, media_codigo]
      ).catch(err => console.error('[ia-auto] update texto audio', err.message));
      await query(
        `INSERT INTO chat_ia_auto_log (conta_id, telefone, direcao, texto) VALUES ($1,$2,'in',$3)`,
        [conta_id, telefone, ('[audio] ' + transcricao).substring(0, 2000)]
      ).catch(() => {});
      // Transcricao pode ser cliente ditando dados do form
      marcarDadosSePareceFormulario(conta_id, telefone, transcricao)
        .catch(err => console.error('[ia-auto->dados-form audio]', err.message));
    }
  } catch (err) {
    console.error('[ia-auto] IA falhou', conta_id, telefone, err.message);
    await query(
      `INSERT INTO chat_ia_auto_log (conta_id, telefone, direcao, texto, duracao_ms) VALUES ($1,$2,'erro',$3,$4)`,
      [conta_id, telefone, err.message, Date.now() - t0]
    );
    return;
  }

  // Detecta encaminhamento e finalizacao.
  // [FINALIZAR_CHAT] tem prioridade sobre [ENCAMINHAR_CONSULTOR]:
  // cliente que recusa de vez nao vai pra fila humana, so finaliza.
  const finalizarMatch = saida.match(/\[FINALIZAR_CHAT\][\s\S]*$/i);
  const tagMatch = saida.match(/\[ENCAMINHAR_CONSULTOR\][\s\S]*$/i);
  let textoLimpo = saida
    .replace(/\[FINALIZAR_CHAT\][\s\S]*$/i, '')
    .replace(/\[ENCAMINHAR_CONSULTOR\][\s\S]*$/i, '')
    .trim();
  const finalizar = !!finalizarMatch;
  const encaminhar = !finalizar && !!tagMatch;

  // Envia resposta via chat-enviar interno (tudo que vem sem a tag).
  // Se o fluxo gerou TTS (cliente mandou audio), envia como voice note;
  // senao envia texto normal.
  if (textoLimpo) {
    const usuarioResposta = usarV2 ? USUARIO_IA_V2 : USUARIO_IA;
    try {
      if (audio_resposta_base64) {
        await fastify.inject({
          method: 'POST',
          url: '/webhook/chat-enviar',
          headers: { 'Content-Type': 'application/json' },
          payload: {
            conta_id, telefone,
            tipo: 'audio',
            midia_base64: audio_resposta_base64,
            mimetype: audio_resposta_mime || 'audio/mpeg',
            caption: textoLimpo,
            usuario: usuarioResposta,
          }
        });
      } else {
        await fastify.inject({
          method: 'POST',
          url: '/webhook/chat-enviar',
          headers: { 'Content-Type': 'application/json' },
          payload: {
            conta_id, telefone,
            tipo: 'text',
            texto: textoLimpo,
            usuario: usuarioResposta,
          }
        });
      }
    } catch (err) {
      console.error('[ia-auto] chat-enviar falhou', err.message);
    }
  }

  await query(
    `UPDATE chat_ia_auto SET ultima_resp=NOW() WHERE conta_id=$1 AND telefone=$2`,
    [conta_id, telefone]
  );
  await query(
    `INSERT INTO chat_ia_auto_log (conta_id, telefone, direcao, texto, duracao_ms) VALUES ($1,$2,'out',$3,$4)`,
    [conta_id, telefone, (textoLimpo || saida).substring(0, 2000), Date.now() - t0]
  );

  // Se pediu encaminhamento: desliga auto + joga pra fila humana
  if (encaminhar) {
    try {
      // dados_enviados=true marca que a IA qualificou/coletou dados
      // (encaminhou via tag, nao por humano assumir)
      await query(
        `UPDATE chat_ia_auto
         SET ativo=false,
             dados_enviados=true,
             dados_enviados_em=COALESCE(dados_enviados_em, NOW())
         WHERE conta_id=$1 AND telefone=$2`,
        [conta_id, telefone]
      );
      const prox = await fastify.inject({
        method: 'POST',
        url: '/webhook/chat-fila-proximo',
        headers: { 'Content-Type': 'application/json' },
        payload: { conta_id, telefone, excluir_usuario: USUARIO_IA }
      });
      const body = JSON.parse(prox.body || '{}');
      if (body.ok && body.usuario_escolhido) {
        await fastify.inject({
          method: 'POST',
          url: '/webhook/chat-conversa-transferir',
          headers: { 'Content-Type': 'application/json' },
          payload: {
            conta_id, telefone,
            novo_dono: body.usuario_escolhido,
            usuario: USUARIO_IA,
          }
        });
        await query(
          `INSERT INTO chat_ia_auto_log (conta_id, telefone, direcao, texto) VALUES ($1,$2,'encaminhado',$3)`,
          [conta_id, telefone, `encaminhado para ${body.usuario_escolhido} (motivo: tag IA)`]
        );
      } else {
        await query(
          `INSERT INTO chat_ia_auto_log (conta_id, telefone, direcao, texto) VALUES ($1,$2,'encaminhado',$3)`,
          [conta_id, telefone, `encaminhado (sem dono — fila vazia)`]
        );
      }
    } catch (err) {
      console.error('[ia-auto] encaminhar falhou', err.message);
    }
  }

  // Se pediu finalizacao: desliga auto + finaliza conversa (sem fila humana)
  if (finalizar) {
    try {
      await query(
        `UPDATE chat_ia_auto SET ativo=false WHERE conta_id=$1 AND telefone=$2`,
        [conta_id, telefone]
      );
      await fastify.inject({
        method: 'POST',
        url: '/webhook/chat-conversa-finalizar',
        headers: { 'Content-Type': 'application/json' },
        payload: {
          conta_id, telefone,
          motivo_fechamento: 'cliente_nao_quer',
          usuario: USUARIO_IA,
          pular_template: 'true',
        }
      });
      await query(
        `INSERT INTO chat_ia_auto_log (conta_id, telefone, direcao, texto) VALUES ($1,$2,'encaminhado',$3)`,
        [conta_id, telefone, 'finalizada pela IA (cliente_nao_quer)']
      );
      console.log(`[ia-auto] ${conta_id}/${telefone} finalizada pela IA (tag [FINALIZAR_CHAT])`);
    } catch (err) {
      console.error('[ia-auto] finalizar falhou', err.message);
    }
  }
}

export default async function iaAutoRoutes(fastify) {
  await ensureTable();

  // Backfill: varre chat_mensagens IN e marca dados_enviados nos leads
  // cuja mensagem parece formulario. Util pra contar casos anteriores
  // ao deploy desta logica.
  fastify.post('/webhook/chat-ia-auto-recontar-dados', async (req, reply) => {
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'sem db' });
    try {
      const telsRows = await query(
        `SELECT conta_id, telefone FROM chat_ia_auto WHERE dados_enviados=false`
      );
      let marcados = 0;
      for (const t of telsRows.rows) {
        const msgs = await query(
          `SELECT texto FROM chat_mensagens
           WHERE conta_id=$1 AND telefone=$2 AND direcao='in' AND tipo='text'
           ORDER BY timestamp DESC LIMIT 20`,
          [t.conta_id, t.telefone]
        );
        let bateu = false;
        for (const m of msgs.rows) {
          if (pareceFormulario(m.texto)) { bateu = true; break; }
        }
        if (bateu) {
          await query(
            `UPDATE chat_ia_auto
             SET dados_enviados=true, dados_enviados_em=COALESCE(dados_enviados_em, NOW())
             WHERE conta_id=$1 AND telefone=$2`,
            [t.conta_id, t.telefone]
          );
          marcados++;
        }
      }
      return { ok: true, varridos: telsRows.rows.length, marcados };
    } catch (err) {
      return reply.code(500).send({ ok: false, erro: err.message });
    }
  });

  // Lista telefones (ativos primeiro)
  fastify.get('/webhook/chat-ia-auto-list', async (req) => {
    if (!hasDb()) return { ok: true, rows: [] };
    const conta_id = String(req.query?.conta_id || '').trim();
    const sql = conta_id
      ? `SELECT a.*, (SELECT nome_contato FROM chat_mensagens m WHERE m.conta_id=a.conta_id AND m.telefone=a.telefone AND m.nome_contato<>'' ORDER BY m.timestamp DESC LIMIT 1) AS nome
         FROM chat_ia_auto a WHERE a.conta_id=$1 ORDER BY a.ativo DESC, a.criado_em DESC LIMIT 500`
      : `SELECT a.*, (SELECT nome_contato FROM chat_mensagens m WHERE m.conta_id=a.conta_id AND m.telefone=a.telefone AND m.nome_contato<>'' ORDER BY m.timestamp DESC LIMIT 1) AS nome
         FROM chat_ia_auto a ORDER BY a.ativo DESC, a.criado_em DESC LIMIT 500`;
    const args = conta_id ? [conta_id] : [];
    try {
      const r = await query(sql, args);
      return { ok: true, rows: r.rows };
    } catch (err) {
      return { ok: false, erro: err.message };
    }
  });

  // Adiciona telefone (liga IA)
  fastify.post('/webhook/chat-ia-auto-add', async (req, reply) => {
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'sem db' });
    const b = req.body || {};
    const conta_id = String(b.conta_id || '').trim();
    const telefone = String(b.telefone || '').replace(/\D/g, '');
    const usuario = String(b.usuario || '').trim();
    const observacao = String(b.observacao || '').substring(0, 500);
    // fluxo_v2: se o body NAO enviou, passa null — SQL preserva o valor atual.
    // Isso evita que chamadas automaticas (redistribuicao-fila -> transferir ->
    // chat-ia-auto-add sem fluxo_v2) sobrescreva o V2=true que o usuario ligou.
    const fluxo_v2 = (b.fluxo_v2 === undefined || b.fluxo_v2 === null)
      ? null
      : !!(b.fluxo_v2 === true || b.fluxo_v2 === 'true' || b.fluxo_v2 === 1);
    if (!conta_id || !telefone) return reply.code(400).send({ ok: false, erro: 'conta_id e telefone obrigatorios' });
    try {
      await query(
        `INSERT INTO chat_ia_auto (conta_id, telefone, ativo, criado_por, observacao, fluxo_v2)
         VALUES ($1,$2,true,$3,$4,COALESCE($5::boolean, false))
         ON CONFLICT (conta_id, telefone) DO UPDATE SET
           ativo=true,
           observacao=EXCLUDED.observacao,
           fluxo_v2=COALESCE($5::boolean, chat_ia_auto.fluxo_v2)`,
        [conta_id, telefone, usuario, observacao, fluxo_v2]
      );

      // Dispara imediato se a ULTIMA msg da conversa for do cliente (IN text)
      // e ainda nao tiver resposta posterior. Isso cobre o caso "consultor
      // ativou depois do cliente ja ter mandado msg" — sem isso, o polling
      // so responderia a PROXIMA msg (por causa do checkpoint timestamp).
      let dispararAgora = false;
      try {
        const u = await query(
          `SELECT id, direcao, tipo, texto, timestamp
           FROM chat_mensagens
           WHERE conta_id=$1 AND telefone=$2
           ORDER BY timestamp DESC LIMIT 1`,
          [conta_id, telefone]
        );
        const m = u.rows[0];
        if (m && m.direcao === 'in' && m.tipo === 'text' && String(m.texto||'').trim()) {
          // Reivindica a msg pra evitar o polling tambem pegar
          const claim = await query(
            `INSERT INTO chat_ia_auto_processadas (mensagem_id)
             VALUES ($1) ON CONFLICT (mensagem_id) DO NOTHING RETURNING mensagem_id`,
            [m.id]
          );
          if (claim.rows.length) {
            dispararAgora = true;
            setImmediate(() => {
              processarInboundIa(fastify, {
                conta_id,
                telefone,
                texto: m.texto,
                tipo: 'text',
              }).catch(err => console.error('[ia-auto-add->processar]', err.message));
            });
          }
        }
      } catch (errImed) {
        console.error('[ia-auto-add imediato]', errImed.message);
      }

      return { ok: true, respondeu_agora: dispararAgora };
    } catch (err) {
      return { ok: false, erro: err.message };
    }
  });

  // Desliga ou remove
  fastify.post('/webhook/chat-ia-auto-remove', async (req, reply) => {
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'sem db' });
    const b = req.body || {};
    const conta_id = String(b.conta_id || '').trim();
    const telefone = String(b.telefone || '').replace(/\D/g, '');
    const hard = b.hard === true;
    if (!conta_id || !telefone) return reply.code(400).send({ ok: false, erro: 'conta_id e telefone obrigatorios' });
    try {
      if (hard) {
        await query(`DELETE FROM chat_ia_auto WHERE conta_id=$1 AND telefone=$2`, [conta_id, telefone]);
      } else {
        await query(`UPDATE chat_ia_auto SET ativo=false WHERE conta_id=$1 AND telefone=$2`, [conta_id, telefone]);
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, erro: err.message };
    }
  });

  // Liga/desliga fluxo V2 (API de matricula) por telefone.
  // Body: { conta_id, telefone, fluxo_v2: true/false }
  // Em massa: { conta_ids_telefones: [{conta_id, telefone}], fluxo_v2 } OU
  //           { desligar_todos: true } pra matar o teste rapido.
  fastify.post('/webhook/chat-ia-auto-v2-toggle', async (req, reply) => {
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'sem db' });
    const b = req.body || {};
    try {
      // Desligar todos (safety do teste)
      if (b.desligar_todos === true) {
        const r = await query(`UPDATE chat_ia_auto SET fluxo_v2=false WHERE fluxo_v2=true RETURNING telefone`);
        return { ok: true, afetados: r.rowCount || 0 };
      }
      const valor = !!(b.fluxo_v2 === true || b.fluxo_v2 === 'true' || b.fluxo_v2 === 1);
      // Em massa
      if (Array.isArray(b.alvos) && b.alvos.length) {
        let n = 0;
        for (const a of b.alvos) {
          const c = String(a.conta_id || '').trim();
          const t = String(a.telefone || '').replace(/\D/g, '');
          if (!c || !t) continue;
          const r = await query(
            `UPDATE chat_ia_auto SET fluxo_v2=$3 WHERE conta_id=$1 AND telefone=$2 RETURNING telefone`,
            [c, t, valor]
          );
          if (r.rowCount) n++;
        }
        return { ok: true, afetados: n };
      }
      // Individual
      const conta_id = String(b.conta_id || '').trim();
      const telefone = String(b.telefone || '').replace(/\D/g, '');
      if (!conta_id || !telefone) return reply.code(400).send({ ok: false, erro: 'conta_id e telefone obrigatorios' });
      await query(
        `UPDATE chat_ia_auto SET fluxo_v2=$3 WHERE conta_id=$1 AND telefone=$2`,
        [conta_id, telefone, valor]
      );
      return { ok: true, fluxo_v2: valor };
    } catch (err) {
      return reply.code(500).send({ ok: false, erro: err.message });
    }
  });

  // Log por telefone (debug)
  fastify.get('/webhook/chat-ia-auto-log', async (req) => {
    if (!hasDb()) return { ok: true, rows: [] };
    const conta_id = String(req.query?.conta_id || '').trim();
    const telefone = String(req.query?.telefone || '').replace(/\D/g, '');
    if (!conta_id || !telefone) return { ok: false, erro: 'conta_id e telefone obrigatorios' };
    try {
      const r = await query(
        `SELECT direcao, texto, duracao_ms, criado_em FROM chat_ia_auto_log
         WHERE conta_id=$1 AND telefone=$2 ORDER BY criado_em DESC LIMIT 100`,
        [conta_id, telefone]
      );
      return { ok: true, rows: r.rows };
    } catch (err) {
      return { ok: false, erro: err.message };
    }
  });

  // Limpar historico de log (so dessa conta/telefone)
  fastify.post('/webhook/chat-ia-auto-log-limpar', async (req, reply) => {
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'sem db' });
    const b = req.body || {};
    const conta_id = String(b.conta_id || '').trim();
    const telefone = String(b.telefone || '').replace(/\D/g, '');
    if (!conta_id || !telefone) return reply.code(400).send({ ok: false, erro: 'conta_id e telefone obrigatorios' });
    try {
      const r = await query(
        `DELETE FROM chat_ia_auto_log WHERE conta_id=$1 AND telefone=$2`,
        [conta_id, telefone]
      );
      return { ok: true, apagados: r.rowCount || 0 };
    } catch (err) {
      return { ok: false, erro: err.message };
    }
  });

  // Liga/desliga a IA como "atendente virtual" na fila de distribuicao.
  // Garante que o usuario ia_blackfriday existe em chat_atendentes.
  // Quando na_fila=true, o chat-fila-proximo pode escolher ela como
  // qualquer outro consultor; quando ela "ganha" uma transferencia, o
  // chat-conversa-transferir ativa automaticamente o chat_ia_auto pro
  // telefone (hook em acoes.js).
  fastify.post('/webhook/chat-ia-fila-toggle', async (req, reply) => {
    if (!hasDb()) return reply.code(503).send({ ok: false, erro: 'sem db' });
    const b = req.body || {};
    const na_fila = !!(b.na_fila === true || b.na_fila === 'true' || b.na_fila === 1);
    const pos = !!(b.fila_apos_expediente === true || b.fila_apos_expediente === 'true' || b.fila_apos_expediente === 1);
    try {
      await query(`ALTER TABLE chat_atendentes ADD COLUMN IF NOT EXISTS fila_apos_expediente BOOLEAN NOT NULL DEFAULT false`).catch(() => {});
      // UPSERT do atendente IA. 'senha' eh NOT NULL na tabela — a IA nao
      // loga, entao passo uma string impossivel de match (nao eh hash
      // valido de nenhuma funcao de login). Se existir mais coluna NOT
      // NULL que eu nao sei, o ON CONFLICT nunca vai cair no INSERT
      // original depois do primeiro sucesso.
      await query(
        `INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, foto_url, contas_permitidas, na_fila, fila_apos_expediente)
         VALUES ($1, $2, '!ia_nao_loga!', 'USER', true, '', ARRAY['*']::text[], $3, $4)
         ON CONFLICT (usuario) DO UPDATE SET
           nome = EXCLUDED.nome,
           papel = 'USER',
           ativo = true,
           na_fila = EXCLUDED.na_fila,
           fila_apos_expediente = EXCLUDED.fila_apos_expediente`,
        [USUARIO_IA, '🤖 IA Black Friday', na_fila, pos]
      );
      return { ok: true, usuario: USUARIO_IA, na_fila, fila_apos_expediente: pos };
    } catch (err) {
      return { ok: false, erro: err.message };
    }
  });

  // Status rapido (pra UI)
  fastify.get('/webhook/chat-ia-fila-status', async () => {
    if (!hasDb()) return { ok: false };
    try {
      const r = await query(
        `SELECT COALESCE(na_fila,false) AS na_fila,
                COALESCE(fila_apos_expediente,false) AS fila_apos_expediente,
                COALESCE(ativo,false) AS ativo
         FROM chat_atendentes WHERE usuario=$1 LIMIT 1`,
        [USUARIO_IA]
      );
      const row = r.rows[0] || { na_fila: false, fila_apos_expediente: false, ativo: false, cadastrada: false };
      return { ok: true, usuario: USUARIO_IA, cadastrada: !!r.rows[0], ...row };
    } catch (err) {
      return { ok: false, erro: err.message };
    }
  });

  // Debug: chama o webhook V2 direto pelo backend pra ver qual URL ele usa
  // e qual erro vem (serve pra confirmar se o 404 e do backend ou do webhook).
  fastify.get('/webhook/chat-ia-debug-call', async () => {
    const url = getIaWebhookV2();
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatInput: 'debug call', sessionId: 'dg-backend-debug' }),
      });
      const texto = await r.text();
      return {
        ok: true,
        url_chamada: url,
        http_status: r.status,
        http_ok: r.ok,
        resposta_preview: texto.substring(0, 500),
      };
    } catch (err) {
      return {
        ok: false,
        url_chamada: url,
        erro_fetch: err.message,
      };
    }
  });

  // Debug: consulta estado real de 1 telefone no banco (ativo + fluxo_v2)
  // Uso: GET /webhook/chat-ia-debug-state?conta_id=XXX&telefone=YYY
  fastify.get('/webhook/chat-ia-debug-state', async (req) => {
    const conta_id = String(req.query?.conta_id || '').trim();
    const telefone = String(req.query?.telefone || '').replace(/\D/g, '');
    if (!conta_id || !telefone) return { ok: false, erro: 'conta_id e telefone obrigatorios' };
    try {
      // Busca EXATO e tambem por LIKE (pra pegar conta_id com _ no final)
      const exato = await query(
        `SELECT conta_id, telefone, ativo, fluxo_v2, criado_em, ultima_resp, dados_enviados
         FROM chat_ia_auto WHERE conta_id=$1 AND telefone=$2`,
        [conta_id, telefone]
      );
      const parecido = await query(
        `SELECT conta_id, telefone, ativo, fluxo_v2, criado_em, ultima_resp, dados_enviados
         FROM chat_ia_auto WHERE conta_id LIKE $1 AND telefone=$2`,
        [conta_id.replace(/_$/, '') + '%', telefone]
      );
      return { ok: true, query: { conta_id, telefone }, exato: exato.rows, parecido: parecido.rows };
    } catch (err) {
      return { ok: false, erro: err.message };
    }
  });

  // Debug: mostra qual URL o backend ESTA usando pra IA V1 e V2
  fastify.get('/webhook/chat-ia-debug-env', async () => {
    return {
      ok: true,
      N8N_UPSTREAM: getN8NUpstream(),
      IA_WEBHOOK: getIaWebhook(),
      IA_WEBHOOK_V2: getIaWebhookV2(),
      env_blackfriday: process.env.IA_BLACKFRIDAY_WEBHOOK || null,
      env_blackfriday_v2: process.env.IA_BLACKFRIDAY_WEBHOOK_V2 || null,
      env_n8n_upstream: process.env.N8N_UPSTREAM || null,
    };
  });

  // Teste manual: simula receber uma msg
  fastify.post('/webhook/chat-ia-auto-teste', async (req, reply) => {
    const b = req.body || {};
    const conta_id = String(b.conta_id || '').trim();
    const telefone = String(b.telefone || '').replace(/\D/g, '');
    const texto = String(b.texto || '').trim();
    if (!conta_id || !telefone || !texto) return reply.code(400).send({ ok: false, erro: 'conta_id, telefone e texto obrigatorios' });
    await processarInboundIa(fastify, { conta_id, telefone, texto, tipo: 'text' });
    return { ok: true };
  });
}
