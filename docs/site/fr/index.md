---
title: Présentation de Ramulus
description: "Retrouvez vos agents de programmation sur tous vos appareils. Suivez chaque tâche dans l’arborescence du projet et ouvrez plusieurs volets côte à côte."
section: getting-started
order: 1
---

# Présentation de Ramulus

[English](../en/index.md)

**Ramulus est un espace de travail local pour vos agents de programmation.** Lancez une tâche sur votre téléphone, examinez les modifications dans le navigateur et reprenez la conversation sur votre ordinateur. Sur ordinateur, sous iOS ou Android et sur le Web, vous pouvez exécuter des commandes, manipuler des fichiers, répartir les tâches et autoriser des actions.

Vous pouvez [lancer une PWA locale avec npm](getting-started/quickstart.md#npm), associer un ordinateur depuis [ramulus.app](https://ramulus.app) ou télécharger l’application de bureau. Les projets et les Agents s’exécutent sur l’ordinateur connecté.

## Pourquoi Ramulus

- **Une arborescence, plusieurs volets.** La barre latérale gauche regroupe les espaces de travail et les arbres de travail Git par projet. Dépliez un agent pour retrouver ses sous-tâches, ses sessions de navigation et ses terminaux. Affichez ensemble la conversation, les modifications et les résultats des tests. Sur téléphone, les deux volets se superposent en portrait et se placent côte à côte en paysage si la largeur le permet.
- **Planifier selon les dépendances.** Un agent coordonne la publication et répartit les tests et la rédaction des notes de version entre deux espaces de travail. L’agent chargé des tests peut les déléguer à son tour par plateforme. Dans le graphe d’orchestration, reliez les deux séries de tests à la revue finale pour qu’elle attende les deux résultats. Des arbres de travail distincts isolent les modifications simultanées.
- **Garder vos outils habituels.** Ramulus intègre au moins 21 agents, dont Codex, Claude Code et Gemini CLI, via leurs propres interfaces en ligne de commande et protocoles. Vous conservez vos comptes et vos procédures d’approbation. Par défaut, les compétences intégrées se chargent depuis des répertoires privés propres à chaque session.
- **Choisir qui reçoit chaque extension.** Dans la bibliothèque, attribuez compétences, serveurs MCP et instructions par agent et par espace de travail. Activée par défaut, la synchronisation native écrit les éléments gérés dans les fichiers de configuration des outils. Vous pouvez prévisualiser les attributions, résoudre les conflits, restaurer une sauvegarde ou désactiver la synchronisation.
- **Observer et reprendre la main.** Avec Computer Use, les agents manipulent les fenêtres autorisées. Ramulus Browser leur permet de vérifier les pages Web. Grâce à l’interface générative (GenUI), explorez un rapport de test ou comparez des options dans une carte interactive isolée au sein de la conversation.

## Choisissez votre parcours

| Objectif | Commencer ici |
| --- | --- |
| Télécharger Ramulus ou le lancer avec npm ou depuis les sources | [Démarrage rapide](getting-started/quickstart.md) |
| Comprendre Host, Project, Workspace, Worktree et Agent | [Concepts clés et modèle de travail](getting-started/work-model.md) |
| Connecter Claude Code, Codex, OpenCode ou un Agent Custom ACP | [Au moins 21 Agents externes intégrés](agents/overview.md) |
| Faire travailler des Agents en parallèle sur des Worktrees Git empilés | [Workbench et Worktrees Git](guides/workbench-and-worktrees.md) |
| Coordonner des DAG multi-agents, des forks et des paquets de contexte | [Orchestration multi-agents](guides/orchestration.md) |
| Appairer votre téléphone ou déployer un Relay E2EE auto-hébergé | [Multi-Host et Relay auto-hébergé](guides/multi-host-and-relay.md) |
| Consulter les options CLI, les codes de sortie et le Pinned Agent Mode | [Référence CLI](reference/cli.md) |
| Examiner les lignes rouges d'autorisation et les garanties de chiffrement | [Sécurité, autorisations et confidentialité](reference/security-and-privacy.md) |

## Code source ouvert et auto-hébergement

Tout le code de Ramulus est disponible sur [GitHub](https://github.com/ramulus-ai/ramulus). Le Host, les clients et le relais sont sous licence Apache 2.0. Le pilote natif, dérivé de [Cua](https://github.com/trycua/cua), conserve la licence MIT. Reliez plusieurs machines par réseau local, Tailscale ou un relais auto-hébergé chiffré de bout en bout.
