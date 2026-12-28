package dev.ramulus.mobile;

import static dev.ramulus.mobile.FrontendArchive.require;

import android.app.Activity;
import android.content.Context;
import android.content.SharedPreferences;
import android.net.ConnectivityManager;
import android.os.SystemClock;
import android.util.Base64;
import android.util.Log;
import android.webkit.WebView;
import com.getcapacitor.Bridge;
import com.getcapacitor.ServerPath;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

/** Native-only update authority. A WebView cannot supply a path, release, key or URL. */
final class FrontendPatches {
  private static final String ORIGIN = "https://releases.ramulus.dev/frontend/v1/";
  private static final Pattern DIGEST = Pattern.compile("[a-f0-9]{64}");
  private static final ExecutorService IO = Executors.newSingleThreadExecutor();
  private static final AtomicBoolean CHECKING = new AtomicBoolean();
  private static FrontendPatches current;
  private final Context context;
  private final SharedPreferences prefs;
  private final String shell;
  private final String channel;
  private final File root;
  private boolean selected;
  private boolean trial;
  private File active;
  private Pending pending;
  private long generation;

  private record Checked(JSONObject pointer, File site) {}
  private record Pending(String raw, String phase, int cohort, FrontendStartupProbe sample,
      CompletableFuture<Checked> result) {}

  static SharedPreferences preferences(Context context) {
    return context.getSharedPreferences("ramulus-frontend-v1", Context.MODE_PRIVATE);
  }

  static FrontendPatches forInstallation(Context context) {
    if (BuildConfig.FRONTEND_KEY.isEmpty()) return null;
    try {
      String installer = context.getPackageManager().getInstallerPackageName(context.getPackageName());
      if ("com.android.vending".equals(installer)) return null;
      if (current == null) current = new FrontendPatches(context.getApplicationContext());
      return current;
    } catch (Exception ignored) {
      return null;
    }
  }

  private FrontendPatches(Context context) throws Exception {
    this.context = context;
    prefs = preferences(context);
    shell = BuildConfig.VERSION_NAME.replaceFirst("-debug$", "");
    require(shell.matches("[0-9]{1,9}\\.[0-9]{1,9}\\.[0-9]{1,9}(-(beta|nightly)\\.[0-9]{1,9})?"));
    channel = shell.contains("-nightly.") ? "nightly" : shell.contains("-beta.") ? "beta" : "stable";
    require(channel.equals("nightly") == context.getPackageName().startsWith("dev.ramulus.mobile.nightly"));
    // Android may alias /data/user/0 to /data/data. Resolve only the platform-owned root.
    root = new File(context.getNoBackupFilesDir().getCanonicalFile(), "frontend-v1/" + shell);
  }

  private JSONObject authenticate(String raw) throws Exception {
    JSONObject receipt = new JSONObject(raw);
    String payload = receipt.getString("payload");
    require(raw.length() <= 4096 && payload.length() <= 2048);
    Signature signature = Signature.getInstance("SHA256withECDSA");
    signature.initVerify(KeyFactory.getInstance("EC").generatePublic(
        new X509EncodedKeySpec(Base64.decode(BuildConfig.FRONTEND_KEY, Base64.DEFAULT))));
    signature.update(payload.getBytes(StandardCharsets.UTF_8));
    require(signature.verify(Base64.decode(receipt.getString("signature"), Base64.DEFAULT)));
    JSONObject p = new JSONObject(payload);
    long issued = p.getLong("issued"), expires = p.getLong("expires");
    require(p.getInt("protocol") == 1 && "android".equals(p.getString("target")) &&
        shell.equals(p.getString("shell")) && channel.equals(p.getString("channel")) &&
        p.getLong("sequence") > 0 && p.getString("commit").matches("[a-f0-9]{40}") &&
        issued > 0 && expires > issued && expires - issued <= 30L * 86400000 &&
        p.getInt("percent") >= 0 && p.getInt("percent") <= 100);
    if (p.isNull("digest")) require(p.getLong("bytes") == 0 && p.isNull("index"));
    else require(DIGEST.matcher(p.getString("digest")).matches() && DIGEST.matcher(p.getString("index")).matches()
        && p.getLong("bytes") > 0 && p.getLong("bytes") <= 24 * 1024 * 1024);
    return p;
  }

  private boolean enabled() { return prefs.getBoolean("enabled", true); }
  private String field(String key) { return shell + ":" + key; }

  private int bucket() {
    int bucket = prefs.getInt("bucket", -1);
    if (bucket < 0) {
      bucket = new SecureRandom().nextInt(100);
      if (!prefs.edit().putInt("bucket", bucket).commit()) return 100;
    }
    return bucket;
  }

