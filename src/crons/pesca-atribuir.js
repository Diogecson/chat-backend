// Cron pesca-atribuir: quando o lead responde a um disparo marcado com
// pesca_consultor=X, atribui a conversa pro consultor X automaticamente
// e zera a marca de pesca.
//
// Regras:
// - Só mexe em conversas com pesca_consultor preenchido E atendente='' E finalizada=false
// - Só atribui depois que houve inbound MAIS NOVO que o atribuido_em do disparo
//   (= o lead realmente respondeu APÓS o disparo)
// - Nunca rouba dono vivo (segurança extra: UPDATE condicional em atendente='')
// - Grupos (pesca_grupo_id) NÃO são tratados aqui — eles ficam na aba Pesca
//   pros membros pescarem manualmente
//
// Reentrada segura: se duas réplicas rodarem ao mesmo tempo, o UPDATE
// condicional (WHERE atendente='') garante que só uma linha ganha.

import { query } from '../services/db.js';
import { hasDb } from '../config.js';

const INTERVAL_MS = parseInt(process.env.PESCA_ATRIBUIR_MS || '30000', 10); // 30s

async function tick(fastify) {
  if (!hasDb()) return;
  try {
    const r = await query(`
      WITH candidatos AS (
        SELECT cd.conta_id, cd.telefone, LOWER(cd.pesca_consultor) AS consultor
          FROM chat_conversa_dono cd
         WHERE cd.pesca_consultor IS NOT NULL
           AND cd.pesca_consultor <> ''
           AND COALESCE(cd.atendente,'') = ''
           AND COALESCE(cd.finalizada, false) = false
           AND EXISTS (
             SELECT 1 FROM chat_mensagens m
              WHERE m.conta_id = cd.conta_id AND m.telefone = cd.telefone
                AND m.direcao = 'in'
                AND m.timestamp > COALESCE(cd.atribuido_em, '-infinity'::timestamptz)
           )
         LIMIT 200
      )
      UPDATE chat_conversa_dono cd
         SET atendente = c.consultor,
             pesca_consultor = NULL,
             atribuido_em = NOW(),
             atribuido_por = 'pesca_auto:disparo_respondido'
        FROM candidatos c
       WHERE cd.conta_id = c.conta_id
         AND cd.telefone = c.telefone
         AND COALESCE(cd.atendente,'') = ''
      RETURNING cd.conta_id, cd.telefone, cd.atendente
    `);
    if (r.rowCount && fastify?.log) {
      fastify.log.info(`[pesca-atribuir] ${r.rowCount} conversa(s) atribuida(s) automaticamente`);
    }
  } catch (err) {
    if (fastify?.log) fastify.log.error('[pesca-atribuir] tick: ' + err.message);
    else console.error('[pesca-atribuir]', err.message);
  }
}

export function startPescaAtribuir(fastify) {
  if (!hasDb()) {
    fastify.log.warn('[pesca-atribuir] sem DB — nao iniciado');
    return;
  }
  setTimeout(() => tick(fastify), 10000); // delay inicial pra dar tempo do ensureSchema rodar
  setInterval(() => tick(fastify), INTERVAL_MS);
  fastify.log.info(`[pesca-atribuir] iniciado, intervalo=${INTERVAL_MS}ms`);
}
