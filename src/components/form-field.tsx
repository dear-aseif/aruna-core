"use client";
import type { InputHTMLAttributes, SelectHTMLAttributes, TextareaHTMLAttributes } from "react";
/** Shared form controls at the tap size: a label above the control. Used by the Services request form; usable by any later form. */
const CONTROL = "min-h-tap w-full rounded-control border border-border-strong bg-surface px-cozy text-body text-ink";
function Labelled({ id, label, children }: { id: string; label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-tight">
      <label htmlFor={id} className="text-caption text-ink-muted">{label}</label>
      {children}
    </div>
  );
}
export function FormField({ id, label, ...rest }: { id: string; label: string } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <Labelled id={id} label={label}>
      <input id={id} className={CONTROL} {...rest} />
    </Labelled>
  );
}
export function FormSelect({ id, label, children, ...rest }: { id: string; label: string } & SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <Labelled id={id} label={label}>
      <select id={id} className={CONTROL} {...rest}>{children}</select>
    </Labelled>
  );
}
export function FormTextArea({ id, label, ...rest }: { id: string; label: string } & TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <Labelled id={id} label={label}>
      <textarea id={id} className={`${CONTROL} py-cozy`} {...rest} />
    </Labelled>
  );
}
