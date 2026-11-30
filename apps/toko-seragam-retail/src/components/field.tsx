"use client";
import type { InputHTMLAttributes } from "react";
/** A labelled text input at the shared tap size. */
export function Field({ id, label, ...rest }: { id: string; label: string } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div className="flex flex-col gap-tight">
      <label htmlFor={id} className="text-caption text-ink-muted">{label}</label>
      <input id={id} className="min-h-tap w-full rounded-control border border-border-strong bg-surface px-cozy text-body text-ink" {...rest} />
    </div>
  );
}
