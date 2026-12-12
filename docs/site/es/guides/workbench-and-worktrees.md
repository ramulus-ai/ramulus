---
title: Workbench, paneles divididos y Git Worktrees
description: Importa proyectos desde múltiples fuentes, divide paneles libremente, crea Git Worktrees apilados, transfiere cambios sin confirmar de forma segura y envía PR desde un único Workbench.
section: guides
order: 1
---

# Workbench, paneles divididos y Git Worktrees

[English](../../en/guides/workbench-and-worktrees.md)

El **Workbench** es tu lienzo diario de ingeniería. Combina una interfaz adaptable de pestañas y paneles múltiples, visores de archivos integrados, terminales y gestión nativa de Git Worktrees multinivel para que varios Agents puedan editar ramas aisladas en paralelo sin interferir entre sí.

## Importación de proyectos desde múltiples fuentes

Pulsa **`⌘O`** (`Ctrl+O`) o selecciona **Add Workspace** para registrar repositorios mediante flujos visuales guiados:

- **Carpeta local o selección múltiple** — Registra uno o varios directorios existentes en tu Host local o en un Host remoto emparejado.
- **Escaneo de directorio raíz** — Apunta Ramulus a una carpeta padre (como `~/dev`) para detectar repositorios Git e importarlos en lote limpiamente.
- **Clonado desde GitHub** — Clona directamente en el directorio elegido y abre de inmediato el Workspace recién registrado.
- **`CompositeProject` entre Hosts** — Agrupa Workspaces relacionados ubicados en distintos Hosts (por ejemplo, una copia en tu portátil y un servidor Linux con GPU) bajo un mismo Project lógico.

## Git Worktrees apilados multinivel

Ejecutar dos Agents de programación en la misma copia local provoca bloqueos del índice, ediciones en conflicto y pruebas rotas. Ramulus hace que trabajar con Git Worktrees resulte inmediato:

1. **Crea Worktrees apilados** directamente desde cualquier Workspace Git o mediante `ramulus worktree create`, incluidos Worktrees hijos anidados que parten de un Worktree de funcionalidad en curso.
2. **Transferencia Main → Worktree con cambios sin confirmar** — ¿Empezaste a prototipar en `main` y viste que conviene aislarlo en una rama? Transfiere los cambios sin confirmar limpiamente a un Worktree nuevo con scripts de arranque de confianza opcionales (por ejemplo, enlazar cachés o ejecutar hooks de instalación).
3. **Orquestación en paralelo (Open-Beside)** — Inspecciona la conversación en vivo de un Agent junto con el Diff de su Worktree, su terminal o el Worktree hermano de otro Agent.
4. **Comprobaciones de conflictos sin efectos secundarios y centro de entrega** — Verifica si una rama es fusionable sin alterar tu árbol de trabajo, sincroniza o fusiona ramas y haz push o crea Pull Requests directamente desde el panel derecho **Changes**.

## Paneles divididos, pestañas y vistas previas enriquecidas

- **Grupos de ventanas y divisiones**: Divide paneles a la derecha (**`⌘D`**) o hacia abajo (**`⇧⌘D`**), arrastra pestañas entre grupos, alterna barras laterales (**`⌘B`** / **`⌘L`**) y vuelve a abrir pestañas cerradas en cualquier momento.
- **Paleta universal de comandos (`⌘K`) y apertura rápida (`⌘P`)**: Salta entre proyectos, archivos, destinos o ajustes, o pega cualquier URI `ramulus://` o ID de sesión nativa para abrirlo directamente.
- **Vistas previas integradas**: Editor de código CodeMirror con búsqueda, vista de lectura para Markdown y HTML aislado, tablas CSV/TSV, imágenes con zoom, reproducción de audio y vídeo, páginas PDF, DOCX, hojas XLSX, presentaciones PPTX y terminales completos `xterm.js`.
- **Diseño adaptable a cualquier pantalla**: El mismo Workbench se adapta con fluidez a Desktop (`wide ≥ 1040px` con acoplamiento doble), Tablet (`medium-dock` / `medium-sheet`) y Phone (`mobile < 720px`, estructura maestro-detalle con barra inferior flotante y panel Inspector deslizable).
