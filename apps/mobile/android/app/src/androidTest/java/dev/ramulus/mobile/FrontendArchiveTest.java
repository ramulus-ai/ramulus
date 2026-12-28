package dev.ramulus.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.fail;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.DataOutputStream;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.zip.GZIPOutputStream;
import org.json.JSONArray;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class FrontendArchiveTest {
  @Rule public final TemporaryFolder temp = new TemporaryFolder(
      InstrumentationRegistry.getInstrumentation().getTargetContext().getCacheDir());

  private static String digest(byte[] bytes) throws Exception {
    return FrontendArchive.hex(MessageDigest.getInstance("SHA-256").digest(bytes));
  }

  private static JSONArray row(String name, byte[] bytes) throws Exception {
    return new JSONArray().put(name).put(bytes.length).put(digest(bytes)).put(false);
  }

  private File archive(byte[] index, byte[]... files) throws Exception {
    File archive = temp.newFile();
    try (DataOutputStream out = new DataOutputStream(new GZIPOutputStream(Files.newOutputStream(archive.toPath())))) {
      out.writeInt(index.length);
      out.write(index);
      for (byte[] file : files) out.write(file);
    }
    return archive;
  }

  private void rejected(File slot, String index) throws Exception {
    FrontendStartupProbe probe = new FrontendStartupProbe();
    try {
      FrontendArchive.check(slot, index, probe);
      fail("Returned a site before full verification");
    } catch (IOException expected) {
      assertEquals(0, probe.verifiedFiles);
      assertEquals(0, probe.verifiedBytes);
    }
  }

  @Test public void measuresOnlyFullyVerifiedFilesAndRejectsAnExtraOrChangedAsset() throws Exception {
    File slot = temp.getRoot().getCanonicalFile();
    File site = temp.newFolder("site").getCanonicalFile();
    File entry = new File(site, "index.html");
    byte[] content = "verified".getBytes(StandardCharsets.UTF_8);
    byte[] index = new JSONArray().put(row("index.html", content)).toString().getBytes(StandardCharsets.UTF_8);
    String expected = digest(index);
    rejected(slot, expected);
    Files.write(new File(slot, "index.json").toPath(), index);
    Files.write(entry.toPath(), content);
    FrontendStartupProbe probe = new FrontendStartupProbe();
    assertEquals(site, FrontendArchive.check(slot, expected, probe));
    assertEquals(content.length, probe.verifiedBytes);
    assertEquals(1, probe.verifiedFiles);
    File extra = new File(site, "extra.js");
    Files.write(extra.toPath(), content);
    rejected(slot, expected);
    Files.delete(extra.toPath());
    Files.write(entry.toPath(), new byte[content.length]);
    rejected(slot, expected);
  }

  @Test public void rechecksTheLastAssetAcrossBufferBoundariesBeforeReportingSuccess() throws Exception {
    File slot = temp.newFolder().getCanonicalFile();
    byte[] html = "verified".getBytes(StandardCharsets.UTF_8);
    byte[] asset = new byte[65537];
    asset[asset.length - 1] = 1;
    byte[] index = new JSONArray().put(row("index.html", html)).put(row("assets/app.js", asset))
        .toString().getBytes(StandardCharsets.UTF_8);
    String expected = digest(index);
    FrontendArchive.extract(archive(index, html, asset), slot, expected, null);
    File site = new File(slot, "site");
    File script = new File(site, "assets/app.js");
    rejected(slot, digest(html));
    Files.write(script.toPath(), new byte[asset.length]);
    rejected(slot, expected);
    Files.write(script.toPath(), asset);
    FrontendStartupProbe probe = new FrontendStartupProbe();
    assertEquals(site, FrontendArchive.check(slot, expected, probe));
    assertEquals(2, probe.verifiedFiles);
    assertEquals(html.length + asset.length, probe.verifiedBytes);
    assertEquals(site, FrontendArchive.check(slot, expected));
  }

  @Test public void incompleteOrOverlongPayloadNeverPublishesAnIndex() throws Exception {
    byte[] html = "verified".getBytes(StandardCharsets.UTF_8);
    byte[] index = new JSONArray().put(row("index.html", html)).toString().getBytes(StandardCharsets.UTF_8);
    String expected = digest(index);
    for (File invalid : new File[] {archive(index), archive(index, html, new byte[] {1})}) {
      File slot = temp.newFolder().getCanonicalFile();
      try {
        FrontendArchive.extract(invalid, slot, expected, null);
        fail("Accepted incomplete or overlong frontend content");
      } catch (IOException expectedFailure) {
        assertFalse(new File(slot, "index.json").exists());
        rejected(slot, expected);
      }
    }
  }
}
