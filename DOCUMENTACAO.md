# Estacionamiento — documentação técnica e funcional

## 1. Histórico e status

| Versão | Entrega |
| --- | --- |
| 0.2 | Protótipo local com regras operacionais, SQLite, autenticação, PWA experimental e backup periódico |
| 0.3 | Persistência compartilhada SQLite/MongoDB, CLOUD standalone, fila SQLite híbrida, revisão de caixa, preços, tickets e PWA |
| 0.4 | Protocolo híbrido, receptor transacional, painel remoto, carga inicial sob consentimento e serviços locais de comandos |

A v0.3 compreendia LOCAL, CLOUD standalone e a fila transacional do HYBRID. A v0.4 acrescenta a preparação local do histórico, a recepção autenticada, a réplica, o painel e os serviços locais de comandos. O transporte automático local permanece pendente. Não houve publicação na Vercel nem migração de dados reais para o Atlas.

## 2. Escopo e perfis

Estacionamento manual no México. Placa obrigatória. Modelo, cor e observações opcionais. Identificação por placa ou folio. Capacidade configurável e confirmação para entrada acima da capacidade. Cobrança por tempo ou diária. Dinheiro físico e cartão com aprovação manual em maquininha independente. Sem mensalistas, cancelas, OCR de placas, categorias de veículos ou integração com maquininha.

- **Administrador:** entradas, saídas, pagamentos, impressão, caixa, movimentações manuais, relatórios, usuários, configurações, auditoria e senha de autorização.
- **Operador:** entradas, saídas, pagamentos e impressão. O histórico visível é do dia do estabelecimento e inclui veículos ativos de dias anteriores. Abertura e fechamento exigem senha de autorização. Relatórios completos, movimentações manuais e administração são restritos ao administrador.

## 3. Regras de cobrança e ticket

- O preço da diária, as faixas e a tolerância vigentes constam no snapshot de cada entrada. Alterações nesses valores incrementam a versão tarifária dos novos registros. Entradas legadas conservam seu snapshot. A versão ausente é interpretada como a versão inicial para evoluir configurações.
- O tempo usa minutos completos decorridos. O motor calcula `E = max(1, minutos − tolerância)`, cobra blocos completos da maior faixa e arredonda o resto para a menor faixa que o cubra. Atingir exatamente o limite acrescido da tolerância mantém a faixa anterior. A tolerância incide uma vez. O preço por tempo pode ultrapassar a diária.
- A diária pode ser paga na entrada ou na saída. O pagamento antecipado evita nova cobrança. Dinheiro insuficiente bloqueia a operação e o troco é calculado. Cartão depende de confirmação externa.
- Placa ativa, caixa aberto e pagamento não estornado por veículo têm restrições de unicidade. O ticket é gerado após confirmar a entrada. Reimpressões usam os valores originais, o folio, a data de entrada, a modalidade e a situação do pagamento registrada no servidor. A interface imprime com `window.print()` e CSS de 58/80 mm. O operador deve selecionar o papel correspondente no driver da impressora.
- A interface usa MXN e converte campos para centavos inteiros com validação decimal. A data da operação segue `PARKING_TZ`. A moeda é formatada em `es-MX` mesmo ao selecionar outro idioma. Espanhol mexicano permanece padrão com português e inglês disponíveis nas preferências existentes.

A interpretação atual da diária em múltiplas jornadas é uma única cobrança até a saída. Horários e feriados são aceitos na configuração, mas ainda não têm interface de edição nem aplicação automática sobre a operação. Ticket e requisitos fiscais devem ser homologados no estabelecimento.

## 4. Caixa, jornadas e relatórios

Um caixa compartilhado por banco. A abertura grava saldo inicial, instante e usuário na mesma transação. O valor de MXN 500 é sugestão editável. Os fundos de cada abertura são preservados no histórico.

O fechamento mostra fundo, recebimentos líquidos em dinheiro, cartão, entradas e retiradas manuais, valores marcados como estorno, receita líquida e saldo físico. Saldo esperado = fundo + dinheiro líquido + entradas manuais − retiradas manuais. O saldo usa pagamentos não estornados para evitar contar duas vezes os estornos. O cartão integra a receita, e apenas o dinheiro afeta o saldo físico. O operador informa o dinheiro contado e o sistema calcula contado − esperado. A justificativa de divergência e a confirmação com veículos ativos foram preservadas. Se o saldo esperado mudar após a leitura do resumo, atualize-o antes de confirmar.

Movimentações manuais guardam caixa, usuário, data, motivo e valor. O sinal persistido representa o tipo de ajuste. Movimentações e fundo inicial ficam separados da receita. O sistema preserva o histórico e impede cancelamento de registro com pagamento vigente. A criação e reversão de estornos ainda exigem um fluxo financeiro aprovado e implementado.

