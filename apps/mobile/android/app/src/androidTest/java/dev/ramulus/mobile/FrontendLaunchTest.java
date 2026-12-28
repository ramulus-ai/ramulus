package dev.ramulus.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class FrontendLaunchTest {
  @Test public void waitsForBothShellAndVerificationInEitherOrder() throws Exception {
    for (boolean firstPage : new boolean[]{true, false}) {
      CompletableFuture<Void> check = new CompletableFuture<>();
      FrontendLaunch launch = new FrontendLaunch(check);
      CompletableFuture<Boolean> result = new CompletableFuture<>();
      AtomicInteger calls = new AtomicInteger();
      launch.whenReady(ok -> {
        calls.incrementAndGet();
        result.complete(ok);
      });
      if (firstPage) launch.onPageLoaded(null);
      else check.complete(null);
      assertFalse(result.isDone());
      if (firstPage) check.complete(null);
      else launch.onPageLoaded(null);
      assertTrue(result.get(3, TimeUnit.SECONDS));
      launch.onPageLoaded(null);
      launch.expire();
      assertEquals(1, calls.get());
    }
  }

  @Test public void expiredOwnerCannotConsumeARecreatedOwnersVerification() throws Exception {
    CompletableFuture<Void> check = new CompletableFuture<>();
    FrontendLaunch first = new FrontendLaunch(check);
    FrontendLaunch second = new FrontendLaunch(check);
    CompletableFuture<Boolean> stale = new CompletableFuture<>(), current = new CompletableFuture<>();
    first.whenReady(stale::complete);
    second.whenReady(current::complete);
    first.expire();
    first.onPageLoaded(null);
    check.complete(null);
    assertFalse(stale.get(3, TimeUnit.SECONDS));
    assertFalse(current.isDone());
    second.onPageLoaded(null);
    assertTrue(current.get(3, TimeUnit.SECONDS));
  }

  @Test public void workerFailureChoosesBundledAssets() throws Exception {
    CompletableFuture<Void> check = new CompletableFuture<>();
    FrontendLaunch launch = new FrontendLaunch(check);
    CompletableFuture<Boolean> result = new CompletableFuture<>();
    launch.whenReady(result::complete);
    launch.onPageLoaded(null);
    check.completeExceptionally(new IllegalStateException());
    assertFalse(result.get(3, TimeUnit.SECONDS));
  }
}
