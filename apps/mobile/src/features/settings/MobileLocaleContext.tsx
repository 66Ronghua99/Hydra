import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  MobilePreferencesStore,
  type MobileLocale,
} from "./mobileSettings";
import {
  translateMobile,
  type MobileMessageKey,
} from "./mobileI18n";

export interface MobileLocaleContextValue {
  locale: MobileLocale;
  setLocale: (next: MobileLocale) => void;
  t: (key: MobileMessageKey, vars?: Record<string, string | number>) => string;
}

const defaultContextValue: MobileLocaleContextValue = {
  locale: "en",
  setLocale: () => {},
  t: (key, vars) => translateMobile("en", key, vars),
};

const MobileLocaleContext =
  createContext<MobileLocaleContextValue>(defaultContextValue);

export interface MobileLocaleProviderProps {
  children: React.ReactNode;
  initialLocale?: MobileLocale;
  prefsStore?: MobilePreferencesStore;
}

export function MobileLocaleProvider({
  children,
  initialLocale = "en",
  prefsStore,
}: MobileLocaleProviderProps) {
  const storeRef = useRef<MobilePreferencesStore | null>(prefsStore ?? null);
  if (!storeRef.current) {
    storeRef.current = new MobilePreferencesStore();
  }

  const [locale, setLocaleState] = useState<MobileLocale>(initialLocale);
  const userChangedRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    void storeRef.current!.load().then((prefs) => {
      if (!cancelled && !userChangedRef.current) {
        setLocaleState(prefs.locale);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const setLocale = useCallback((next: MobileLocale) => {
    userChangedRef.current = true;
    setLocaleState(next);
    void storeRef.current!.setLocale(next);
  }, []);

  const t = useCallback(
    (key: MobileMessageKey, vars?: Record<string, string | number>) =>
      translateMobile(locale, key, vars),
    [locale]
  );

  const value = useMemo<MobileLocaleContextValue>(
    () => ({ locale, setLocale, t }),
    [locale, setLocale, t]
  );

  return (
    <MobileLocaleContext.Provider value={value}>
      {children}
    </MobileLocaleContext.Provider>
  );
}

export function useMobileLocale(): MobileLocaleContextValue {
  return useContext(MobileLocaleContext);
}
