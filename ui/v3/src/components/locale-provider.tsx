import { withTimeout } from "@/utils/with-timeout";
import { StartupError } from "./query-error";
import { Spinner } from "./ui/spinner";
import {
  useCallback,
  useEffect,
  useState,
  type PropsWithChildren,
} from "react";
import { IntlProvider } from "react-intl";
import localeLoader, { registerCountry } from "@/locales";
import flattenMessages from "src/utils/flatten-messages";
import { getPlatformURL } from "src/core/create-client";

export const DEFAULT_LOCALE = "en-GB";

function languageMessageKey(language: string) {
  return language.replace(/-/, "");
}

// Only English ships; a language saved before the others were removed falls
// back to the default instead of formatting dates and numbers for it.
function supportedLanguage(language: string) {
  return localeLoader[languageMessageKey(language)] ? language : DEFAULT_LOCALE;
}

interface LocaleProviderProps extends PropsWithChildren {
  language: string;
}

export function LocaleProvider({ language, children }: LocaleProviderProps) {
  const supported = supportedLanguage(language);
  useEffect(() => {
    document.documentElement.lang = supported;
  }, [supported]);

  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(async () => setAttempt((n) => n + 1), []);
  return (
    <LocaleLoader key={attempt} language={supported} retry={retry}>
      {children}
    </LocaleLoader>
  );
}

function mergeDeep(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): boolean {
  let changed = false;
  for (const key of Object.keys(source)) {
    const val = source[key];
    if (val === "") continue;
    if (
      typeof val === "object" &&
      val !== null &&
      typeof target[key] === "object" &&
      target[key] !== null
    ) {
      if (
        mergeDeep(
          target[key] as Record<string, unknown>,
          val as Record<string, unknown>,
        )
      ) {
        changed = true;
      }
    } else if (target[key] !== val) {
      target[key] = val;
      changed = true;
    }
  }
  return changed;
}

function LocaleLoader({
  language,
  children,
  retry,
}: LocaleProviderProps & { retry: () => Promise<void> }) {
  const [messages, setMessages] = useState<Record<string, string>>();
  const [error, setError] = useState<Error>();

  useEffect(() => {
    let cancelled = false;
    const abort = new AbortController();
    setError(undefined);

    async function loadMessages() {
      const defaultKey = languageMessageKey(DEFAULT_LOCALE);
      const chosenKey = languageMessageKey(language);

      const defaultLoader = localeLoader[defaultKey];
      if (!defaultLoader)
        throw new Error(`Missing default language: ${defaultKey}`);
      const chosenLoader =
        chosenKey !== defaultKey ? localeLoader[chosenKey] : undefined;

      // Load country names and language bundles in parallel instead of serially.
      const [, defaultMod, chosenMod] = await Promise.all([
        withTimeout(registerCountry(), 5000, "Country names"),
        withTimeout(defaultLoader(), 5000, "Default language"),
        chosenLoader
          ? withTimeout(chosenLoader(), 5000, "Selected language")
          : Promise.resolve(undefined),
      ]);
      const merged: Record<string, unknown> = { ...defaultMod.default };
      if (chosenMod) {
        mergeDeep(merged, chosenMod.default);
      }

      if (!cancelled)
        setMessages(
          flattenMessages(merged as Parameters<typeof flattenMessages>[0]),
        );

      // Optional custom overrides must not delay the core app or trigger a
      // redundant full-tree re-render when no custom overrides are present.
      let customChanged = false;
      try {
        const res = await withTimeout(
          fetch(getPlatformURL("customlocales"), { signal: abort.signal }),
          5000,
          "Custom language",
        );
        if (res.ok) {
          const custom = await withTimeout(
            res.json(),
            5000,
            "Custom language body",
          );
          if (custom && typeof custom === "object") {
            customChanged = mergeDeep(
              merged,
              custom as Record<string, unknown>,
            );
          }
        }
      } catch {
        // Custom locales are optional.
      } finally {
        abort.abort();
      }

      if (!cancelled && customChanged) {
        setMessages(
          flattenMessages(merged as Parameters<typeof flattenMessages>[0]),
        );
      }
    }

    void loadMessages().catch((reason: unknown) => {
      if (!cancelled)
        setError(reason instanceof Error ? reason : new Error(String(reason)));
    });
    return () => {
      cancelled = true;
      abort.abort();
    };
  }, [language]);

  if (!messages && error) return <StartupError error={error} retry={retry} />;
  if (!messages)
    return (
      <div className="flex min-h-screen items-center justify-center">
        <Spinner className="size-10" />
      </div>
    );

  return (
    <IntlProvider
      locale={language}
      messages={messages}
      defaultLocale={DEFAULT_LOCALE}
    >
      {children}
    </IntlProvider>
  );
}
