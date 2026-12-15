// Cron bases-sync: popula bases automáticas (ex: Treble Finalizados)
// puxando conversas finalizadas que tenham motivos configurados pela base.
//
// Roda a cada 15 min por padrão (BASES_SYNC_MS).
// Usa ON CONFLICT DO NOTHING no telefone: lead já importado (consumido ou não)
// não entra de novo mesmo que o chat finalize várias vezes.

import { hasDb } from '../config.js';
import { syncTodasBasesAutomaticas } from '../routes/bases.js';

const INTERVAL_MS = parseInt(process.env.BASES_SYNC_MS || '900000', 10); // 15 min

async function tick(fastify) {
  if (!hasDb()) return;
  try {
    const r = await syncTodasBasesAutomaticas();
    if (r && r.adicionados > 0) {
      fastify.log.info(`[bases-sync] ${r.adicionados} lead(s) em ${r.bases} base(s) auto`);
    }
  } catch (err) {
    fastify.log.error(`[bases-sync] tick falhou: ${err.message}`);
  }
}

export function startBasesSync(fastify) {
  if (!hasDb()) {
    fastify.log.warn('[bases-sync] sem DB - nao iniciado');
    return;
  }
  // Atrasa a primeira execução em 20s pra dar tempo do ensureSchema rodar
  setTimeout(() => tick(fastify), 20000);
  setInterval(() => tick(fastify), INTERVAL_MS);
  fastify.log.info(`[bases-sync] iniciado, intervalo=${INTERVAL_MS}ms`);
}
