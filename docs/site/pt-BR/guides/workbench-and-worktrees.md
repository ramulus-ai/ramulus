---
title: Workbench, Divisões e Git Worktrees
description: Importe projetos de múltiplas fontes, divida painéis livremente, crie Git Worktrees empilhados, transporte alterações não commitadas com segurança e envie PRs em um único Workbench.
section: guides
order: 1
---

# Workbench, Divisões e Git Worktrees

[English](../../en/guides/workbench-and-worktrees.md)

O **Workbench** é a sua tela diária de engenharia. Ele reúne um shell responsivo de abas e múltiplos painéis, visualizadores integrados completos de arquivos, terminais e gerenciamento de primeira classe de Git Worktrees multinível para que vários Agents possam editar branches isoladas em paralelo sem interferir uns nos outros.

## Importação de Projetos Multi-Fonte

Pressione **`⌘O`** (`Ctrl+O`) ou escolha **Adicionar Workspace** para registrar repositórios por meio de fluxos visuais guiados:

- **Pasta local ou seleção múltipla** — Registre um ou vários diretórios existentes no seu Host local ou em um Host remoto pareado.
- **Varredura de diretório raiz** — Aponte o Ramulus para um diretório pai (como `~/dev`) para descobrir repositórios Git e importá-los em lote com organização.
- **Clone do GitHub** — Faça o clone diretamente para o diretório escolhido e abra imediatamente o novo Workspace registrado.
- **`CompositeProject` multi-Host** — Agrupe Workspaces relacionados que vivem em Hosts diferentes (por exemplo, um checkout no notebook e um servidor Linux com GPU) sob um único Project lógico.

## Git Worktrees Empilhados Multinível

Executar dois Agents de programação no mesmo checkout gera travas de índice, edições conflitantes e testes quebrados. O Ramulus torna os Git Worktrees simples de usar:

1. **Crie Worktrees empilhados** diretamente a partir de qualquer Workspace Git ou via `ramulus worktree create` — incluindo Worktrees filhos aninhados ramificados a partir de um Worktree de funcionalidade em andamento.
2. **Transferência Main → Worktree com Transporte de Alterações Não Commitadas** — Começou a prototipar em `main` e percebeu que merece uma branch isolada? Transfira alterações não commitadas de forma limpa para um novo Worktree com scripts confiáveis opcionais de inicialização (por exemplo, vincular caches ou rodar hooks de instalação).
3. **Orquestração Lado a Lado** — Inspecione a conversa ao vivo de um Agent lado a lado com o Diff do Worktree, o terminal ou o Worktree irmão de outro Agent.
4. **Verificações de Conflito Sem Efeitos Colaterais e Central de Entrega** — Verifique a viabilidade de merge sem modificar sua árvore de trabalho, sincronize ou faça merge de branches e envie pushes ou crie Pull Requests diretamente pelo painel **Changes** à direita.

## Divisões, Abas e Pré-visualizações Ricas de Arquivos

- **Grupos de janelas e divisões**: Divida painéis para a direita (**`⌘D`**) ou para baixo (**`⇧⌘D`**), arraste abas entre grupos, alterne barras laterais (**`⌘B`** / **`⌘L`**) e reabra abas fechadas a qualquer momento.
- **Paleta de Comandos Universal (`⌘K`) e Abertura Rápida (`⌘P`)**: Navegue rapidamente por projetos, arquivos, destinos e configurações, ou cole qualquer URI `ramulus://` ou ID de sessão nativa para abri-lo diretamente.
- **Visualizadores integrados**: Editor de código CodeMirror pesquisável, visualizações de leitura de Markdown e HTML em sandbox, tabelas CSV/TSV, imagens com zoom, reprodução de áudio/vídeo, páginas PDF, DOCX, planilhas XLSX, slides PPTX e terminais `xterm.js` completos.
- **Responsivo em qualquer tela**: O mesmo Workbench se adapta naturalmente em Desktop (`wide ≥ 1040px` com docks duplos), Tablet (`medium-dock` / `medium-sheet`) e Celular (`mobile < 720px` com shell Master–Detail, barra inferior flutuante e folha Inspector arrastável).
