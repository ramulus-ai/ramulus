---
title: Workbench, Split-Ansichten & Git-Worktrees
description: Importieren Sie Projekte aus verschiedenen Quellen, teilen Sie Bereiche frei auf, legen Sie gestapelte Git-Worktrees an, übernehmen Sie offene Änderungen sicher und erstellen Sie PRs direkt aus der Workbench.
section: guides
order: 1
---

# Workbench, Split-Ansichten & Git-Worktrees

[English](../../en/guides/workbench-and-worktrees.md)

Die **Workbench** ist Ihre tägliche Entwicklungsoberfläche. Sie vereint eine reaktionsschnelle Tab-Shell mit mehreren Bereichen, integrierte Dateivorschauen, Terminals und erstklassige Verwaltung mehrstufiger Git-Worktrees, damit mehrere Agents parallel auf isolierten Branches arbeiten können, ohne einander in die Quere zu kommen.

## Projektimport aus verschiedenen Quellen

Drücken Sie **`⌘O`** (`Ctrl+O`) oder wählen Sie **Workspace hinzufügen**, um Repositories über geführte visuelle Assistenten einzubinden:

- **Lokaler Ordner oder Mehrfachauswahl** – Registrieren Sie ein oder mehrere bestehende Verzeichnisse auf Ihrem lokalen Host oder einem gekoppelten Remote-Host.
- **Scan eines Stammverzeichnisses** – Verweisen Sie Ramulus auf ein übergeordnetes Verzeichnis (wie `~/dev`), um Git-Repositories automatisch zu erkennen und gesammelt sauber zu importieren.
- **GitHub-Klon** – Klonen Sie direkt in ein Zielverzeichnis und öffnen Sie den neu registrierten Workspace unmittelbar danach.
- **Host-übergreifendes `CompositeProject`** – Gruppieren Sie zusammengehörige Workspaces auf verschiedenen Hosts (beispielsweise Ihren Laptop-Checkout und einen Linux-GPU-Server) unter einem gemeinsamen logischen Project.

## Mehrstufig gestapelte Git-Worktrees

Zwei Coding-Agents im selben Checkout verursachen Index-Sperren, widersprüchliche Änderungen und fehlerhafte Tests. Ramulus macht Git-Worktrees mühelos nutzbar:

1. **Gestapelte Worktrees erstellen** – Direkt aus jedem Git-Workspace oder über `ramulus worktree create`, einschließlich verschachtelter Kind-Worktrees, die von einem laufenden Feature-Worktree abzweigen.
2. **Main → Worktree-Transfer mit Übernahme offener Änderungen** – Haben Sie auf `main` mit einem Prototyp begonnen und merken, dass er einen eigenen Branch verdient? Übertragen Sie nicht committete Änderungen sauber in ein frisches Worktree – optional inklusive vertrauenswürdiger Bootstrap-Skripte (z. B. zum Verlinken von Caches oder Ausführen von Installations-Hooks).
3. **Nebeneinander-Orchestrierung** – Verfolgen Sie die laufende Konversation eines Agents Seite an Seite mit seinem Worktree-Diff, Terminal oder dem parallelen Worktree eines anderen Agents.
4. **Konfliktprüfungen ohne Nebeneffekte & Delivery-Hub** – Prüfen Sie die Merge-Fähigkeit, ohne Ihren Arbeitsbaum zu verändern, synchronisieren oder mergen Sie Branches und pushen bzw. erstellen Sie Pull Requests direkt über das rechte Panel **Änderungen**.

## Split-Ansichten, Tabs & reichhaltige Dateivorschauen

- **Fenstergruppen & Splits**: Teilen Sie Bereiche nach rechts (**`⌘D`**) oder unten (**`⇧⌘D`**), ziehen Sie Tabs zwischen Gruppen, blenden Sie Seitenleisten ein oder aus (**`⌘B`** / **`⌘L`**) und stellen Sie geschlossene Tabs jederzeit wieder her.
- **Universelle Befehlspalette (`⌘K`) & Schnellöffnung (`⌘P`)**: Springen Sie zu Projekten, Dateien, Bereichen oder Einstellungen, oder fügen Sie direkt eine `ramulus://`-URI bzw. native Sitzungs-ID ein.
- **Integrierte Vorschauen**: Durchsuchbarer CodeMirror-Quelltexteditor, Markdown- und sandboxed HTML-Leseansichten, CSV/TSV-Tabellen, zoombare Bilder, Audio-/Videowiedergabe, PDF-Seiten, DOCX, XLSX-Tabellenblätter, PPTX-Folien und vollständige `xterm.js`-Terminals.
- **Responsiv auf jedem Bildschirm**: Dieselbe Workbench passt sich nahtlos an Desktop (`wide ≥ 1040px` mit beidseitigen Docks), Tablet (`medium-dock` / `medium-sheet`) und Smartphone (`mobile < 720px` als Master–Detail-Shell mit schwebender unterer Navigationsleiste und ziehbarem Inspector-Sheet) an.
