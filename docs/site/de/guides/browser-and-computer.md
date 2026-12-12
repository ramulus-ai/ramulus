---
title: Ramulus Browser & Computer-Steuerung
description: Automatisieren Sie Web-Apps mit Host-verwalteten Browser-Snapshots und steuern Sie native GUI-Anwendungen auf virtuellen HiDPI-Displays über den MIT-lizenzierten Rust-Treiber Computer.
section: guides
order: 5
---

# Ramulus Browser & Computer-Steuerung

[English](../../en/guides/browser-and-computer.md)

Coding-Agents enden nicht bei Terminal-Tests. Ramulus integriert **Ramulus Browser** und **Ramulus Computer** direkt in den Host, damit sowohl Sie als auch Ihre Agents Live-Oberflächen inspizieren, visuelle Fehler reproduzieren, Layouts über verschiedene Viewports hinweg prüfen und Logins oder native Systemdialoge reibungslos übernehmen können.

## Ramulus Browser

Der vom Host verwaltete Browser-Koordinator betreibt je nach Umgebung drei sauber getrennte Backends:

- **`desktop_webview`** – Isolierte Electron-`<webview>`-Gäste in Desktop (`persist:ramulus-browser-*`-Partitionen, reduzierte Guest-Preloads, kein Node-Zugriff) mit DevTools, Live-Elementinspektion, Erkennung lokaler Dev-Server sowie Cookie- und Lesezeichen-Import.
- **`headless_cdp`** – Schnelle, isolierte Chromium-CDP-Sitzungen für Headless-Server, automatisierte UI-Prüfungen, DOM-/Konsolen-/Netzwerk-Telemetrie und Screenshots.
- **`virtual_display_cdp`** – Vollständiger visueller Browser auf einem virtuellen Display zur optischen Überprüfung von Seiten, ohne Ihrem Vordergrund-Desktop den Fokus zu stehlen.

Kernfunktionen sowohl in der Workbench-Oberfläche als auch über die `ramulus browser`-CLI:

- **Kompakte interaktive `@eN`-Snapshots** und gebündelte Aktionen (`click`, `type`, `select`, `wait`, `screenshot`, Konsolen- und Netzwerkmitschnitt).
- **Co-Pilot & mobile Canvas-Übergabe**: Beobachten Sie einen Agent in Echtzeit beim Steuern einer Seite oder übernehmen Sie nahtlos vom Desktop oder Smartphone, sobald ein interaktives Login, 2FA oder eine visuelle Prüfung menschliches Eingreifen erfordert.

## Ramulus Computer (MIT-lizenzierter nativer Rust-Treiber)

**Ramulus Computer** (`native/computer/`, MIT-Lizenz, unabhängiger Fork des `libs/cua-driver/rust`-Kerns von [`trycua/cua`](https://github.com/trycua/cua)) gibt Agents und gekoppelten Remote-Geräten strukturierte, sichere Kontrolle über native macOS-, Windows- und Linux-Anwendungen:

- **Virtuelle HiDPI-Displays zuerst**: Starten Sie Anwendungen auf einem isolierten virtuellen Display, sodass Agents im Hintergrund arbeiten, während Ihr physischer Bildschirm sowie Tastatur und Maus völlig ungestört bleiben.
- **Hintergrund-first über Accessibility (AX)**: Inspizieren Sie native Accessibility-Bäume und agieren Sie über Snapshot-gebundene Tokens, Menüs oder exakte Fenstergeometrie, bevor überhaupt Vordergrund-Eingaben genutzt werden.
- **Dreipfad-Live-Mediastreaming**: Beobachten und bedienen Sie Ihren Desktop oder das virtuelle Display mit bis zu 120 FPS (H.264 / WebSocket / ABR HTTP) von Desktop, Web/H5 oder Smartphone mit einem eigenen **mobilen Gesten-Cursor**.
- **Harte Sicherheitsleitplanken**:
  - Lease-basierte Übergabe zwischen Mensch und Agent (`ramulus computer control take` / `release`) mit `geometryEpoch`-Prüfung.
  - Automatische Sperrung von Passwort- und sensiblen Feldern sowie ein Datenschutzvorhang für den physischen Bildschirm (ausschließlich durch Menschen schaltbar).
  - Sofortiger **Not-Aus** und Fortsetzung nach **menschlicher Übergabe** bleiben strikt menschlichen Bedienern vorbehalten.
  - MP4-Sitzungsaufzeichnung für eine nachvollziehbare Prüfung von GUI-Automatisierungen.

### Upstream-Attribution

Der plattformübergreifende Rust-Treiber unter `native/computer/` basiert auf einem unabhängigen MIT-Fork von [`trycua/cua`](https://github.com/trycua/cua) (`libs/cua-driver/rust`, Copyright (c) 2025 Cua AI, Inc.) und ergänzt diesen um Ramulus' Streaming-, Lease-Steuerungs- und Workbench-Schichten. Sämtliche Upstream-MIT-Hinweise bleiben in [`THIRD_PARTY_NOTICES.md`](https://github.com/ramulus-ai/ramulus/blob/main/THIRD_PARTY_NOTICES.md) erhalten. Ramulus ist ein unabhängiges Open-Source-Projekt und steht in keiner Verbindung zu Cua AI, Inc.
