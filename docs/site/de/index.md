---
title: Einführung in Ramulus
description: "Nutzen Sie Ramulus auf allen Geräten. Behalten Sie im Projektbaum den Überblick und koordinieren Sie mehrere Coding-Agenten in geteilten Ansichten."
section: getting-started
order: 1
---

# Einführung in Ramulus

[English](../en/index.md)

**Ramulus ist eine Arbeitsumgebung für Coding-Agenten auf Ihrem eigenen Rechner.** Starten Sie eine Aufgabe am Smartphone, prüfen Sie die Änderungen im Browser und setzen Sie das Gespräch am Desktop fort. Unter iOS und Android, am Desktop und im Web können Sie Befehle ausführen, mit Dateien arbeiten, Aufgaben verteilen und Aktionen freigeben.

Sie können [eine lokale PWA mit npm starten](getting-started/quickstart.md#npm), einen Computer auf [ramulus.app](https://ramulus.app) koppeln oder die Desktop-App herunterladen. Projekte und Agents laufen auf dem verbundenen Computer.

## Warum Ramulus

- **Ein Projektbaum, mehrere Ansichten.** In der linken Seitenleiste sind Arbeitsbereiche und Git-Worktrees nach Projekt geordnet. Klappen Sie einen Agenten auf, um Teilaufgaben, Browsersitzungen und Terminals zu sehen. Ordnen Sie Gespräch, Diff und Testergebnisse nebeneinander an. Auf dem Smartphone stehen zwei Bereiche im Hochformat untereinander und bei ausreichender Breite im Querformat nebeneinander.
- **Aufgaben nach Abhängigkeiten planen.** Ein Agent koordiniert das Release und verteilt Tests und Versionshinweise auf getrennte Arbeitsbereiche. Der Testagent kann die Arbeit nach Plattform weiter aufteilen. Verbinden Sie im Orchestrierungsgraphen beide Testläufe mit der Abschlussprüfung. Diese beginnt, sobald beide Ergebnisse vorliegen. Separate Worktrees halten parallele Änderungen auseinander.
- **Vertraute Werkzeuge behalten.** Ramulus bindet mehr als 20 Agenten wie Codex, Claude Code und Gemini CLI über ihre eigenen Kommandozeilen und Protokolle ein. Konten und Freigabeabläufe bleiben erhalten. Integrierte Skills werden standardmäßig aus privaten Sitzungsverzeichnissen geladen.
- **Erweiterungen gezielt zuweisen.** In der Bibliothek weisen Sie Skills, MCP-Server und Anweisungen einzelnen Agenten und Arbeitsbereichen zu. Die native Synchronisierung ist standardmäßig aktiv und schreibt verwaltete Einträge in die Konfigurationsdateien der Werkzeuge. Sie können die Zuweisungen vorab prüfen, Konflikte lösen, Sicherungen wiederherstellen und die Synchronisierung abschalten.
- **Zusehen und bei Bedarf übernehmen.** Mit Computer Use bedienen Agenten freigegebene Fenster. Ramulus Browser prüft Webseiten. Mit Generative UI (GenUI) erkunden Sie Testergebnisse und vergleichen Optionen direkt in interaktiven Karten, die im Chat in einer Sandbox laufen.

## Wählen Sie Ihren Einstieg

| Ziel | Hier starten |
| --- | --- |
| Ramulus herunterladen, mit npm oder aus dem Quellcode starten | [Schnellstart](getting-started/quickstart.md) |
| Host, Project, Workspace, Worktree & Agent verstehen | [Kernkonzepte & Arbeitsmodell](getting-started/work-model.md) |
| Claude Code, Codex, OpenCode oder Custom ACP verbinden | [21+ integrierte externe Agents](agents/overview.md) |
| Parallele Agents auf gestapelten Git-Worktrees betreiben | [Workbench & Git-Worktrees](guides/workbench-and-worktrees.md) |
| Multi-Agent-DAGs, Forks und Kontextpakete koordinieren | [Multi-Agent-Orchestrierung](guides/orchestration.md) |
| Smartphone koppeln oder selbst gehostetes E2EE-Relay bereitstellen | [Multi-Host & selbst gehostetes Relay](guides/multi-host-and-relay.md) |
| CLI-Flags, Exit-Codes und Pinned Agent Mode nachschlagen | [CLI-Referenz](reference/cli.md) |
| Sicherheitsgrenzen und Verschlüsselungsgarantien prüfen | [Sicherheit, Berechtigungen & Datenschutz](reference/security-and-privacy.md) |

## Open Source und eigener Betrieb

Der gesamte Quellcode von Ramulus ist auf [GitHub](https://github.com/ramulus-ai/ramulus) verfügbar. Host, Clients und Relay stehen unter Apache 2.0. Der native Treiber ist ein Fork von [Cua](https://github.com/trycua/cua) unter der MIT-Lizenz. Verbinden Sie mehrere Rechner über LAN, Tailscale oder ein selbst gehostetes Relay mit Ende-zu-Ende-Verschlüsselung.
