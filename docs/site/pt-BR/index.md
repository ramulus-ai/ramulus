---
title: Introdução ao Ramulus
description: "Use o Ramulus em todos os seus dispositivos. Organize os agentes de programação na árvore de projetos e acompanhe várias tarefas em painéis lado a lado."
section: getting-started
order: 1
---

# Introdução ao Ramulus

[English](../en/index.md)

**O Ramulus é um ambiente de trabalho local para agentes de programação.** Inicie uma tarefa no celular, revise as alterações no navegador e retome a conversa no computador. No aplicativo para desktop, no iOS, no Android e na web, você pode executar comandos, trabalhar com arquivos, distribuir tarefas e aprovar ações.

Você pode [iniciar um PWA local com npm](getting-started/quickstart.md#npm), parear um computador em [ramulus.app](https://ramulus.app) ou baixar o aplicativo para desktop. Os projetos e Agents são executados no computador conectado.

## Por que o Ramulus

- **Uma árvore de projetos, vários painéis.** A barra lateral esquerda agrupa espaços de trabalho e árvores de trabalho do Git por projeto. Expanda um agente para ver suas subtarefas, sessões do navegador e terminais. Divida a tela para acompanhar a conversa, as alterações no código e os resultados dos testes ao mesmo tempo. No celular, os dois painéis ficam um acima do outro na vertical ou lado a lado na horizontal, se houver espaço.
- **Agendamento por dependências.** Um agente coordena o lançamento e distribui os testes e a redação das notas da versão entre espaços de trabalho distintos. O agente de testes pode delegar as tarefas por plataforma. No grafo de orquestração, conecte os dois testes à revisão final para que ela aguarde ambos os resultados. Use árvores de trabalho separadas para isolar as alterações em paralelo.
- **Suas ferramentas de sempre.** O Ramulus integra pelo menos 21 agentes, entre eles Codex, Claude Code e Gemini CLI, por meio das interfaces de linha de comando e dos protocolos de cada um. Você mantém suas contas e seus fluxos de aprovação. Por padrão, as habilidades integradas são carregadas de diretórios privados de cada sessão.
- **Você escolhe onde usar as extensões.** Na biblioteca, atribua habilidades, servidores MCP e instruções por agente e espaço de trabalho. A sincronização nativa vem ativada e grava as entradas gerenciadas nos arquivos de configuração das ferramentas. Você pode visualizar as atribuições, resolver conflitos, restaurar backups ou desativar a sincronização.
- **Acompanhe e assuma o controle.** Com o Computer Use, os agentes operam as janelas autorizadas. O Ramulus Browser permite verificar páginas da web. Com a interface generativa (GenUI), explore relatórios de testes e compare opções em cartões interativos executados em um ambiente isolado na própria conversa.

## Escolha seu caminho

| Objetivo | Comece por aqui |
| --- | --- |
| Baixar o Ramulus ou executá-lo com npm ou a partir do código-fonte | [Início Rápido](getting-started/quickstart.md) |
| Entender Host, Project, Workspace, Worktree e Agent | [Conceitos Fundamentais e Modelo de Trabalho](getting-started/work-model.md) |
| Conectar Claude Code, Codex, OpenCode ou ACP personalizado | [21+ Agents Externos Integrados](agents/overview.md) |
| Executar agentes em paralelo em Git Worktrees empilhados | [Workbench e Git Worktrees](guides/workbench-and-worktrees.md) |
| Coordenar DAGs multiagente, forks e pacotes de contexto | [Orquestração Multiagente](guides/orchestration.md) |
| Parear seu celular ou implantar um Relay E2EE auto-hospedado | [Multi-Host e Relay Auto-Hospedado](guides/multi-host-and-relay.md) |
| Consultar flags da CLI, códigos de saída e Pinned Agent Mode | [Referência da CLI](reference/cli.md) |
| Revisar limites rígidos de autorização e garantias de criptografia | [Segurança, Permissões e Privacidade](reference/security-and-privacy.md) |

## Código aberto e hospedagem própria

Todo o código do Ramulus está disponível no [GitHub](https://github.com/ramulus-ai/ramulus). O Host, os clientes e o serviço de retransmissão usam a licença Apache 2.0. O driver nativo deriva do [Cua](https://github.com/trycua/cua) e mantém a licença MIT. Conecte seus computadores pela rede local, pelo Tailscale ou por um servidor de retransmissão próprio com criptografia de ponta a ponta.
