import Fastify from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import fastifyProxy from '@fastify/http-proxy';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { config, hasDb } from './config.js';
import { closePool } from './services/db.js';
import { stopBoss, getBoss, QUEUES } from './services/queue.js';
import healthRoutes from './routes/health.js';
import disparosRoutes from './routes/disparos.js';
import authRoutes from './routes/auth.js';
import contasRoutes from './routes/contas.js';
import conversasRoutes from './routes/conversas.js';
import aliasRoutes from './routes/aliases.js';
import acoesRoutes from './routes/acoes.js';
import enviarRoutes from './routes/enviar.js';
import editarRoutes, { ensureEditSchema } from './routes/editar.js';
import transcreverRoutes from './routes/transcrever.js';
import acessosRoutes from './routes/acessos.js';
import { ensureAcessoSchema, registrarAcesso, startAcessoLogCron } from './services/acesso-log.js';
import funilRoutes from './routes/funil.js';
import iaRoutes from './routes/ia.js';
import inboundRoutes from './routes/inbound.js';
import templatesRoutes from './routes/templates.js';
import matriculasRoutes from './routes/matriculas.js';
import triagemRoutes from './routes/triagem.js';
import gestaoRoutes from './routes/gestao.js';
import limpezaRoutes from './routes/limpeza.js';
import iaAutoRoutes from './routes/ia-auto.js';
import polosRoutes from './routes/polos.js';
import polosConsultaRoutes from './routes/polos-consulta.js';
import polosMatriculasSyncRoutes from './routes/polos-matriculas-sync.js';
import analisesRoutes from './routes/analises.js';
import blExportarRoutes from './routes/bl-exportar.js';
import consultaAlunoRoutes from './routes/consulta-aluno.js';
import gruposAtendimentoRoutes from './routes/grupos-atendimento.js';
import pescaRoutes from './routes/pesca.js';
import basesRoutes from './routes/bases.js';
import { processarJobDisparos } from './workers/disparos.worker.js';
import { startTriagemEngine } from './crons/triagem-engine.js';
import { startRedistribuicaoFila } from './crons/redistribuicao-fila.js';
import { startAutoFinalizarInteresse } from './crons/auto-finalizar-interesse.js';
import { startFollowupSemResposta } from './crons/followup-sem-resposta.js';
import { startAutoFinalizarLinkSocial } from './crons/auto-finalizar-link-social.js';
import { startAutoFilaHorario } from './crons/auto-fila-horario.js';
import { startVapoTimeout } from './crons/vapo-timeout.js';
import { startIaAutoPolling } from './crons/ia-auto-polling.js';
import { startAgendadosDisparar } from './crons/agendados-disparar.js';
import { startPescaAtribuir } from './crons/pesca-atribuir.js';
import { startBasesSync } from './crons/bases-sync.js';

// URL do n8n (upstream dos webhooks /webhook/*)
const N8N_UPSTREAM = process.env.N8N_UPSTREAM || 'https://plano-acao-high-performace-n8n.szlqqi.easypanel.host';

const __dirname = dirname(fileURLToPath(import.meta.url));
const publicDir = join(__dirname, '..', 'public');

