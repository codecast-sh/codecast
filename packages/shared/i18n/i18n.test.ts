import { afterEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_LOCALE,
  createTranslator,
  getActiveLocale,
  getCatalog,
  isSupportedLocale,
  messageArgs,
  normalizeLocale,
  parseMessageFor,
  setActiveLocale,
  subscribeActiveLocale,
  tActive,
  translate,
} from "./index";
import { ZH_CN_DOMAINS } from "./catalogs";

afterEach(() => {
  setActiveLocale(DEFAULT_LOCALE);
});

describe("i18n locale", () => {
  test("a stored or browser locale string maps to a supported locale", () => {
    expect(normalizeLocale(undefined)).toBe("en");
    expect(normalizeLocale(null)).toBe("en");
    expect(normalizeLocale(7)).toBe("en");
    expect(normalizeLocale("")).toBe("en");
    expect(normalizeLocale("en-US")).toBe("en");
    expect(normalizeLocale("fr")).toBe("en");
    expect(normalizeLocale("zh")).toBe("zh-CN");
    expect(normalizeLocale("zh-CN")).toBe("zh-CN");
    expect(normalizeLocale(" zh-cn ")).toBe("zh-CN");
    expect(normalizeLocale("zh_CN")).toBe("zh-CN");
    expect(normalizeLocale("zh-Hans-CN")).toBe("zh-CN");
    expect(normalizeLocale("zh-TW")).toBe("en");
  });

  test("isSupportedLocale accepts only the canonical ids", () => {
    expect(isSupportedLocale("en")).toBe(true);
    expect(isSupportedLocale("zh-CN")).toBe(true);
    expect(isSupportedLocale("zh")).toBe(false);
    expect(isSupportedLocale("zh-TW")).toBe(false);
  });

  test("setting the locale tells its listeners, and only when it changes", () => {
    const seen: string[] = [];
    const stop = subscribeActiveLocale((locale) => seen.push(locale));
    expect(getActiveLocale()).toBe("en");
    setActiveLocale("zh-CN");
    setActiveLocale("zh_CN");
    setActiveLocale("en");
    stop();
    setActiveLocale("zh-CN");
    expect(seen).toEqual(["zh-CN", "en"]);
    expect(getActiveLocale()).toBe("zh-CN");
  });
});

describe("i18n translate", () => {
  test("a known string is answered; an unknown one comes back in English, arguments included", () => {
    expect(translate("en", "Language")).toBe("Language");
    expect(translate("zh-CN", "Language")).toBe("语言");
    expect(translate("zh-CN", "Nothing says this {n}", { n: 3 })).toBe("Nothing says this 3");
    expect(translate("zh-CN", "{count, plural, one {# untold thing} other {# untold things}}", { count: 1 })).toBe("1 untold thing");
  });

  test("a prototype member is not a translation", () => {
    expect(translate("zh-CN", "toString")).toBe("toString");
    expect(translate("zh-CN", "constructor")).toBe("constructor");
    expect(translate("zh-CN", "__proto__")).toBe("__proto__");
  });

  test("a translator is the same function for the same locale", () => {
    expect(createTranslator("en")).toBe(createTranslator("en"));
    expect(createTranslator("zh-CN")).toBe(createTranslator("zh-CN"));
    expect(createTranslator("en")).not.toBe(createTranslator("zh-CN"));
    expect(createTranslator("zh-CN")("Save")).toBe("保存");
  });

  test("tActive follows the active locale", () => {
    expect(tActive("Save")).toBe("Save");
    setActiveLocale("zh-CN");
    expect(tActive("Save")).toBe("保存");
  });
});

describe("zh-CN catalog", () => {
  const catalog = getCatalog("zh-CN");

  test("a sentence is answered by one domain only", () => {
    const owner = new Map<string, string>();
    const twice: string[] = [];
    for (const [domain, entries] of Object.entries(ZH_CN_DOMAINS)) {
      for (const key of Object.keys(entries)) {
        const first = owner.get(key);
        if (first) twice.push(`"${key}" in ${first} and ${domain}`);
        else owner.set(key, domain);
      }
    }
    expect(twice).toEqual([]);
    expect(Object.keys(catalog).length).toBe(owner.size);
  });

  test("every answer is well-formed and fills the same arguments as its string", () => {
    for (const [source, answer] of Object.entries(catalog)) {
      expect(source.trim().length).toBeGreaterThan(0);
      expect(answer.trim().length, `"${source}" has an empty answer`).toBeGreaterThan(0);
      expect(() => parseMessageFor(answer), `"${source}" has an answer that does not parse: ${answer}`).not.toThrow();
      expect(messageArgs(parseMessageFor(answer)).sort(), `"${source}" is answered without its arguments`).toEqual(messageArgs(parseMessageFor(source)).sort());
    }
  });
});
