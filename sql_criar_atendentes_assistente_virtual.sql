-- 47 usuarios UniFECAF - Assistente Virtual, senha 102030, papel USER, ativo=true
-- Conta 'UniFECAF - Assistente Virtual' resolvida por nome via subquery

DO $$
DECLARE
  v_conta_id text;
BEGIN
  SELECT codigo INTO v_conta_id
    FROM chat_contas
    WHERE nome ILIKE '%assistente%virtual%'
    ORDER BY nome LIMIT 1;

  IF v_conta_id IS NULL THEN
    RAISE EXCEPTION 'Conta ''UniFECAF - Assistente Virtual'' NAO encontrada em chat_contas';
  END IF;

  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('luana.silva', 'LUANA SILVA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('jeniffer.santos', 'JENIFFER SANTOS', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('isabela.santos', 'ISABELA SANTOS', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('bruna.teixeira', 'BRUNA TEIXEIRA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('nicolle.lima', 'NICOLLE LIMA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('lohany.vieira', 'LOHANY VIEIRA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('nayara.oliveira', 'NAYARA OLIVEIRA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('julia.oliveira', 'JULIA OLIVEIRA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('julio.basseti', 'JULIO BASSETI', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('samuel.santos', 'SAMUEL SANTOS', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('kathleen.sousa', 'KATHLEEN SOUSA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('marcosvinicius.santos', 'MARCOSVINICIUS SANTOS', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('josivania.silva', 'JOSIVANIA SILVA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('tamires.americo', 'TAMIRES AMERICO', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('tatiane.ribeiro', 'TATIANE RIBEIRO', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('emily.silva', 'EMILY SILVA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('jamilly.souza', 'JAMILLY SOUZA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('mariaalyne.santos', 'MARIAALYNE SANTOS', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('gyovanna.nogueira', 'GYOVANNA NOGUEIRA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('alexsander.oli', 'ALEXSANDER OLI', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('erick.santana', 'ERICK SANTANA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('sandy.rodrigues', 'SANDY RODRIGUES', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('thalina.almeida', 'THALINA ALMEIDA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('victoria.souza', 'VICTORIA SOUZA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('tiffany.silva', 'TIFFANY SILVA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('larissa.viana', 'LARISSA VIANA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('danilo.figueredo', 'DANILO FIGUEREDO', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('ana.hengles', 'ANA HENGLES', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('adriana.souza', 'ADRIANA SOUZA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('aline.salles', 'ALINE SALLES', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('amanda.santos', 'AMANDA SANTOS', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('andressa.santos', 'ANDRESSA SANTOS', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('andreza.lima', 'ANDREZA LIMA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('beatriz.santos', 'BEATRIZ SANTOS', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('emilly.zanelato', 'EMILLY ZANELATO', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('erica.almeida', 'ERICA ALMEIDA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('erick.almeida', 'ERICK ALMEIDA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('franciele.santos', 'FRANCIELE SANTOS', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('igor.viana', 'IGOR VIANA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('juliana.santos', 'JULIANA SANTOS', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('lucas.conceicao', 'LUCAS CONCEICAO', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('michele.reis', 'MICHELE REIS', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('nathalia.cristina', 'NATHALIA CRISTINA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('nicolly.pereira', 'NICOLLY PEREIRA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('pedro.souza', 'PEDRO SOUZA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('rafaela.lacerda', 'RAFAELA LACERDA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('raffaela.silva', 'RAFFAELA SILVA', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];
  INSERT INTO chat_atendentes (usuario, nome, senha, papel, ativo, contas_permitidas)
    VALUES ('vanessa.santos', 'VANESSA SANTOS', '102030', 'USER', true, ARRAY[v_conta_id])
    ON CONFLICT (usuario) DO UPDATE SET
      nome=EXCLUDED.nome, senha='102030', ativo=true, papel='USER',
      contas_permitidas=ARRAY[v_conta_id];

  RAISE NOTICE '47 atendentes inseridos/atualizados para conta_id %', v_conta_id;
END $$;

SELECT usuario, nome, papel, ativo, contas_permitidas FROM chat_atendentes
  WHERE senha='102030' ORDER BY usuario;