const fastify = Fastify({
  logger: {
    level: config.logLevel,
    transport: { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss' } },
  },
  // 25 MB: cobre mídia WhatsApp até 16MB em base64 (~21MB) + headers
  bodyLimit: 25 * 1024 * 1024,
  // EasyPanel tem proxy na frente — le o IP real do x-forwarded-for
  trustProxy: true,
});

// Parser pra text/plain: o login.html (e várias páginas antigas) mandam
// body JSON com Content-Type: text/plain pra fugir de CORS preflight.
// Sem esse parser, req.body fica string crua e p()/req.body[x] vira undefined.
fastify.addContentTypeParser('text/plain', { parseAs: 'string' }, (req, body, done) => {
  if (!body) return done(null, {});
  try { done(null, JSON.parse(body)); }
  catch (_) { done(null, { _raw: body }); }
});

await fastify.register(cors, { origin: true });

// Rotas API primeiro (prioridade)
await fastify.register(healthRoutes);
await fastify.register(disparosRoutes, { prefix: '/api' });
await fastify.register(authRoutes, { prefix: '/api' });
await fastify.register(contasRoutes, { prefix: '/api' });

// Conversas/Contadores + aliases /webhook/*: TODOS registrados ANTES do proxy
// pra ter prioridade sobre o proxy pro n8n
await fastify.register(conversasRoutes);
await fastify.register(aliasRoutes);
await fastify.register(acoesRoutes);
await fastify.register(enviarRoutes);
await fastify.register(editarRoutes);
await fastify.register(transcreverRoutes);
await fastify.register(funilRoutes);
await fastify.register(iaRoutes);
await fastify.register(inboundRoutes);
await fastify.register(templatesRoutes);
await fastify.register(matriculasRoutes);
await fastify.register(triagemRoutes);
await fastify.register(gestaoRoutes);
await fastify.register(limpezaRoutes);
await fastify.register(iaAutoRoutes);
await fastify.register(polosRoutes);
await fastify.register(polosConsultaRoutes);
await fastify.register(polosMatriculasSyncRoutes);
await fastify.register(analisesRoutes);
await fastify.register(blExportarRoutes);
await fastify.register(consultaAlunoRoutes);
await fastify.register(gruposAtendimentoRoutes);
await fastify.register(pescaRoutes);
await fastify.register(basesRoutes);
await fastify.register(acessosRoutes);

// Hook de log de acesso: roda em toda request, grava agregado por (ip+rota+minuto)
fastify.addHook('onResponse', async (req, reply) => {
  try {
    const usuario = req.headers?.['x-usuario'] || '';
    registrarAcesso(req, reply, usuario);
  } catch (_) { /* nunca quebra a resposta */ }
});

// JSON do root — exposto em /api/info pra deixar o / servir o index.html
fastify.get('/api/info', async () => ({
  service: 'chat-backend',
  version: '0.2.0',
  dry_run: config.dryRun,
  has_db: hasDb(),
  conta_fixa: config.contaFixa || null,     // null = modo multi-conta; "meta_XXX" = instância dedicada
  conta_label: config.contaLabel || null,   // ex: "VLC Educacional Curitiba"
  endpoints: [
    'POST /api/auth/login',
    'GET  /health',
    'GET  /health/db',
    'POST /api/disparos/criar',
    'GET  /api/disparos/list',
    'GET  /api/contas',
  ],
}));

// Proxy pra n8n — todos os /webhook/* passam direto pro n8n antigo
// Isso deixa o chat.html original funcionar sem trocar nenhuma URL
await fastify.register(fastifyProxy, {
  upstream: N8N_UPSTREAM,
  prefix: '/webhook',
  rewritePrefix: '/webhook',
  http2: false,
  replyOptions: {
    rewriteRequestHeaders: (req, headers) => ({ ...headers, host: new URL(N8N_UPSTREAM).host }),
  },
});

// Estáticos: serve chat.html, disparos.html, login.html etc da pasta public
// Index: login.html pra quem vai no / direto
await fastify.register(fastifyStatic, {
  root: publicDir,
  prefix: '/',
  index: ['login.html'],
});

// Graceful shutdown
async function shutdown(signal) {
  fastify.log.info(`${signal} recebido — encerrando...`);
  try {
    await fastify.close();
    await stopBoss();
    await closePool();
    process.exit(0);
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

try {
  await fastify.listen({ port: config.port, host: '0.0.0.0' });
  fastify.log.info(`Servidor ouvindo em http://localhost:${config.port}`);
  if (!hasDb()) {
    fastify.log.warn('⚠️  DATABASE_URL vazio — rotas que usam DB vão retornar 503.');
  }
  if (config.dryRun) {
    fastify.log.warn('⚠️  DRY_RUN=true — envios Meta serão simulados, não reais.');
  }

  // Garante colunas de edição de msg (editado_em, texto_original) ao subir
  if (hasDb()) {
    ensureEditSchema().catch(err => fastify.log.error('ensureEditSchema:', err.message));
    ensureAcessoSchema().catch(err => fastify.log.error('ensureAcessoSchema:', err.message));
    startAcessoLogCron();
  }

  // Cron embutido: recupera msgs presas em 'em_envio' + recalcula contadores
  // Roda a cada 2 min. Nao depende de servico separado no EasyPanel.
  if (hasDb()) {
    const rodarCron = async () => {
      try {
        await fastify.inject({ method: 'GET', url: '/health' }).catch(() => {}); // keepalive
        const { query } = await import('./services/db.js');
        await query(`
          UPDATE chat_disparos_msgs
          SET status = 'pendente'
          WHERE status = 'em_envio' AND enviado_em < NOW() - INTERVAL '10 minutes'
        `);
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
      } catch (err) {
        fastify.log.error('[cron-contadores] ' + err.message);
      }
    };
    setInterval(rodarCron, 2 * 60 * 1000);
    setTimeout(rodarCron, 15 * 1000); // Roda 15s depois do boot pra pegar o atraso atual
  }

  // Engine de triagem: substitui o workflow-triagem-cron.json do n8n.
  // Usa fastify.inject pra reaproveitar /webhook/chat-enviar e /webhook/chat-conversa-finalizar.
  if (hasDb()) {
    startTriagemEngine(fastify);
    startRedistribuicaoFila(fastify);
    startAutoFinalizarInteresse(fastify);
    startFollowupSemResposta(fastify);
    startAutoFinalizarLinkSocial(fastify);
    startAutoFilaHorario(fastify);
    // VAPO desativado a pedido do usuário (2026-12-10) — não realoca mais
    // leads sem primeira resposta. O painel /webhook/chat-vapo-listar continua
    // mostrando o histórico antigo. Pra reativar, descomente abaixo.
    // startVapoTimeout(fastify);
    startIaAutoPolling(fastify);
    startAgendadosDisparar(fastify);
    startPescaAtribuir(fastify);
    startBasesSync(fastify);
  }

  // Worker embutido no mesmo processo (evita problemas de health check em serviço separado)
  // Habilita setando WORKER_ENABLED=true
  if (String(process.env.WORKER_ENABLED || 'false').toLowerCase() === 'true' && hasDb()) {
    try {
      const boss = await getBoss();
      if (boss) {
        await boss.work(
          QUEUES.DISPAROS,
          { teamSize: 1, teamConcurrency: 1, newJobCheckInterval: 2000 },
          async (job) => await processarJobDisparos(job)
        );
        fastify.log.info('[worker-embutido] disparos escutando fila pg-boss (concurrency=1)');
      }
    } catch (err) {
      fastify.log.error('[worker-embutido] falha ao iniciar: ' + err.message);
    }
  }
} catch (err) {
  fastify.log.error(err);
  process.exit(1);
}
