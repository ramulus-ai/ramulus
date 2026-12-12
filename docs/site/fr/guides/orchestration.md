---
title: Orchestration multi-agents et fork de contexte
description: Déléguez des sous-agents récursifs et des graphes de tâches DAG, inspectez la topologie en direct dans le Coordination Graph et forkez des sessions nativement ou avec transfert de contexte.
section: guides
order: 2
---

# Orchestration multi-agents et fork de contexte

[English](../../en/guides/orchestration.md)

Ramulus permet une collaboration multi-agents structurée, sans copier-coller fragile de prompts ni boucles d'attente actives. Tout Agent autorisé peut découper un travail en Agents enfants délégués, coordonner les dépendances sous forme de DAG, attendre proprement en SSE et transmettre des paquets de références compacts d'un niveau à l'autre.

## Délégation récursive et DAG de tâches

Un Agent coordinateur peut lancer des Agents enfants spécialisés — dans le même Workspace, dans de nouveaux Worktrees Git frères ou sur un Peer Host distant autorisé — pendant que le Host applique une sécurité de lignée monotone :

- **Délégation et autorisations** Chaque Agent enfant a pour profondeur `depth = parent.depth + 1`. Un Agent enfant ne peut ni élever son `permissionMode` au-delà de celui du parent ni étendre la liste `allowedPeerHostIds` de ce dernier.
- **Transmission `ContextBundle` orientée références** : plutôt que de saturer les fenêtres de contexte avec des transcriptions brutes, les parents transmettent des références structurées (chemins de fichiers, plages de lignes, diffs, identifiants Spec et rapports des enfants précédents).
- **Attentes SSE sans polling** : les Agents attendent proprement via `ramulus agent wait` au lieu de gaspiller des tours à interroger l'état en boucle :

```sh
# Attendre que tous les workers délégués se stabilisent ou demandent une intervention (un délai dépassé n'annule jamais le travail)
ramulus agent wait a-worker1 a-worker2 --mode all --until settled --timeout 300s --json

# Collecter les rapports finaux structurés des workers terminés
ramulus agent reports a-worker1 a-worker2 --json
```

## Coordination Graph

Ouvrez l'onglet **Coordination Graph** dans le Workbench pour visualiser en temps réel la topologie d'orchestration :

- Consultez les arbres parent/enfant (`ramulus graph tree`), les arêtes de dépendance DAG (`ramulus graph dag`), la lignée des ancêtres (`ramulus graph lineage`) et l'impact en aval (`ramulus graph impact`).
- Repérez en un coup d'œil les nœuds bloqués, les demandes d'autorisation natives en attente ou les workers en échec, et cliquez directement sur un nœud pour ouvrir sa conversation en direct.

## Fork de conversation et copie de contexte

Besoin d'explorer une piste dans deux directions ou de changer d'exécuteur en cours de tâche sans perdre votre progression ?

- **Fork natif de protocole** : lorsqu'un Agent externe annonce la prise en charge native du fork de session (comme OpenCode, Antigravity, Kimi Code, Qoder, Oh My Pi ou Hermes Agent), Ramulus exécute un fork natif instantané qui préserve la structure de session propre à l'Agent.
- **Fork avec transfert de contexte** : pour les exécuteurs sans fork natif — ou lors d'un fork **entre deux exécuteurs différents** (par exemple pour confier à Codex une investigation menée avec Claude Code) — Ramulus construit une capsule structurée de transfert de contexte afin que le nouvel Agent frère reprenne immédiatement avec une continuité complète.
- **Copier le contexte** : faites un clic droit sur n'importe quel tour ou conversation pour copier un paquet de contexte propre et expurgé des secrets, prêt à être collé dans un autre Agent, une Spec ou un outil de suivi d'issues.
