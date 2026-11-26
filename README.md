# Estacionamiento v0.4

Sistema de estacionamento manual com Next.js, React, TypeScript e PWA. A interface abre em espanhol mexicano e os valores são exibidos em MXN.

| Modo | Banco | Situação |
| --- | --- | --- |
| LOCAL | SQLite | Operação na rede local, sem dependência de internet |
| CLOUD standalone | MongoDB Atlas | Operação online, sem fallback para SQLite |
| HYBRID | SQLite + fila transacional local | Operação local, aprovação do histórico e tarefas presenciais |
| CLOUD hybrid_replica | MongoDB Atlas | Painel remoto, API autenticada de recepção e fila de comandos. Transporte local automático pendente |

## Executar localmente

Use Node.js 22.13+ e Yarn. Copie o arquivo de exemplo e informe senhas iniciais próprias.

```powershell
yarn install --frozen-lockfile
Copy-Item .env.example .env.local
yarn dev
```

Use `APP_MODE=local`, `SQLITE_PATH=./data/parking.sqlite`, `ADMIN_USERNAME`, `ADMIN_PASSWORD` e `CASH_PASSWORD`. O fuso padrão é `America/Mexico_City`. Acesse `http://localhost:3000`. Em outro terminal, `yarn worker` mantém os backups periódicos e `yarn backup` gera uma cópia manual.

## Vercel e MongoDB Atlas

1. Importe o projeto Next.js na Vercel e selecione Node.js 22.x.
2. Configure `APP_MODE=cloud`, `CLOUD_ROLE=standalone`, `MONGODB_URI`, `MONGODB_DATABASE`, `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `CASH_PASSWORD` e, se necessário, `PARKING_TZ`. Use bancos e credenciais separados para teste e produção.
3. Configure o usuário de banco e a conectividade do Atlas para a implantação. A aplicação usa transações e cria índices na primeira requisição. Confira login, abertura, ticket e fechamento no ambiente de homologação.
4. Mantenha os segredos nas variáveis privadas da Vercel. A implantação CLOUD usa HTTPS e dispensa worker e arquivos de banco.

A primeira execução inicializa um banco vazio com as senhas fornecidas. Atualizações preservam as contas existentes. Consulte [Node.js na Vercel](https://vercel.com/docs/functions/runtimes/node-js/node-js-versions) e [variáveis da Vercel](https://vercel.com/docs/environment-variables).

## HYBRID e painel remoto

No servidor local, use `APP_MODE=hybrid`, `SQLITE_PATH`, `INSTALLATION_ID`, `CLOUD_URL` com a origem HTTPS autorizada e `SYNC_SECRET`. Entre como administrador para autorizar a preparação do histórico. O worker existente continua responsável pelos backups periódicos.

Na implantação separada da Vercel, use uma credencial Atlas com acesso de leitura e escrita no banco da réplica, incluindo permissão para listar coleções e criar índices. Use `APP_MODE=cloud`, `CLOUD_ROLE=hybrid_replica`, `MONGODB_DATABASE=estacionamiento_hybrid`, o mesmo `INSTALLATION_ID` e `SYNC_SECRET`, além de `MONGODB_URI` e das variáveis `REMOTE_ADMIN_*`. O painel fica em `/remote`. O painel aceita a credencial remota enquanto a primeira sincronização está pendente. Configure antes o UUID do administrador operacional vinculado. Depois da carga inicial, a conta vinculada precisa constar entre os administradores ativos da réplica. As rotas de sincronização exigem `SYNC_SECRET`; login e dashboard usam a credencial administrativa independente. O envio e o consumo de comandos pelo worker local permanecem pendentes.

## Testes

Se o servidor de desenvolvimento estiver aberto, defina `$env:PARKING_ISOLATED_BUILD = '1'` antes de compilar e testar. O build e os testes HTTP usam `.next-validation`, e a sessão de desenvolvimento continua em `.next`.

```powershell
yarn typecheck
yarn test
yarn build
yarn test:e2e
```

Use `TEST_MONGODB_URI` em um replica set de homologação para testar o standalone. O teste cria e remove um banco descartável com nome aleatório. Use `TEST_HYBRID_MONGO_URI` somente num replica set descartável em `127.0.0.1` para testar a réplica. Esse teste usa e remove o banco de teste `estacionamiento_hybrid`.

Veja [DOCUMENTACAO.md](DOCUMENTACAO.md) para regras, migração, restauração, arquitetura e limites da entrega.
