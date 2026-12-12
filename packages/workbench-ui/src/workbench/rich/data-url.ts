// Pure synchronous data URL -> File decoder (safe under strict Electron CSP & happy-dom without network fetch).

export function dataUrlToFile(dataUrl: string, fileName: string, fallbackMime = "image/png"): File {
  const commaIdx = dataUrl.indexOf(",");
  if (commaIdx < 0 || !dataUrl.startsWith("data:")) {
    throw new Error("Invalid data URL");
  }
  const header = dataUrl.slice(5, commaIdx);
  const body = dataUrl.slice(commaIdx + 1);
  const isBase64 = /;base64$/i.test(header);
  const rawMime = header.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const mime = rawMime || fallbackMime;

  let bytes: Uint8Array<ArrayBuffer>;
  if (isBase64) {
    const binary = atob(body.replace(/\s+/g, ""));
    bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
  } else {
    const decoded = decodeURIComponent(body);
    const encoded = new TextEncoder().encode(decoded);
    bytes = new Uint8Array(new ArrayBuffer(encoded.length));
    bytes.set(encoded);
  }
  return new File([bytes], fileName, { type: mime });
}
