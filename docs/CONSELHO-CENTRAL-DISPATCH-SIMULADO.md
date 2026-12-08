# Conselho Central: execução simulada (R$ 0)

Integração **exclusivamente local**, baseada no PR #12, revisão
`08572b410c46a6f7bf956101cd8e8fba6af36fde`. O roteador original é reutilizado.
Nenhum agente real, provedor, chave de API ou serviço externo é usado. Os centavos do
livro-caixa e os recibos são fictícios; não provam proteção de cobrança real nem
conformidade do adaptador de agentes.

## Testar

Requer Node.js 24 com `node:sqlite` (sem dependências npm). No Termux, confira o
runtime instalado com `node -p 'typeof require("node:sqlite").DatabaseSync'`.
Não é necessário instalar nada para ler o patch; a simulação não foi validada no
seu Termux. Rode dentro do repositório, em uma cópia de trabalho separada:

```sh
node scripts/test_model_router.mjs
node --test scripts/test_council_mock_dispatcher.mjs
```

Os testes criam SQLite descartável e incluem uma corrida com duas conexões
independentes. A alteração do workflow adiciona o teste ao CI, mas nenhum CI
remoto foi disparado para validar este patch.

## Contrato desta simulação

- O processo local passa o escopo conhecido (projeto, repositório, branch e
  revisão), o caminho de um SQLite dedicado e autorizações simuladas por tarefa,
  com limite em centavos e expiração. Não aceite essa configuração diretamente
  de quem envia a tarefa. Todos os processos da mesma simulação devem usar o mesmo
  arquivo. Não reutilize um banco do Radar ou outro banco operacional.
- Só são aceitas tarefas sintéticas. A função recebe o envelope reduzido
  (identidade da tarefa, da tarefa-pai e do papel, escopo e dados de roteamento);
  o adaptador operacional e a verificação dos recursos, papéis e dependências
  do plano completo continuam fora deste módulo.
- O roteador prioriza execução local e a opção gratuita fictícia. Para simular
  uma rota paga, é necessária uma autorização local daquele projeto e tarefa.
  Uma alegação de aprovação no próprio envelope não tem efeito. O Radar é
  excluído da rota paga mesmo com uma autorização fictícia.
- A transação SQLite verifica os limites simulados do projeto e do mês, e
  registra a reserva antes da execução simulada. Uma tentativa duplicada não
  executa de novo. O mês da reserva segue o horário de Brasília.
- A rejeição conhecida libera a reserva. Uma resposta perdida mantém a reserva
  até a conciliação com a evidência interna do simulador. Se não há evidência,
  a reserva permanece. Uma divergência acima do reservado fica registrada e
  bloqueia novas rotas pagas simuladas nesse banco.
- Não há opção, transporte ou ponto de configuração para ativar um provedor real.
  `actual_spend_cents` é sempre zero.

## Aplicar o patch

Partindo de um checkout da revisão indicada, rode
`git apply --check /caminho/conselho-central-execucao-simulada.patch`.
Se a checagem passar, rode `git apply` no mesmo arquivo e repita os testes.
Esta fase não altera a branch principal nem aciona implantação.
