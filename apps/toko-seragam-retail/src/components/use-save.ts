"use client";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { StringKey } from "@/i18n/strings";
/** POST JSON to a Retail route; on success refresh the server-rendered page. Error codes map to strings keys. */
export function useSave(errorKeys: Record<string, StringKey>, fallback: StringKey = "retail.err.generic") {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<StringKey | null>(null);
  const [refreshing, startRefresh] = useTransition();
  async function save<T>(url: string, body: unknown): Promise<T | null> {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (!res.ok) {
        const code = ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? "";
        setError(errorKeys[code] ?? fallback);
        return null;
      }
      const data = (await res.json()) as T;
      startRefresh(() => router.refresh());
      return data;
    } catch {
      setError(fallback);
      return null;
    } finally {
      setBusy(false);
    }
  }
  return { save, busy: busy || refreshing, error };
}