## 5. Arquitetura e persistência

| Perfil | Caminho operacional | Processo auxiliar |
| --- | --- | --- |
| LOCAL | SQLite WAL, uma instalação em LAN | Worker local de backup |
| CLOUD standalone | MongoDB com transações, via runtime Node.js da Vercel | Serviços de backup do Atlas conforme o plano |
| HYBRID | SQLite WAL, fila transacional e preparação de carga inicial | Worker de backup. Transporte remoto automático pendente |
| CLOUD hybrid_replica | MongoDB em `estacionamiento_hybrid`, painel e endpoints próprios | Receptor autenticado e fila de comandos |

`lib/database/types.ts` define interfaces assíncronas por entidade e unidade de trabalho. Tarifas reutilizam o repositório de configuração e relatórios leem os repositórios de caixa, pagamentos e movimentações. `lib/database/factory.ts` carrega o adaptador escolhido sob demanda. `lib/operations.ts` concentra as regras operacionais e `lib/tariffs.ts` mantém o motor original.

- **SQLite:** `lib/database/sqlite.ts` encapsula SQL parametrizado. Usa transações, WAL, chaves estrangeiras e índices parciais. Leituras e escritas são serializadas na conexão do processo. Escritas usam `BEGIN IMMEDIATE`. A migração cria tabelas auxiliares e preenche UUIDs sem renumerar registros, substituir senhas ou apagar registros. Fólios e referências legadas permanecem numéricos. A migração deve ser precedida por um backup do ambiente real.
- **MongoDB:** `lib/database/mongo.ts` usa o driver oficial, reaproveita a conexão, cria índices idempotentes, atribui UUIDs e utiliza contadores para fólios/IDs numéricos. Uma escrita no documento de controle serializa transações antes de leituras de negócio, reduzindo risco de decisões conflitantes entre clientes. Operações de cada sessão são sequenciais. Um erro do MongoDB deixa o CLOUD indisponível. O build e o servidor CLOUD dispensam armazenamento SQLite. [Transações do driver MongoDB](https://www.mongodb.com/docs/drivers/node/current/crud/transactions/)

Coleções e tabelas principais: users, auth, attempts, settings, vehicles, payments, cash, movements, audit, requests e outbox. Instantes em epoch UTC, dia comercial em YYYY-MM-DD no fuso do estabelecimento, valores em centavos. Usuários excluídos permanecem desativados e podem ser reativados pelo mesmo nome com nova senha. Auditoria mantém operador, data, ação e referência do registro.

## 6. API e segurança

`GET /api/state` e `GET /api/cash/summary` retornam dados conforme o perfil. As rotas POST cobrem login/logout, consulta de preço, entrada/saída, caixa, ajustes, usuários e configurações. A rota não contém SQL ou comandos do driver de MongoDB. A interface consulta `state` a cada três segundos.

O bootstrap cria o administrador e a senha independente de caixa em transação e jamais sobrescreve credenciais existentes. Senhas usam scrypt com sal. O token aleatório viaja em cookie HttpOnly, SameSite estrito e Secure no CLOUD, com hash no banco, validade e revogação. As APIs autenticadas usam `private, no-store`. POST valida origem quando o navegador envia o cabeçalho e rejeita requisições cross-site declaradas. Tentativas incorretas são limitadas por conta. Validação e autorização são executadas no servidor.

A interface envia `Idempotency-Key` em mutações financeiras e conserva a chave em memória para repetir uma solicitação com resultado desconhecido. O servidor guarda a resposta na mesma transação, verifica a identidade e o conteúdo da requisição e rejeita reaproveitamento para outra operação. Clientes externos devem enviar uma chave estável por operação. A estratégia de retomada após fechar ou recarregar o navegador está pendente.

## 7. Fila híbrida e fronteira remota

Com `APP_MODE=hybrid` e um `INSTALLATION_ID` estável, alterações locais geram eventos incrementais na mesma transação. O evento contém UUID, sequência, tipo, instalação, referência, versão do formato, data, payload e colunas para estado, tentativas, última tentativa, erro e confirmação. A projeção de usuário exclui hashes e senhas. Sessões de login ficam fora da fila. Configurações sincronizáveis são selecionadas por campo. O administrador pode ver eventos pendentes no cabeçalho.

A v0.4 implementa o receptor, a confirmação idempotente, a preparação da importação inicial e a fila de comandos remotos. A revisão automática bloqueou a ligação do transporte automático. A especificação autoriza o destino configurado pelo proprietário, mas não havia uma origem HTTPS concreta preenchida em `CLOUD_URL` durante esta tarefa. O SQLite mantém os eventos e o worker continua fazendo backups. Sem um transmissor habilitado a fila cresce, os comandos aguardam um consumidor e a ocupação exibida na réplica representa o último dado recebido. O modo LOCAL independe da fila.

## 8. PWA e conexão

Manifest em es-MX, modo standalone e ícones existentes de 192/512 px. O Service Worker guarda o shell público e recursos estáticos, com cache versionado e sem armazenamento de chamadas da API. O IndexedDB recupera modelo, cor e terminal do rascunho de entrada por usuário. Placa, observações, dados financeiros, senhas e tokens ficam fora desse armazenamento. O logout limpa o rascunho local. Enquanto a tela permanece aberta, os outros campos podem permanecer em memória durante uma interrupção. Pagamentos e movimentações dependem do servidor.

A instalação na LAN exige HTTPS com certificado confiável fora de localhost. Imprima e instale a PWA em Chrome/Edge no equipamento final para homologação. O cache não substitui backup.

## 9. Backup e restauração

O worker LOCAL/HYBRID usa `VACUUM INTO` em uma conexão somente leitura, no intervalo configurado. `yarn backup` executa uma cópia manual. Os resultados aparecem no terminal e em `backup.log`; a retenção padrão das cópias v0.3 é 30 dias. O worker pode ficar no Agendador de Tarefas do Windows ou serviço equivalente. Mantenha pasta e banco com acesso restrito. A política de retenção de cópias v0.2 deve ser revista separadamente.

Para restaurar, pare o aplicativo e o worker. Preserve o banco atual e eventuais arquivos WAL/SHM em outro diretório. Verifique a cópia num banco de teste com `PRAGMA integrity_check` e confira usuários, veículos ativos e caixa. Só depois coloque a cópia verificada no `SQLITE_PATH` e reinicie. Teste o login e a integridade antes de retomar a operação.

Em CLOUD, configure o backup do Atlas conforme o plano contratado. Recursos de snapshots, retenção e recuperação pontual variam por plano e configuração. Valide a restauração em um banco separado; bancos temporários da Vercel ficam fora da estratégia. O armazenamento externo criptografado de cópias híbridas permanece pendente. [Backup e recuperação no Atlas](https://www.mongodb.com/docs/atlas/backup-restore-cluster/)

## 10. Arquivos da v0.3

| Mudança | Arquivos |
| --- | --- |
| Criados | `lib/database/types.ts`, `lib/database/bootstrap.ts`, `lib/database/factory.ts`, `lib/database/sqlite.ts`, `lib/database/mongo.ts`, `lib/environment.ts`, `lib/security.ts`, `lib/operations.ts`, `lib/outbox.ts`, `lib/money.ts`, `lib/drafts.ts`, `tests/storage.test.cjs`, `tests/e2e.test.cjs` |
| Modificados | `app/api/[...path]/route.ts`, `app/page.tsx`, `app/style.css`, `lib/i18n.ts`, `public/manifest.webmanifest`, `public/sw.js`, `scripts/worker.mjs`, `package.json`, `.env.example`, `README.md`, `DOCUMENTACAO.md` |
| Substituído | `lib/db.ts` foi distribuído pelos adaptadores e módulos de inicialização e segurança. |

O driver MongoDB já era dependência do projeto. O conjunto de dependências e o lockfile foram preservados.

## 11. Verificação executada

- `yarn install --frozen-lockfile --offline`, `yarn typecheck` e build de produção em modo CLOUD concluídos. O build não criou o SQLite no caminho de teste.
- `yarn test` passou com 21 casos, incluindo paridade operacional em um replica set MongoDB 8.0 temporário. `yarn test:e2e` passou com 4 casos HTTP contra o build de produção, abrangendo LOCAL com backup e verificação de integridade, HYBRID com fila local, CLOUD operacional e CLOUD indisponível sem fallback.
- Edge headless com perfil descartável verificou Service Worker ativo, recuperação do rascunho após recarregar, bloqueio de envio sem conexão e limpeza do rascunho no logout. Instalação standalone no Windows e impressão física continuam em homologação.

## 12. Homologação e decisões pendentes

- Rodar `yarn test`, `yarn build`, `yarn typecheck` e `yarn test:e2e`. Para repetir a paridade do MongoDB em banco isolado, usar `TEST_MONGODB_URI` de um replica set de teste.
- Homologar conectividade Atlas/Vercel e comportamento na recuperação de falhas em produção. Verificar concorrência, inspeção do histórico e backups no ambiente final.
- Validar impressão física 58/80 mm, falha de impressão, instalação Chrome/Edge e recuperação de rascunho no navegador. Decisões provisórias: fuso da cidade, retenção, tratamento de múltiplas jornadas, horários e feriados, estornos e exportação de relatórios.
- Delimitar destino e autoridade da comunicação híbrida antes de abrir endpoints remotos. Avaliar autenticação reforçada de administradores remotos, volumes de polling/histórico, retenção da fila e fiscalização local.
