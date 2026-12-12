// Full 10-locale synchronous entry for `@ramulus/i18n/all`.
// Statically imports and registers every mainstream global catalog; intended for full-catalog
// governance tests (`catalogs.test.ts`) and build/audit tooling. Production shells MUST use
// `@ramulus/i18n/runtime`, and standard UI unit tests should use `@ramulus/i18n`.
import { de } from "./catalogs/de.ts";
import { en } from "./catalogs/en.ts";
import { es } from "./catalogs/es.ts";
import { fr } from "./catalogs/fr.ts";
import { ja } from "./catalogs/ja.ts";
import { ko } from "./catalogs/ko.ts";
import { ptBR } from "./catalogs/pt-BR.ts";
import { ru } from "./catalogs/ru.ts";
import { zhCN } from "./catalogs/zh-CN.ts";
import { zhTW } from "./catalogs/zh-TW.ts";
import { type Catalog, type Locale, registerCatalog } from "./runtime.ts";

registerCatalog("zh-CN", zhCN);
registerCatalog("zh-TW", zhTW);
registerCatalog("en", en);
registerCatalog("ja", ja);
registerCatalog("ko", ko);
registerCatalog("es", es);
registerCatalog("fr", fr);
registerCatalog("de", de);
registerCatalog("pt-BR", ptBR);
registerCatalog("ru", ru);

export * from "./index.ts";

export const allCatalogs: Readonly<Record<Locale, Catalog>> = {
  "zh-CN": zhCN,
  "zh-TW": zhTW,
  en,
  ja,
  ko,
  es,
  fr,
  de,
  "pt-BR": ptBR,
  ru,
};
