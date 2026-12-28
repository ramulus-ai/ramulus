package dev.ramulus.mobile;

import android.os.Handler;
import android.os.Looper;
import android.webkit.WebView;
import com.getcapacitor.WebViewListener;
import java.util.concurrent.CompletableFuture;
import java.util.function.Consumer;

/** One Activity's first navigation. Never switch roots underneath the initial asset request. */
final class FrontendLaunch extends WebViewListener {
  private final CompletableFuture<Void> shell = new CompletableFuture<>();
  private final CompletableFuture<Boolean> ready;

  FrontendLaunch(CompletableFuture<?> verification) {
    ready = shell.thenCombine(verification, (unused, result) -> true);
  }

  @Override public void onPageLoaded(WebView view) {
    shell.complete(null);
  }

  void expire() {
    ready.complete(false);
  }

  void whenReady(Consumer<Boolean> navigate) {
    Handler main = new Handler(Looper.getMainLooper());
    Runnable deadline = this::expire;
    main.postDelayed(deadline, 30000);
    ready.whenComplete((ok, failure) -> main.post(() -> {
      main.removeCallbacks(deadline);
      navigate.accept(failure == null && Boolean.TRUE.equals(ok));
    }));
  }
}