  private static boolean fresh(JSONObject p) throws Exception {
    long now = System.currentTimeMillis();
    return p.getLong("issued") <= now && now < p.getLong("expires");
  }

  // Runs without an Activity or a Bridge. A valid but ineligible receipt stays recoverable.
  private Checked verify(String raw, String phase, int cohort, FrontendStartupProbe probe) throws Exception {
    JSONObject p = authenticate(raw);
    if (p.isNull("digest") || cohort >= p.getInt("percent") || ("staged".equals(phase) && !fresh(p)))
      return new Checked(p, null);
    File slot = new File(root, p.getString("digest"));
    if (probe != null) probe.archiveBytes = p.getLong("bytes");
    return new Checked(p, FrontendArchive.check(slot, p.getString("index"), probe));
  }

  private void install(Checked checked, String phase, FrontendStartupProbe probe) throws Exception {
    require(checked != null);
    if (checked.site() == null) return;
    if ("staged".equals(phase)) {
      if (!fresh(checked.pointer())) return;
      require(prefs.edit().putString(field("phase"),"trial").commit());
      trial = true;
    }
    active = checked.site();
    if (probe != null) probe.verified();
  }

  FrontendLaunch prepare(Bridge.Builder builder, FrontendStartupProbe probe) {
    generation++;
    // Keep one resource tree per process, including activity recreation.
    if (!selected) {
      selected = true;
      try {
        if (!enabled()) return null;
        String raw = prefs.getString(field("receipt"), null);
        if (raw == null) return null;
        String phase = prefs.getString(field("phase"), "");
        if ("trial".equals(phase)) {
          if (probe != null) probe.rejected();
          finish(false);
          return null;
        }
        if (!"active".equals(phase) && !"staged".equals(phase)) return null;
        int cohort = bucket();
        if (BuildConfig.DEBUG && BuildConfig.FRONTEND_VERIFY_WORKER) {
          // Keep late measurements private even if the UI times out during a read.
          FrontendStartupProbe sample = probe == null ? null : new FrontendStartupProbe();
          pending = new Pending(raw, phase, cohort, sample, CompletableFuture.supplyAsync(() -> {
            try { return verify(raw, phase, cohort, sample); }
            catch (Exception invalid) { return null; }
          }, IO));
        } else {
          install(verify(raw, phase, cohort, probe), phase, probe);
        }
      } catch (Exception ignored) {
        if (probe != null) probe.rejected();
        finish(false);
      }
    }
    if (pending != null) {
      FrontendLaunch launch = new FrontendLaunch(pending.result());
      builder.setServerPath(new ServerPath(ServerPath.PathType.ASSET_PATH, "frontend-wait"));
      builder.addWebViewListener(launch);
      return launch;
    }
    if (active != null) builder.setServerPath(new ServerPath(ServerPath.PathType.BASE_PATH,active.getAbsolutePath()));
    return null;
  }

  void resume(Activity owner, Bridge bridge, FrontendLaunch launch, FrontendStartupProbe probe) {
    long session = generation;
    launch.whenReady(ready -> {
      if (session != generation || owner.isDestroyed() || owner.isFinishing()) return;
      Pending choice = pending;
      pending = null;
      // A timeout or withdrawal never consumes or rejects a candidate. No IO
      // task can publish a trial, change the server root or retain this Activity.
      if (!ready) {
        bridge.getWebView().stopLoading();
        if (probe != null) probe.rejected();
      } else if (choice != null && enabled() && choice.raw().equals(prefs.getString(field("receipt"), null))
          && choice.phase().equals(prefs.getString(field("phase"), "")) && choice.cohort() == prefs.getInt("bucket", -1)) {
        if (probe != null && choice.sample() != null) {
          probe.archiveBytes = choice.sample().archiveBytes;
          probe.verifiedBytes = choice.sample().verifiedBytes;
          probe.verifiedFiles = choice.sample().verifiedFiles;
        }
        try {
          install(choice.result().getNow(null), choice.phase(), probe);
        } catch (Exception invalid) {
          if (probe != null) probe.rejected();
          finish(false);
        }
      }
      if (probe != null) probe.selected();
      if (active != null) bridge.setServerBasePath(active.getAbsolutePath());
      else bridge.setServerAssetPath("public");
      watch(owner, bridge);
      if (probe != null) probe.observe(owner, bridge.getWebView());
    });
  }

