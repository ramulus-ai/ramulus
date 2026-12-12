---
title: Workbench, fractionnements et Worktrees Git
description: Importez des projets multi-sources, fractionnez les volets librement, créez des Worktrees Git empilés, transférez vos modifications en cours en toute sécurité et publiez vos PR depuis un seul Workbench.
section: guides
order: 1
---

# Workbench, fractionnements et Worktrees Git

[English](../../en/guides/workbench-and-worktrees.md)

Le **Workbench** est votre espace d'ingénierie quotidien. Il réunit une interface réactive à onglets et volets multiples, des visionneuses de fichiers intégrées, des terminaux et une gestion native des Worktrees Git multi-niveaux, permettant à plusieurs Agents de modifier des branches isolées en parallèle sans jamais se gêner.

## Import de projets multi-sources

Appuyez sur **`⌘O`** (`Ctrl+O`) ou choisissez **Ajouter un Workspace** pour enregistrer des dépôts via des assistants visuels guidés :

- **Dossier local ou sélection multiple** — Enregistrez un ou plusieurs répertoires existants sur votre Host local ou sur un Host distant appairé.
- **Analyse d'un répertoire racine** — Indiquez un répertoire parent (comme `~/dev`) pour détecter automatiquement les dépôts Git et les importer proprement par lots.
- **Clonage GitHub** — Clonez directement dans le répertoire de votre choix et ouvrez immédiatement le Workspace fraîchement enregistré.
- **`CompositeProject` multi-Host** — Regroupez au sein d'un même Project logique des Workspaces répartis sur différents Hosts (par exemple un checkout sur votre ordinateur portable et un serveur GPU Linux).

## Worktrees Git empilés multi-niveaux

Exécuter deux Agents de codage dans le même checkout provoque des verrous d'index, des modifications conflictuelles et des tests cassés. Ramulus rend les Worktrees Git fluides au quotidien :

1. **Créez des Worktrees empilés** directement depuis n'importe quel Workspace Git ou via `ramulus worktree create` — y compris des Worktrees enfants imbriqués dérivés d'un Worktree de fonctionnalité en cours.
2. **Transfert Main → Worktree avec reprise des modifications en cours** — Vous avez commencé à prototyper sur `main` avant de réaliser que cela mérite une branche isolée ? Transférez proprement vos modifications non commitées vers un nouveau Worktree avec, si besoin, des scripts d'amorçage de confiance (par exemple pour lier des caches ou exécuter des hooks d'installation).
3. **Orchestration côte à côte** — Suivez la conversation en direct d'un Agent à côté du diff de son Worktree, de son terminal ou du Worktree frère d'un autre Agent.
4. **Vérification de conflits sans effet de bord et hub de livraison** — Vérifiez la possibilité de fusion sans toucher à votre arbre de travail, synchronisez ou fusionnez vos branches, et poussez ou créez des Pull Requests directement depuis le panneau **Modifications** à droite.

## Fractionnements, onglets et aperçus riches

- **Groupes de fenêtres et fractionnements** : fractionnez les volets à droite (**`⌘D`**) ou vers le bas (**`⇧⌘D`**), glissez les onglets d'un groupe à l'autre, affichez ou masquez les barres latérales (**`⌘B`** / **`⌘L`**) et rouvrez à tout moment les onglets fermés.
- **Palette de commandes universelle (`⌘K`) et ouverture rapide (`⌘P`)** : sautez vers vos projets, fichiers, destinations ou paramètres, ou collez directement une URI `ramulus://` ou un identifiant de session natif pour l'ouvrir aussitôt.
- **Aperçus intégrés** : éditeur de code CodeMirror avec recherche, vues de lecture Markdown et HTML en bac à sable, tableaux CSV/TSV, images zoomables, lecture audio/vidéo, pages PDF, documents DOCX, feuilles XLSX, présentations PPTX et terminaux complets `xterm.js`.
- **Adaptatif sur tous les écrans** : le même Workbench s'adapte sans rupture entre Desktop (`wide ≥ 1040px` avec doubles panneaux ancrés), Tablette (`medium-dock` / `medium-sheet`) et Téléphone (`mobile < 720px` en interface Maître–Détail avec barre inférieure flottante et feuille Inspecteur dépliable).
