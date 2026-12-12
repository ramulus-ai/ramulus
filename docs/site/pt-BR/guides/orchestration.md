---
title: Orquestração Multiagente e Fork com Contexto
description: Delegue subagentes recursivos e grafos de tarefas em DAG, inspecione a topologia ao vivo no Coordination Graph e faça fork de sessões nativamente ou com transporte de contexto.
section: guides
order: 2
---

# Orquestração Multiagente e Fork com Contexto

[English](../../en/guides/orchestration.md)

O Ramulus viabiliza colaboração multiagente estruturada sem cópia frágil de prompts nem loops de polling. Qualquer Agent autorizado pode dividir o trabalho em Agents filhos delegados, coordenar dependências como um DAG, aguardar de forma limpa via SSE e repassar pacotes compactos de referências entre níveis.

## Delegação Recursiva e DAGs de Tarefas

Um Agent coordenador pode iniciar Agents filhos especializados — no mesmo Workspace, em novos Git Worktrees irmãos ou em um Peer Host remoto autorizado — enquanto o Host garante segurança monotônica de linhagem:

- **Delegação e permissões** A profundidade de cada Agent filho é `depth = parent.depth + 1`. Um Agent filho não pode elevar seu `permissionMode` acima do nível do pai nem ampliar a lista `allowedPeerHostIds` do pai.
- **Handoff orientado a referências com `ContextBundle`**: Em vez de inflar janelas de contexto com transcrições brutas, os Agents pais passam referências estruturadas (caminhos de arquivos, intervalos de linhas, diffs, IDs de Spec e relatórios anteriores de filhos).
- **Esperas via SSE sem polling**: Agents bloqueiam de forma limpa usando `ramulus agent wait` em vez de desperdiçar turnos em loops de consulta:

```sh
# Aguardar até que todos os workers delegados concluam ou peçam atenção (timeout nunca cancela o trabalho)
ramulus agent wait a-worker1 a-worker2 --mode all --until settled --timeout 300s --json

# Coletar relatórios finais estruturados dos workers concluídos
ramulus agent reports a-worker1 a-worker2 --json
```

## Coordination Graph

Abra a aba **Coordination Graph** no Workbench para inspecionar a topologia viva de orquestração em tempo real:

- Visualize árvores pai/filho (`ramulus graph tree`), arestas de dependência em DAG (`ramulus graph dag`), linhagem ancestral (`ramulus graph lineage`) e impacto downstream (`ramulus graph impact`).
- Identifique instantaneamente nós bloqueados, aprovações nativas de permissão pendentes ou workers com falha e clique direto na conversa ao vivo de qualquer nó.

## Fork de Conversas e Copiar Contexto

Precisa ramificar uma investigação em duas direções ou trocar de executor no meio da tarefa sem perder o progresso?

- **Fork Nativo do Protocolo**: Sempre que um Agent externo anuncia suporte a fork nativo de sessão (como OpenCode, Antigravity, Kimi Code, Qoder, Oh My Pi ou Hermes Agent), o Ramulus executa um fork nativo instantâneo preservando a estrutura de sessão própria do Agent.
- **Fork com Transporte de Contexto**: Para executores sem fork nativo — ou ao fazer fork **entre executores diferentes** (por exemplo, passar uma investigação do Claude Code para o Codex) — o Ramulus monta uma cápsula estruturada de contexto para que o novo Agent irmão retome imediatamente com continuidade total.
- **Copiar Contexto**: Clique com o botão direito em qualquer turno ou conversa para copiar um pacote de contexto limpo e redigido, pronto para colar em outro Agent, Spec ou rastreador de issues.
