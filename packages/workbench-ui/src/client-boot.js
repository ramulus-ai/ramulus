// Inlined immediately after the launch markup so even a missing entry module offers recovery.
(() => {
  const screen = document.getElementById("client-boot");
  const status = screen.querySelector('[role="status"]');
  const root = document.getElementById("root");
  const COPY = {
    "zh-CN": {
      starting: "正在启动 Ramulus…",
      slow: "仍在启动工作台…",
      fail: "无法启动 Ramulus",
      reload: "重新加载",
    },
    "zh-TW": {
      starting: "正在啟動 Ramulus…",
      slow: "仍在啟動工作台…",
      fail: "無法啟動 Ramulus",
      reload: "重新載入",
    },
    en: {
      starting: "Starting Ramulus…",
      slow: "Still starting the Workbench…",
      fail: "Unable to start Ramulus",
      reload: "Reload",
    },
    ja: {
      starting: "Ramulus を起動しています…",
      slow: "ワークベンチを起動しています…",
      fail: "Ramulus を起動できませんでした",
      reload: "再読み込み",
    },
    ko: {
      starting: "Ramulus를 시작하는 중…",
      slow: "워크벤치를 시작하는 중…",
      fail: "Ramulus를 시작할 수 없습니다",
      reload: "다시 불러오기",
    },
    es: {
      starting: "Iniciando Ramulus…",
      slow: "Aún iniciando el entorno…",
      fail: "No se pudo iniciar Ramulus",
      reload: "Recargar",
    },
    fr: {
      starting: "Démarrage de Ramulus…",
      slow: "Démarrage de l’atelier en cours…",
      fail: "Impossible de démarrer Ramulus",
      reload: "Recharger",
    },
    de: {
      starting: "Ramulus wird gestartet…",
      slow: "Workbench wird noch gestartet…",
      fail: "Ramulus konnte nicht gestartet werden",
      reload: "Neu laden",
    },
    "pt-BR": {
      starting: "Iniciando o Ramulus…",
      slow: "Ainda iniciando a bancada…",
      fail: "Não foi possível iniciar o Ramulus",
      reload: "Recarregar",
    },
    ru: {
      starting: "Запуск Ramulus…",
      slow: "Рабочая среда всё ещё запускается…",
      fail: "Не удалось запустить Ramulus",
      reload: "Перезагрузить",
    },
  };
  const lang = document.documentElement.lang || "en";
  const copy = COPY[lang] || COPY[lang.split("-")[0]] || COPY.en;
  status.textContent = copy.starting;
  const slow = setTimeout(() => {
    screen.dataset.state = "slow";
    status.textContent = copy.slow;
  }, 8000);

  function cleanup() {
    clearTimeout(slow);
    window.removeEventListener("error", onError, true);
    window.removeEventListener("unhandledrejection", onRejection);
  }

  function fail(error) {
    cleanup();
    screen.dataset.state = "error";
    status.textContent = copy.fail;
    const detail = screen.querySelector(".client-boot-detail");
    detail.textContent = String(error?.message || error || "").slice(0, 260);
    detail.hidden = !detail.textContent;
    const retry = screen.querySelector("button");
    retry.textContent = copy.reload;
    retry.hidden = false;
    retry.onclick = () => location.reload();
  }

  function onError(event) {
    if (event.target instanceof HTMLScriptElement && event.target.type === "module") fail();
    else if (event.target === window && event.message) fail(event.error || event.message);
  }

  function onRejection(event) {
    fail(event.reason);
  }

  // React schedules the first commit independently of the bootstrap promise.
  const observer = new MutationObserver(() => {
    if (!root.firstElementChild) return;
    observer.disconnect();
    cleanup();
    screen.inert = true;
    screen.dataset.state = "ready";
    const [exit] = screen.getAnimations();
    let removed = false;
    const remove = () => {
      if (removed) return;
      removed = true;
      screen.remove();
    };
    if (exit && exit.playState === "running") {
      const fallback = setTimeout(remove, 400);
      const done = () => {
        clearTimeout(fallback);
        remove();
      };
      void exit.finished.then(done, done);
    } else {
      remove();
    }
  });
  if (!root) return fail("#root missing");
  observer.observe(root, { childList: true });
  window.addEventListener("error", onError, true);
  window.addEventListener("unhandledrejection", onRejection);
})();
