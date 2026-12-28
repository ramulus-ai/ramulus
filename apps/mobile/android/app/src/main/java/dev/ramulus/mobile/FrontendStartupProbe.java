package dev.ramulus.mobile;

import android.app.Activity;
import android.os.Handler;
import android.os.Looper;
import android.os.Process;
import android.os.SystemClock;
import android.util.Log;
import android.view.ViewTreeObserver;
import android.webkit.WebView;
import java.io.BufferedReader;
import java.io.FileReader;
import java.io.IOException;
import java.util.concurrent.atomic.AtomicBoolean;

/** Opt-in first cold launch only. Draw and mounted Workbench are presentation and input proxies. */
final class FrontendStartupProbe {
  private static final String TAG = "RamulusStartup";
  private static final AtomicBoolean STARTED = new AtomicBoolean();

  static FrontendStartupProbe start() {
    return BuildConfig.DEBUG && Log.isLoggable(TAG, Log.DEBUG) && STARTED.compareAndSet(false, true)
        ? new FrontendStartupProbe() : null;
  }

  private static long elapsed() {
    return SystemClock.elapsedRealtime() - Process.getStartElapsedRealtime();
  }

  private final long selectionStart = elapsed();
  private long selectionMs;
  private long firstDrawMs = -1;
  private long mountedMs = -1;
  private boolean pending;
  private boolean finished;
  private String outcome = "bundled";
  long archiveBytes;
  long verifiedBytes;
  int verifiedFiles;

  void rejected() { outcome = "fallback"; }
  void verified() { outcome = "verified"; }
  void selected() { selectionMs = elapsed() - selectionStart; }

  void observe(Activity owner, WebView view) {
    Handler handler = new Handler(Looper.getMainLooper());
    ViewTreeObserver.OnDrawListener draw = () -> {
      if (firstDrawMs < 0) firstDrawMs = elapsed();
    };
    view.getViewTreeObserver().addOnDrawListener(draw);
    long deadline = elapsed() + 35000;
    handler.post(new Runnable() {
      @Override public void run() {
        if (owner.isFinishing() || owner.isDestroyed() || elapsed() >= deadline
            || (mountedMs >= 0 && firstDrawMs >= 0)) {
          finished = true;
          ViewTreeObserver observer = view.getViewTreeObserver();
          if (observer.isAlive()) observer.removeOnDrawListener(draw);
          // No paths, WebView URLs, page contents or release identifiers.
          String result = "outcome=" + outcome + " selectionMs=" + selectionMs
              + " archiveBytes=" + archiveBytes + " verifiedBytes=" + verifiedBytes
              + " verifiedFiles=" + verifiedFiles + " firstDrawMs=" + firstDrawMs + " mountedMs=" + mountedMs;
          new Thread(() -> Log.d(TAG, result + " mainPeakRssKiB=" + peakRssKiB()), TAG).start();
          return;
        }
        if (!pending && mountedMs < 0) {
          pending = true;
          view.evaluateJavascript("Boolean(document.querySelector('#root .app[data-tier]'))", value -> {
            pending = false;
            if (!finished && "true".equals(value)) mountedMs = elapsed();
          });
        }
        handler.postDelayed(this, 100);
      }
    });
  }

  private static long peakRssKiB() {
    try (BufferedReader input = new BufferedReader(new FileReader("/proc/self/status"))) {
      String line;
      while ((line = input.readLine()) != null) {
        if (line.startsWith("VmHWM:")) return Long.parseLong(line.split("\\s+")[1]);
      }
    } catch (IOException | RuntimeException unavailable) {
      // This kernel does not expose a per-process high-water mark.
    }
    return -1;
  }
}