  private void finish(boolean mounted) {
    trial = false;
    if (!mounted) active = null;
    prefs.edit().putString(field("phase"),mounted ? "active" : "rejected").commit();
  }

  void watch(Activity owner, Bridge bridge) {
    WebView view = bridge.getWebView();
    long deadline = SystemClock.uptimeMillis() + 30000;
    view.postDelayed(new Runnable() {
      @Override public void run() {
        if (owner.isDestroyed() || owner.isFinishing()) return;
        if (!trial) {
          if (owner.hasWindowFocus() && enabled() && CHECKING.compareAndSet(false,true)) IO.execute(() -> {
            try { check(); }
            catch (Exception ignored) { Log.i("Ramulus", "Frontend update unavailable"); }
            finally { CHECKING.set(false); }
          });
          view.postDelayed(this, 15 * 60 * 1000);
          return;
        }
        if (SystemClock.uptimeMillis() >= deadline) {
          finish(false);
          bridge.setServerAssetPath("public");
          return;
        }
        view.evaluateJavascript("Boolean(document.querySelector('#root .app[data-tier]'))", value -> {
          if ("true".equals(value) && trial && !owner.isDestroyed()) finish(true);
        });
        view.postDelayed(this,500);
      }
    }, trial ? 500 : 10000);
  }

  private static void fetch(String suffix, OutputStream output, int max, String expected) throws Exception {
    HttpsURLConnection connection = (HttpsURLConnection) new URL(ORIGIN + suffix).openConnection();
    connection.setInstanceFollowRedirects(false);
    connection.setConnectTimeout(8000);
    connection.setReadTimeout(15000);
    connection.setUseCaches(false);
    connection.setRequestProperty("Accept-Encoding","identity");
    long deadline = SystemClock.elapsedRealtime() + 120000;
    try {
      require(connection.getResponseCode() == 200 && connection.getContentLengthLong() <= max);
      MessageDigest digest = MessageDigest.getInstance("SHA-256");
      try (InputStream input = connection.getInputStream()) {
        int total = 0, size;
        byte[] buffer = new byte[65536];
        while ((size = input.read(buffer)) != -1) {
          total += size;
          require(total <= max && SystemClock.elapsedRealtime() < deadline);
          output.write(buffer,0,size);
          digest.update(buffer,0,size);
        }
        if (expected != null) require(total == max && expected.equals(FrontendArchive.hex(digest.digest())));
      }
    } finally {
      connection.disconnect();
    }
  }

  private String readFeed() throws Exception {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    fetch("android/" + channel + "/" + shell + "/index.json",out,4096,null);
    return out.toString("UTF-8");
  }

  private void check() throws Exception {
    String raw = readFeed();
    JSONObject p = authenticate(raw);
    if (!fresh(p) || !enabled()) return;
    String old = prefs.getString(field("receipt"),null);
    if (old != null && authenticate(old).getLong("sequence") >= p.getLong("sequence")) return;
    boolean restore = p.isNull("digest") || bucket() >= p.getInt("percent");
    if (!restore) {
      ConnectivityManager manager = (ConnectivityManager)context.getSystemService(Context.CONNECTIVITY_SERVICE);
      if (manager == null || manager.isActiveNetworkMetered()) return;
      require(root.isDirectory() || root.mkdirs());
      String hash = p.getString("digest");
      File dest = new File(root,hash);
      if (!dest.isDirectory()) {
        File archive = File.createTempFile("download",".gz",root);
        File staging = Files.createTempDirectory(root.toPath(),"stage-").toFile();
        try {
          try (FileOutputStream out = new FileOutputStream(archive)) {
            fetch("assets/" + hash + ".gz",out,p.getInt("bytes"),hash);
          }
          FrontendArchive.extract(archive,staging,p.getString("index"),context.getAssets());
          require(staging.renameTo(dest));
        } finally {
          archive.delete();
          remove(staging);
        }
      }
      FrontendArchive.check(dest,p.getString("index"));
      if (!raw.equals(readFeed()) || !enabled() || !fresh(p)) return;
    }
    require(prefs.edit().putString(field("receipt"),raw).putString(field("phase"),restore?"bundled":"staged").commit());
    File[] slots = root.listFiles();
    if (slots != null) for (File slot : slots) {
      if ((active == null || !active.getParentFile().equals(slot)) && (restore || !slot.getName().equals(p.getString("digest")))) remove(slot);
    }
  }

  private static void remove(File file) {
    if (!Files.isSymbolicLink(file.toPath()) && file.isDirectory()) {
      File[] children = file.listFiles();
      if (children != null) for (File child : children) remove(child);
    }
    file.delete();
  }
}
